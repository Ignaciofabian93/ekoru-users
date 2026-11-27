import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  UnAuthorizedError,
  ForbiddenError,
  BadRequestError,
  NotFoundError,
  ConflictError,
  InternalServerError,
} from '../common/exceptions';
import { hash, genSalt, compare } from 'bcrypt';
import { createHash, randomBytes, randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import { SellersService } from '../sellers/sellers.service';
import { PointsService } from '../points/points.service';
import { NotificationRenderer } from '../notifications/notification-renderer';
import { toLocale } from '../notifications/notifications.service';
import { MailService } from '../mail/mail.service';
import { APP_BASE_URL } from '../mail/templates';
import { sellerDisplayName } from '../utils/display-name';
import { forgetTrustedDevices } from '../common/trusted-devices';
import {
  pickDefined,
  requireBulkFields,
  processBulkRows,
  bulkErrorMessage,
} from '../common/bulk';
import { AdminPermission, Language } from '../graphql/enums';
import { assertAdminCan } from '../common/admin-access';
import { accountMessages, AccountMessages } from './account.i18n';
import {
  CreateSellerLabelInput,
  UpdateSellerLabelInput,
  UpsertSellerLabelTranslationInput,
  CreateSellerLevelInput,
  UpdateSellerLevelInput,
  UpsertSellerLevelTranslationInput,
  SellerLabelUpsertRowInput,
  SellerLabelTranslationUpsertRowInput,
  SellerLevelUpsertRowInput,
  SellerLevelTranslationUpsertRowInput,
  PointsByTransactionKindUpsertRowInput,
  NotificationTemplateUpsertRowInput,
  NotificationTemplateTranslationUpsertRowInput,
} from './dto';

/** How long a reset link stays valid. Short — email is its only carrier. */
const RESET_TOKEN_TTL_MINUTES = 30;

/**
 * Repeat requests inside this window are accepted but not emailed again, so a
 * spammed "send link" button can't be used to flood someone's inbox.
 */
const RESET_RESEND_COOLDOWN_MS = 60_000;

/** Shortest password accepted: on reset, on change and at sign-up (USR-17). */
const MIN_PASSWORD_LENGTH = 8;

/** The address `deleteAccount` leaves on the row it anonymises. */
const DELETED_EMAIL_SUFFIX = '@deleted.ekoru';

/**
 * SHA-256, not bcrypt: the token is 256 bits of CSPRNG output, so there is no
 * dictionary for a work factor to slow down, and the verify path stays cheap.
 * Only this digest is stored — the plaintext exists once, inside the email.
 */
function hashResetToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

@Injectable()
export class AccountService {
  private readonly logger = new Logger(AccountService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly sellersService: SellersService,
    private readonly notificationRenderer: NotificationRenderer,
    private readonly mailService: MailService,
    private readonly points: PointsService,
  ) {}

  /**
   * Drops the in-process notification-copy cache after an admin changes a
   * template. Without it an edit takes up to `CACHE_TTL_MS` to show up.
   *
   * Caveat worth knowing if users is ever scaled past one replica: the cache is
   * per-process, so only the container that served the mutation clears
   * immediately — the others still expire on their own TTL.
   */
  private invalidateNotificationCopy(): void {
    this.notificationRenderer.invalidate();
  }

  async deactivateAccount({
    sellerId,
    language,
  }: {
    sellerId: string;
    language: Language;
  }) {
    const t = accountMessages[language];
    try {
      if (!sellerId) {
        throw new UnAuthorizedError(t.unauthorized);
      }

      const seller = await this.prisma.seller.update({
        where: { id: sellerId },
        data: { isActive: false },
      });

      return seller;
    } catch (error) {
      if (error instanceof UnAuthorizedError) throw error;
      this.logger.error('Error deactivating account:', error);
      throw new InternalServerError(t.errorDeactivateAccount);
    }
  }

  async reactivateAccount({
    sellerId,
    language,
  }: {
    sellerId: string;
    language: Language;
  }) {
    const t = accountMessages[language];
    try {
      if (!sellerId) {
        throw new UnAuthorizedError(t.unauthorized);
      }

      // Resuming is for a seller who paused their own account. A ban sets
      // `isActive` to false too, so without this check a banned seller undid
      // the ban with one call; a deleted account has nothing to resume
      // (USR-17).
      const current = await this.prisma.seller.findUnique({
        where: { id: sellerId },
        select: { email: true },
      });
      if (!current) {
        throw new NotFoundError(t.sellerNotFound);
      }
      const ban = await this.prisma.bannedSeller.findFirst({
        where: {
          sellerId,
          isActive: true,
          OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
        },
        select: { id: true },
      });
      if (ban || current.email.endsWith(DELETED_EMAIL_SUFFIX)) {
        throw new ForbiddenError(t.accountSuspended);
      }

      const seller = await this.prisma.seller.update({
        where: { id: sellerId },
        data: { isActive: true },
      });

      return seller;
    } catch (error) {
      // ForbiddenError is an UnAuthorizedError.
      if (error instanceof UnAuthorizedError || error instanceof NotFoundError)
        throw error;
      this.logger.error('Error reactivating account:', error);
      throw new InternalServerError(t.errorReactivateAccount);
    }
  }

  /**
   * Permanently retires the current seller's account (self-service delete).
   *
   * A true row delete is not possible here: the commerce/history tables
   * (Order, Payment, Transaction, Quotation, ServiceBooking, Chat, Message…)
   * reference the seller with the default `onDelete: Restrict`, so deleting the
   * row would fail whenever any history exists — and cascading it would wipe the
   * counterparties' records. So we do the right thing for a system with
   * transaction history: an irreversible anonymise-and-lock.
   *
   *   1. Refuse while the seller still has open obligations — deleting mid-deal
   *      would strand the counterparty (the same gate an admin ban uses).
   *   2. Retire every live listing (marketplace + store) so nothing stays for
   *      sale under a dead account. Those tables belong to other subgraphs but
   *      share this database, so they're reached with raw SQL.
   *   3. Strip personal data from the seller and both profiles, and drop saved
   *      addresses + preferences.
   *   4. Lock sign-in: randomised password and an anonymised, unique e-mail.
   *
   * The seller row survives (past orders/payments stay valid) but the person and
   * their data are gone and the account can never be used again. Runs atomically
   * (Serializable) so nothing new can slip in between the check and the wipe.
   */
  async deleteAccount({
    sellerId,
    language,
  }: {
    sellerId: string;
    language: Language;
  }): Promise<boolean> {
    const t = accountMessages[language];
    try {
      if (!sellerId) {
        throw new UnAuthorizedError(t.unauthorized);
      }

      await this.prisma.$transaction(
        async (tx) => {
          const seller = await tx.seller.findUnique({
            where: { id: sellerId },
            select: { id: true },
          });
          if (!seller) {
            throw new NotFoundError(t.sellerNotFound);
          }

          const { total } = await this.sellersService.getPendingObligations({
            client: tx,
            sellerId,
          });
          if (total > 0) {
            throw new BadRequestError(t.accountHasPendingObligations);
          }

          // Retire live listings so nothing stays for sale under a dead account.
          // Product/StoreProduct live in other subgraphs' schemas but the same
          // database, so they're updated with raw SQL (like the obligations
          // check above).
          await tx.$executeRaw`
            UPDATE "Product"
               SET "deletedAt" = NOW(), "isActive" = false
             WHERE "sellerId" = ${sellerId} AND "deletedAt" IS NULL`;
          await tx.$executeRaw`
            UPDATE "StoreProduct"
               SET "deletedAt" = NOW(), "isActive" = false
             WHERE "sellerId" = ${sellerId} AND "deletedAt" IS NULL`;

          // Purge sensitive data the seller owns in other subgraphs — payout/bank
          // config and professional credentials — which a true row delete would
          // have cascaded away. Raw SQL again, since this client doesn't model
          // them.
          await tx.$executeRaw`
            DELETE FROM "ChileanPaymentConfig" WHERE "sellerId" = ${sellerId}`;
          await tx.$executeRaw`
            DELETE FROM "ServiceProviderCredentials" WHERE "sellerId" = ${sellerId}`;

          // Drop stored personal data we fully own.
          await tx.businessAddress.deleteMany({
            where: { businessProfile: { sellerId } },
          });
          await tx.sellerPreferences.deleteMany({ where: { sellerId } });

          // Anonymise whichever profile exists (updateMany hits 0 or 1 row).
          await tx.personProfile.updateMany({
            where: { sellerId },
            data: {
              firstName: t.deletedAccountName,
              lastName: null,
              displayName: null,
              bio: null,
              birthday: null,
              profileImage: null,
              coverImage: null,
            },
          });
          await tx.businessProfile.updateMany({
            where: { sellerId },
            data: {
              businessName: t.deletedAccountName,
              description: null,
              logo: null,
              coverImage: null,
              legalBusinessName: null,
              taxId: null,
              legalRepresentative: null,
              legalRepresentativeTaxId: null,
              businessHours: Prisma.DbNull,
            },
          });

          // Anonymise + lock the account itself.
          const lockedPassword = await hash(randomUUID(), await genSalt(12));
          await tx.seller.update({
            where: { id: sellerId },
            data: {
              email: `deleted+${sellerId}@deleted.ekoru`,
              password: lockedPassword,
              isActive: false,
              isVerified: false,
              address: null,
              phone: null,
              website: null,
              cityId: null,
              countryId: null,
              countyId: null,
              regionId: null,
              socialMediaLinks: Prisma.DbNull,
            },
          });

          // End every session. The password is gone, but an open tab or app
          // kept renewing its refresh token on the anonymised row (USR-17).
          // RefreshToken is the gateway's table, so raw SQL, as resetPassword.
          await tx.$executeRaw`
            UPDATE "RefreshToken"
               SET "isRevoked" = true
             WHERE "userId" = ${sellerId} AND "isRevoked" = false`;

          // And the phones trusted for biometric sign-in (WEB-20).
          await forgetTrustedDevices(tx, sellerId);
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      );

      return true;
    } catch (error) {
      if (
        error instanceof UnAuthorizedError ||
        error instanceof BadRequestError ||
        error instanceof NotFoundError
      ) {
        throw error;
      }
      this.logger.error('Error deleting account:', error);
      throw new InternalServerError(t.errorDeleteAccount);
    }
  }

  async addPoints({
    adminId,
    targetId,
    points,
    language,
  }: {
    adminId: string;
    targetId: string;
    points: number;
    language: Language;
  }) {
    const t = accountMessages[language];
    try {
      await this.assertAdmin({
        adminId,
        t,
        permission: AdminPermission.MANAGE_USERS,
      });

      // An admin grant (or deduction) is a BONUS award, so it shows in the
      // seller's history and moves their level.
      await this.points.award({
        sellerId: targetId,
        kind: 'BONUS',
        reference: `admin-grant:${randomUUID()}`,
        points: points,
      });
      return await this.prisma.seller.findUniqueOrThrow({
        where: { id: targetId },
      });
    } catch (error) {
      if (error instanceof UnAuthorizedError) throw error;
      this.logger.error('Error adding points:', error);
      throw new InternalServerError(t.errorAddPoints);
    }
  }

  async deductPoints({
    adminId,
    targetId,
    points,
    language,
  }: {
    adminId: string;
    targetId: string;
    points: number;
    language: Language;
  }) {
    const t = accountMessages[language];
    try {
      await this.assertAdmin({
        adminId,
        t,
        permission: AdminPermission.MANAGE_USERS,
      });

      // An admin grant (or deduction) is a BONUS award, so it shows in the
      // seller's history and moves their level.
      await this.points.award({
        sellerId: targetId,
        kind: 'BONUS',
        reference: `admin-grant:${randomUUID()}`,
        points: -points,
      });
      return await this.prisma.seller.findUniqueOrThrow({
        where: { id: targetId },
      });
    } catch (error) {
      if (error instanceof UnAuthorizedError) throw error;
      this.logger.error('Error deducting points:', error);
      throw new InternalServerError(t.errorDeductPoints);
    }
  }

  async updateSellerCategory({
    adminId,
    targetId,
    categoryId,
    language,
  }: {
    adminId: string;
    targetId: string;
    categoryId: number;
    language: Language;
  }) {
    const t = accountMessages[language];
    try {
      await this.assertAdmin({
        adminId,
        t,
        permission: AdminPermission.MANAGE_USERS,
      });

      const parsedCategoryId = Number(categoryId);
      const seller = await this.prisma.seller.update({
        where: { id: targetId },
        data: { sellerLevelId: parsedCategoryId },
      });

      return seller;
    } catch (error) {
      if (error instanceof UnAuthorizedError) throw error;
      this.logger.error('Error updating seller category:', error);
      throw new InternalServerError(t.errorUpdateSellerCategory);
    }
  }

  async updatePassword({
    sellerId,
    currentPassword,
    newPassword,
    language,
  }: {
    sellerId: string;
    currentPassword: string;
    newPassword: string;
    language: Language;
  }) {
    const t = accountMessages[language];
    try {
      if (!sellerId) {
        throw new UnAuthorizedError(t.unauthorized);
      }

      const seller = await this.prisma.seller.findUnique({
        where: { id: sellerId },
      });

      if (!seller || !(await compare(currentPassword, seller.password))) {
        throw new BadRequestError(t.incorrectPassword);
      }

      // The same floor as the reset link. Any length passed here, one
      // character included (USR-17).
      if (
        typeof newPassword !== 'string' ||
        newPassword.length < MIN_PASSWORD_LENGTH
      ) {
        throw new BadRequestError(t.weakPassword);
      }

      const salt = await genSalt(12);
      const hashedNewPassword = await hash(newPassword, salt);

      await this.prisma.$transaction(async (tx) => {
        await tx.seller.update({
          where: { id: sellerId },
          data: { password: hashedNewPassword },
        });

        // Whoever else holds a session on the old password loses it: a
        // changed password is how an owner shuts out someone who got in.
        // This device's session goes too, so the web signs in again with the
        // new password right after this call. Raw SQL, as resetPassword.
        await tx.$executeRaw`
          UPDATE "RefreshToken"
             SET "isRevoked" = true
           WHERE "userId" = ${sellerId} AND "isRevoked" = false`;
      });

      return seller;
    } catch (error) {
      if (
        error instanceof UnAuthorizedError ||
        error instanceof BadRequestError
      )
        throw error;
      this.logger.error('Error updating password:', error);
      throw new InternalServerError(t.errorUpdatePassword);
    }
  }

  /**
   * Step one of account recovery: email a one-time link to the address given.
   *
   * Always resolves `true`. Reporting "no such account" here would turn a
   * public mutation into an address-existence oracle, so an unknown or
   * deactivated address is indistinguishable from a delivered one. The only
   * failure the caller ever sees is an infrastructure error.
   */
  async requestPasswordReset({
    email,
    language,
  }: {
    email: string;
    language: Language;
  }): Promise<boolean> {
    const t = accountMessages[language];
    try {
      const seller = await this.prisma.seller.findUnique({
        where: { email: email.trim().toLowerCase() },
        select: {
          id: true,
          email: true,
          isActive: true,
          contentLanguage: true,
          personProfile: { select: { displayName: true, firstName: true } },
          businessProfile: { select: { businessName: true } },
        },
      });

      // Deactivated accounts included: a locked or deleted account must not be
      // recoverable through the same door as a live one.
      if (!seller?.isActive) return true;

      const recentlySent = await this.prisma.passwordResetToken.findFirst({
        where: {
          sellerId: seller.id,
          usedAt: null,
          createdAt: { gt: new Date(Date.now() - RESET_RESEND_COOLDOWN_MS) },
        },
        select: { id: true },
      });
      if (recentlySent) return true;

      const token = randomBytes(32).toString('hex');
      // Issuing a link invalidates every earlier one for this account, so a
      // forwarded or leaked older email stops working the moment a new one is
      // requested.
      await this.prisma.$transaction([
        this.prisma.passwordResetToken.deleteMany({
          where: { sellerId: seller.id },
        }),
        this.prisma.passwordResetToken.create({
          data: {
            sellerId: seller.id,
            tokenHash: hashResetToken(token),
            expiresAt: new Date(
              Date.now() + RESET_TOKEN_TTL_MINUTES * 60 * 1000,
            ),
          },
        }),
      ]);

      const locale = toLocale(seller.contentLanguage);
      const sent = await this.mailService.sendPasswordResetEmail({
        email: seller.email,
        locale,
        data: {
          name: sellerDisplayName(seller),
          resetUrl: `${APP_BASE_URL}/${locale}/reset-password?token=${token}`,
          expiresInMinutes: RESET_TOKEN_TTL_MINUTES,
        },
      });
      if (!sent) {
        this.logger.error(
          `Password reset email could not be delivered for seller ${seller.id}`,
        );
      }

      return true;
    } catch (error) {
      this.logger.error('Error requesting password reset:', error);
      throw new InternalServerError(t.errorRequestPasswordReset);
    }
  }

  /**
   * Emails the code of a two-step sign-in (WEB-20). The gateway checked the
   * password and keeps the challenge; this only writes and sends the mail.
   * Returns whether SMTP accepted it, false for an unknown or inactive account.
   */
  async sendLoginCodeEmail({
    sellerId,
    code,
    expiresInMinutes,
    language,
  }: {
    sellerId: string;
    code: string;
    expiresInMinutes: number;
    language?: string;
  }): Promise<boolean> {
    const seller = await this.prisma.seller.findUnique({
      where: { id: sellerId },
      select: {
        id: true,
        email: true,
        contentLanguage: true,
        personProfile: { select: { displayName: true, firstName: true } },
        businessProfile: { select: { businessName: true } },
      },
    });
    // A paused account still signs in (to resume itself), so only a missing
    // or deleted one is refused.
    if (!seller || seller.email.endsWith(DELETED_EMAIL_SUFFIX)) return false;

    const sent = await this.mailService.sendLoginCodeEmail({
      email: seller.email,
      // The language of the screen asking for the code, else the seller's.
      locale: language ?? toLocale(seller.contentLanguage),
      data: { name: sellerDisplayName(seller), code, expiresInMinutes },
    });
    if (!sent) {
      this.logger.error(
        `Sign-in code email could not be delivered for seller ${seller.id}`,
      );
    }
    return sent;
  }

  /**
   * Step two: exchange a valid token for a new password.
   *
   * Consuming the token, writing the hash and revoking sessions happen in one
   * transaction — a half-applied reset would either leave the link reusable or
   * leave old sessions alive on a password the owner no longer knows.
   */
  async resetPassword({
    token,
    newPassword,
    language,
  }: {
    token: string;
    newPassword: string;
    language: Language;
  }): Promise<boolean> {
    const t = accountMessages[language];
    try {
      if (newPassword.length < MIN_PASSWORD_LENGTH) {
        throw new BadRequestError(t.weakPassword);
      }

      const record = await this.prisma.passwordResetToken.findUnique({
        where: { tokenHash: hashResetToken(token) },
      });
      if (!record || record.usedAt) {
        throw new BadRequestError(t.invalidResetToken);
      }
      if (record.expiresAt.getTime() <= Date.now()) {
        throw new BadRequestError(t.expiredResetToken);
      }

      const hashedPassword = await hash(newPassword, await genSalt(12));

      await this.prisma.$transaction(async (tx) => {
        // Claim the token first, and only while it is still unused: two
        // parallel submissions of the same link cannot both win this update.
        const claimed = await tx.passwordResetToken.updateMany({
          where: { id: record.id, usedAt: null },
          data: { usedAt: new Date() },
        });
        if (claimed.count === 0) {
          throw new BadRequestError(t.invalidResetToken);
        }

        await tx.seller.update({
          where: { id: record.sellerId },
          data: { password: hashedPassword },
        });

        // Whoever held the old password loses their sessions. RefreshToken is
        // the gateway's table — same database, absent from this client's
        // schema — so it is updated with raw SQL, as deleteAccount does for
        // other subgraphs' tables.
        await tx.$executeRaw`
          UPDATE "RefreshToken"
             SET "isRevoked" = true
           WHERE "userId" = ${record.sellerId} AND "isRevoked" = false`;
      });

      this.logger.log(`Password reset completed for seller ${record.sellerId}`);
      return true;
    } catch (error) {
      if (error instanceof BadRequestError) throw error;
      this.logger.error('Error resetting password:', error);
      throw new InternalServerError(t.errorResetPassword);
    }
  }

  // ─── Seller Labels (admin) ──────────────────────────────────────────────────

  /**
   * Platform admin with the permission the panel gates the screen with:
   * MANAGE_SETTINGS for seller labels and levels, points per transaction kind
   * and notification templates; MANAGE_USERS for changing one seller's points
   * or level. Any admin token used to pass (USR-8).
   */
  private async assertAdmin({
    adminId,
    t,
    permission = AdminPermission.MANAGE_SETTINGS,
  }: {
    adminId: string;
    t: AccountMessages;
    permission?: AdminPermission;
  }): Promise<void> {
    await assertAdminCan(this.prisma, {
      adminId,
      permission,
      messages: { unauthorized: t.unauthorized, forbidden: t.forbidden },
    });
  }

  async getSellerLabels(language: Language) {
    const t = accountMessages[language];
    try {
      return await this.prisma.sellerLabel.findMany({
        include: { translations: true },
        orderBy: { transactionsRequired: 'asc' },
      });
    } catch (error) {
      this.logger.error('Error fetching seller labels:', error);
      throw new InternalServerError(t.errorGetLabels);
    }
  }

  async getSellerLabelById({
    id,
    language,
  }: {
    id: number;
    language: Language;
  }) {
    const t = accountMessages[language];
    try {
      const label = await this.prisma.sellerLabel.findUnique({
        where: { id },
        include: { translations: true },
      });
      if (!label) throw new NotFoundError(t.labelNotFound);
      return label;
    } catch (error) {
      if (error instanceof NotFoundError) throw error;
      this.logger.error('Error fetching seller label:', error);
      throw new InternalServerError(t.errorGetLabel);
    }
  }

  async createSellerLabel({
    adminId,
    input,
    language,
  }: {
    adminId: string;
    input: CreateSellerLabelInput;
    language: Language;
  }) {
    const t = accountMessages[language];
    try {
      await this.assertAdmin({ adminId, t });

      const existing = await this.prisma.sellerLabel.findUnique({
        where: { labelName: input.labelName },
        select: { id: true },
      });
      if (existing) throw new BadRequestError(t.labelNameExists);

      return await this.prisma.sellerLabel.create({
        data: {
          labelName: input.labelName,
          transactionKind: input.transactionKind,
          transactionsRequired: input.transactionsRequired,
          description: input.description,
          badgeIcon: input.badgeIcon,
        },
        include: { translations: true },
      });
    } catch (error) {
      if (
        error instanceof UnAuthorizedError ||
        error instanceof BadRequestError
      ) {
        throw error;
      }
      this.logger.error('Error creating seller label:', error);
      throw new InternalServerError(t.errorCreateLabel);
    }
  }

  async updateSellerLabel({
    adminId,
    id,
    input,
    language,
  }: {
    adminId: string;
    id: number;
    input: UpdateSellerLabelInput;
    language: Language;
  }) {
    const t = accountMessages[language];
    try {
      await this.assertAdmin({ adminId, t });

      const existing = await this.prisma.sellerLabel.findUnique({
        where: { id },
      });
      if (!existing) throw new NotFoundError(t.labelNotFound);

      if (input.labelName && input.labelName !== existing.labelName) {
        const nameTaken = await this.prisma.sellerLabel.findUnique({
          where: { labelName: input.labelName },
          select: { id: true },
        });
        if (nameTaken) throw new BadRequestError(t.labelNameExists);
      }

      return await this.prisma.sellerLabel.update({
        where: { id },
        data: {
          ...(input.labelName !== undefined && { labelName: input.labelName }),
          ...(input.transactionKind !== undefined && {
            transactionKind: input.transactionKind,
          }),
          ...(input.transactionsRequired !== undefined && {
            transactionsRequired: input.transactionsRequired,
          }),
          ...(input.description !== undefined && {
            description: input.description,
          }),
          ...(input.badgeIcon !== undefined && { badgeIcon: input.badgeIcon }),
        },
        include: { translations: true },
      });
    } catch (error) {
      if (
        error instanceof UnAuthorizedError ||
        error instanceof NotFoundError ||
        error instanceof BadRequestError
      ) {
        throw error;
      }
      this.logger.error('Error updating seller label:', error);
      throw new InternalServerError(t.errorUpdateLabel);
    }
  }

  /**
   * Guarded hard delete: refuses to delete a label that sellers have already
   * earned (would wipe their achievement history). Translations cascade.
   */
  async deleteSellerLabel({
    adminId,
    id,
    language,
  }: {
    adminId: string;
    id: number;
    language: Language;
  }) {
    const t = accountMessages[language];
    try {
      await this.assertAdmin({ adminId, t });

      const existing = await this.prisma.sellerLabel.findUnique({
        where: { id },
        include: { translations: true },
      });
      if (!existing) throw new NotFoundError(t.labelNotFound);

      const achievedCount = await this.prisma.sellerAchievedLabel.count({
        where: { labelId: id },
      });
      if (achievedCount > 0) throw new ConflictError(t.labelInUse);

      await this.prisma.sellerLabel.delete({ where: { id } });
      return existing;
    } catch (error) {
      if (
        error instanceof UnAuthorizedError ||
        error instanceof NotFoundError ||
        error instanceof ConflictError
      ) {
        throw error;
      }
      this.logger.error('Error deleting seller label:', error);
      throw new InternalServerError(t.errorDeleteLabel);
    }
  }

  async upsertSellerLabelTranslation({
    adminId,
    input,
    language,
  }: {
    adminId: string;
    input: UpsertSellerLabelTranslationInput;
    language: Language;
  }) {
    const t = accountMessages[language];
    try {
      await this.assertAdmin({ adminId, t });

      const label = await this.prisma.sellerLabel.findUnique({
        where: { id: input.sellerLabelId },
        select: { id: true },
      });
      if (!label) throw new NotFoundError(t.labelNotFound);

      return await this.prisma.sellerLabelTranslation.upsert({
        where: {
          sellerLabelId_language: {
            sellerLabelId: input.sellerLabelId,
            language: input.language,
          },
        },
        update: { labelName: input.labelName, description: input.description },
        create: {
          sellerLabelId: input.sellerLabelId,
          language: input.language,
          labelName: input.labelName,
          description: input.description,
        },
      });
    } catch (error) {
      if (
        error instanceof UnAuthorizedError ||
        error instanceof NotFoundError
      ) {
        throw error;
      }
      this.logger.error('Error saving seller label translation:', error);
      throw new InternalServerError(t.errorUpsertLabelTranslation);
    }
  }

  async deleteSellerLabelTranslation({
    adminId,
    sellerLabelId,
    translationLanguage,
    language,
  }: {
    adminId: string;
    sellerLabelId: number;
    translationLanguage: Language;
    language: Language;
  }) {
    const t = accountMessages[language];
    try {
      await this.assertAdmin({ adminId, t });

      const existing = await this.prisma.sellerLabelTranslation.findUnique({
        where: {
          sellerLabelId_language: {
            sellerLabelId,
            language: translationLanguage,
          },
        },
      });
      if (!existing) throw new NotFoundError(t.labelTranslationNotFound);

      return await this.prisma.sellerLabelTranslation.delete({
        where: {
          sellerLabelId_language: {
            sellerLabelId,
            language: translationLanguage,
          },
        },
      });
    } catch (error) {
      if (
        error instanceof UnAuthorizedError ||
        error instanceof NotFoundError
      ) {
        throw error;
      }
      this.logger.error('Error deleting seller label translation:', error);
      throw new InternalServerError(t.errorDeleteLabelTranslation);
    }
  }

  // ─── Seller Levels (admin) ──────────────────────────────────────────────────

  async getSellerLevels(language: Language) {
    const t = accountMessages[language];
    try {
      return await this.prisma.sellerLevel.findMany({
        include: { translations: true },
        orderBy: { minPoints: 'asc' },
      });
    } catch (error) {
      this.logger.error('Error fetching seller levels:', error);
      throw new InternalServerError(t.errorGetLevels);
    }
  }

  async getSellerLevelById({
    id,
    language,
  }: {
    id: number;
    language: Language;
  }) {
    const t = accountMessages[language];
    try {
      const level = await this.prisma.sellerLevel.findUnique({
        where: { id },
        include: { translations: true },
      });
      if (!level) throw new NotFoundError(t.levelNotFound);
      return level;
    } catch (error) {
      if (error instanceof NotFoundError) throw error;
      this.logger.error('Error fetching seller level:', error);
      throw new InternalServerError(t.errorGetLevel);
    }
  }

  async createSellerLevel({
    adminId,
    input,
    language,
  }: {
    adminId: string;
    input: CreateSellerLevelInput;
    language: Language;
  }) {
    const t = accountMessages[language];
    try {
      await this.assertAdmin({ adminId, t });

      const nameTaken = await this.prisma.sellerLevel.findUnique({
        where: { levelName: input.levelName },
        select: { id: true },
      });
      if (nameTaken) throw new BadRequestError(t.levelNameExists);

      const pointsTaken = await this.prisma.sellerLevel.findUnique({
        where: { minPoints: input.minPoints },
        select: { id: true },
      });
      if (pointsTaken) throw new BadRequestError(t.levelPointsExists);

      return await this.prisma.sellerLevel.create({
        data: {
          levelName: input.levelName,
          minPoints: input.minPoints,
          maxPoints: input.maxPoints,
          benefits: input.benefits ?? undefined,
          badgeIcon: input.badgeIcon,
        },
        include: { translations: true },
      });
    } catch (error) {
      if (
        error instanceof UnAuthorizedError ||
        error instanceof BadRequestError
      ) {
        throw error;
      }
      this.logger.error('Error creating seller level:', error);
      throw new InternalServerError(t.errorCreateLevel);
    }
  }

  async updateSellerLevel({
    adminId,
    id,
    input,
    language,
  }: {
    adminId: string;
    id: number;
    input: UpdateSellerLevelInput;
    language: Language;
  }) {
    const t = accountMessages[language];
    try {
      await this.assertAdmin({ adminId, t });

      const existing = await this.prisma.sellerLevel.findUnique({
        where: { id },
      });
      if (!existing) throw new NotFoundError(t.levelNotFound);

      if (input.levelName && input.levelName !== existing.levelName) {
        const nameTaken = await this.prisma.sellerLevel.findUnique({
          where: { levelName: input.levelName },
          select: { id: true },
        });
        if (nameTaken) throw new BadRequestError(t.levelNameExists);
      }

      if (
        input.minPoints !== undefined &&
        input.minPoints !== existing.minPoints
      ) {
        const pointsTaken = await this.prisma.sellerLevel.findUnique({
          where: { minPoints: input.minPoints },
          select: { id: true },
        });
        if (pointsTaken) throw new BadRequestError(t.levelPointsExists);
      }

      return await this.prisma.sellerLevel.update({
        where: { id },
        data: {
          ...(input.levelName !== undefined && { levelName: input.levelName }),
          ...(input.minPoints !== undefined && { minPoints: input.minPoints }),
          ...(input.maxPoints !== undefined && { maxPoints: input.maxPoints }),
          ...(input.benefits !== undefined && { benefits: input.benefits }),
          ...(input.badgeIcon !== undefined && { badgeIcon: input.badgeIcon }),
        },
        include: { translations: true },
      });
    } catch (error) {
      if (
        error instanceof UnAuthorizedError ||
        error instanceof NotFoundError ||
        error instanceof BadRequestError
      ) {
        throw error;
      }
      this.logger.error('Error updating seller level:', error);
      throw new InternalServerError(t.errorUpdateLevel);
    }
  }

  /**
   * Guarded hard delete: refuses to delete a level still assigned to sellers.
   * Translations cascade.
   */
  async deleteSellerLevel({
    adminId,
    id,
    language,
  }: {
    adminId: string;
    id: number;
    language: Language;
  }) {
    const t = accountMessages[language];
    try {
      await this.assertAdmin({ adminId, t });

      const existing = await this.prisma.sellerLevel.findUnique({
        where: { id },
        include: { translations: true },
      });
      if (!existing) throw new NotFoundError(t.levelNotFound);

      const sellerCount = await this.prisma.seller.count({
        where: { sellerLevelId: id },
      });
      if (sellerCount > 0) throw new ConflictError(t.levelInUse);

      await this.prisma.sellerLevel.delete({ where: { id } });
      return existing;
    } catch (error) {
      if (
        error instanceof UnAuthorizedError ||
        error instanceof NotFoundError ||
        error instanceof ConflictError
      ) {
        throw error;
      }
      this.logger.error('Error deleting seller level:', error);
      throw new InternalServerError(t.errorDeleteLevel);
    }
  }

  async upsertSellerLevelTranslation({
    adminId,
    input,
    language,
  }: {
    adminId: string;
    input: UpsertSellerLevelTranslationInput;
    language: Language;
  }) {
    const t = accountMessages[language];
    try {
      await this.assertAdmin({ adminId, t });

      const level = await this.prisma.sellerLevel.findUnique({
        where: { id: input.sellerLevelId },
        select: { id: true },
      });
      if (!level) throw new NotFoundError(t.levelNotFound);

      return await this.prisma.sellerLevelTranslation.upsert({
        where: {
          sellerLevelId_language: {
            sellerLevelId: input.sellerLevelId,
            language: input.language,
          },
        },
        update: { levelName: input.levelName },
        create: {
          sellerLevelId: input.sellerLevelId,
          language: input.language,
          levelName: input.levelName,
        },
      });
    } catch (error) {
      if (
        error instanceof UnAuthorizedError ||
        error instanceof NotFoundError
      ) {
        throw error;
      }
      this.logger.error('Error saving seller level translation:', error);
      throw new InternalServerError(t.errorUpsertLevelTranslation);
    }
  }

  async deleteSellerLevelTranslation({
    adminId,
    sellerLevelId,
    translationLanguage,
    language,
  }: {
    adminId: string;
    sellerLevelId: number;
    translationLanguage: Language;
    language: Language;
  }) {
    const t = accountMessages[language];
    try {
      await this.assertAdmin({ adminId, t });

      const existing = await this.prisma.sellerLevelTranslation.findUnique({
        where: {
          sellerLevelId_language: {
            sellerLevelId,
            language: translationLanguage,
          },
        },
      });
      if (!existing) throw new NotFoundError(t.levelTranslationNotFound);

      return await this.prisma.sellerLevelTranslation.delete({
        where: {
          sellerLevelId_language: {
            sellerLevelId,
            language: translationLanguage,
          },
        },
      });
    } catch (error) {
      if (
        error instanceof UnAuthorizedError ||
        error instanceof NotFoundError
      ) {
        throw error;
      }
      this.logger.error('Error deleting seller level translation:', error);
      throw new InternalServerError(t.errorDeleteLevelTranslation);
    }
  }

  // ─── Bulk upserts (admin panel XLSX import / row edits) ─────────────────────
  //
  // Rows with an `id` update; rows without an `id` create (translations without
  // an id are matched by their parent+language unique key first). Rows are
  // processed independently so one bad spreadsheet line never aborts the batch.

  async bulkUpsertSellerLabels({
    adminId,
    rows,
    language,
  }: {
    adminId: string;
    rows: SellerLabelUpsertRowInput[];
    language: Language;
  }) {
    await this.assertAdmin({ adminId, t: accountMessages[language] });

    return processBulkRows(this.logger, rows, async (row) => {
      const data = pickDefined({
        labelName: row.labelName,
        transactionKind: row.transactionKind,
        transactionsRequired: row.transactionsRequired,
        description: row.description,
        badgeIcon: row.badgeIcon,
      });

      if (row.id != null) {
        await this.prisma.sellerLabel.update({ where: { id: row.id }, data });
        return { outcome: 'updated', id: row.id };
      }

      requireBulkFields(row, [
        'labelName',
        'transactionKind',
        'transactionsRequired',
      ]);
      const created = await this.prisma.sellerLabel.create({
        data: {
          labelName: row.labelName!,
          transactionKind: row.transactionKind!,
          transactionsRequired: row.transactionsRequired!,
          description: row.description,
          badgeIcon: row.badgeIcon,
        },
      });
      return { outcome: 'created', id: created.id };
    });
  }

  async bulkUpsertSellerLabelTranslations({
    adminId,
    rows,
    language,
  }: {
    adminId: string;
    rows: SellerLabelTranslationUpsertRowInput[];
    language: Language;
  }) {
    await this.assertAdmin({ adminId, t: accountMessages[language] });

    return processBulkRows(this.logger, rows, async (row) => {
      const data = pickDefined({
        labelName: row.labelName,
        description: row.description,
      });

      if (row.id != null) {
        await this.prisma.sellerLabelTranslation.update({
          where: { id: row.id },
          data,
        });
        return { outcome: 'updated', id: row.id };
      }

      const { sellerLabelId, language: rowLanguage } = row;
      if (sellerLabelId == null || !rowLanguage) {
        throw new Error(
          'sellerLabelId and language are required when no id is provided',
        );
      }

      const existing = await this.prisma.sellerLabelTranslation.findUnique({
        where: {
          sellerLabelId_language: { sellerLabelId, language: rowLanguage },
        },
        select: { id: true },
      });

      if (existing) {
        await this.prisma.sellerLabelTranslation.update({
          where: { id: existing.id },
          data,
        });
        return { outcome: 'updated', id: existing.id };
      }

      requireBulkFields(row, ['labelName']);
      const created = await this.prisma.sellerLabelTranslation.create({
        data: {
          sellerLabelId,
          language: rowLanguage,
          labelName: row.labelName!,
          description: row.description,
        },
      });
      return { outcome: 'created', id: created.id };
    });
  }

  async bulkUpsertSellerLevels({
    adminId,
    rows,
    language,
  }: {
    adminId: string;
    rows: SellerLevelUpsertRowInput[];
    language: Language;
  }) {
    await this.assertAdmin({ adminId, t: accountMessages[language] });

    return processBulkRows(this.logger, rows, async (row) => {
      const data = pickDefined({
        levelName: row.levelName,
        minPoints: row.minPoints,
        maxPoints: row.maxPoints,
        badgeIcon: row.badgeIcon,
        // `benefits` is JSON text on the wire; parse only when provided.
        benefits: this.parseBenefits(row.benefits),
      });

      if (row.id != null) {
        await this.prisma.sellerLevel.update({ where: { id: row.id }, data });
        return { outcome: 'updated', id: row.id };
      }

      requireBulkFields(row, ['levelName', 'minPoints']);
      const created = await this.prisma.sellerLevel.create({
        data: {
          levelName: row.levelName!,
          minPoints: row.minPoints!,
          maxPoints: row.maxPoints,
          badgeIcon: row.badgeIcon,
          benefits: this.parseBenefits(row.benefits),
        },
      });
      return { outcome: 'created', id: created.id };
    });
  }

  async bulkUpsertSellerLevelTranslations({
    adminId,
    rows,
    language,
  }: {
    adminId: string;
    rows: SellerLevelTranslationUpsertRowInput[];
    language: Language;
  }) {
    await this.assertAdmin({ adminId, t: accountMessages[language] });

    return processBulkRows(this.logger, rows, async (row) => {
      const data = pickDefined({ levelName: row.levelName });

      if (row.id != null) {
        await this.prisma.sellerLevelTranslation.update({
          where: { id: row.id },
          data,
        });
        return { outcome: 'updated', id: row.id };
      }

      const { sellerLevelId, language: rowLanguage } = row;
      if (sellerLevelId == null || !rowLanguage) {
        throw new Error(
          'sellerLevelId and language are required when no id is provided',
        );
      }

      const existing = await this.prisma.sellerLevelTranslation.findUnique({
        where: {
          sellerLevelId_language: { sellerLevelId, language: rowLanguage },
        },
        select: { id: true },
      });

      if (existing) {
        await this.prisma.sellerLevelTranslation.update({
          where: { id: existing.id },
          data,
        });
        return { outcome: 'updated', id: existing.id };
      }

      requireBulkFields(row, ['levelName']);
      const created = await this.prisma.sellerLevelTranslation.create({
        data: {
          sellerLevelId,
          language: rowLanguage,
          levelName: row.levelName!,
        },
      });
      return { outcome: 'created', id: created.id };
    });
  }

  // ─── Points by transaction kind (admin) ─────────────────────────────────────

  async getPointsByTransactionKinds() {
    try {
      return await this.prisma.pointsByTransactionKind.findMany({
        orderBy: { transactionKind: 'asc' },
      });
    } catch (error) {
      this.logger.error('Error fetching points by transaction kind:', error);
      throw new InternalServerError(bulkErrorMessage(error));
    }
  }

  getPointsByTransactionKindById({ id }: { id: number }) {
    return this.prisma.pointsByTransactionKind.findUnique({ where: { id } });
  }

  async deletePointsByTransactionKind({
    adminId,
    id,
    language,
  }: {
    adminId: string;
    id: number;
    language: Language;
  }) {
    const t = accountMessages[language];
    await this.assertAdmin({ adminId, t });
    try {
      return await this.prisma.pointsByTransactionKind.delete({
        where: { id },
      });
    } catch (error) {
      this.logger.error('Error deleting points by transaction kind:', error);
      throw new InternalServerError(bulkErrorMessage(error));
    }
  }

  async bulkUpsertPointsByTransactionKind({
    adminId,
    rows,
    language,
  }: {
    adminId: string;
    rows: PointsByTransactionKindUpsertRowInput[];
    language: Language;
  }) {
    await this.assertAdmin({ adminId, t: accountMessages[language] });

    return processBulkRows(this.logger, rows, async (row) => {
      const data = pickDefined({
        transactionKind: row.transactionKind,
        pointsAwarded: row.pointsAwarded,
        pointsPerKgCo2: row.pointsPerKgCo2,
        pointsPerCubicMeterWater: row.pointsPerCubicMeterWater,
        maxImpactPoints: row.maxImpactPoints,
        description: row.description,
      });

      if (row.id != null) {
        await this.prisma.pointsByTransactionKind.update({
          where: { id: row.id },
          data,
        });
        return { outcome: 'updated', id: row.id };
      }

      // No id: `transactionKind` is unique, so match on it to update in place.
      if (row.transactionKind != null) {
        const existing = await this.prisma.pointsByTransactionKind.findUnique({
          where: { transactionKind: row.transactionKind },
          select: { id: true },
        });
        if (existing) {
          await this.prisma.pointsByTransactionKind.update({
            where: { id: existing.id },
            data,
          });
          return { outcome: 'updated', id: existing.id };
        }
      }

      requireBulkFields(row, ['transactionKind', 'pointsAwarded']);
      const created = await this.prisma.pointsByTransactionKind.create({
        data: {
          transactionKind: row.transactionKind!,
          pointsAwarded: row.pointsAwarded!,
          pointsPerKgCo2: row.pointsPerKgCo2 ?? 0,
          pointsPerCubicMeterWater: row.pointsPerCubicMeterWater ?? 0,
          maxImpactPoints: row.maxImpactPoints ?? null,
          description: row.description,
        },
      });
      return { outcome: 'created', id: created.id };
    });
  }

  // ─── Notification templates (admin) ─────────────────────────────────────────

  async getNotificationTemplates() {
    try {
      return await this.prisma.notificationTemplate.findMany({
        include: { translations: true },
        orderBy: { type: 'asc' },
      });
    } catch (error) {
      this.logger.error('Error fetching notification templates:', error);
      throw new InternalServerError(bulkErrorMessage(error));
    }
  }

  getNotificationTemplateById({ id }: { id: number }) {
    return this.prisma.notificationTemplate.findUnique({
      where: { id },
      include: { translations: true },
    });
  }

  async deleteNotificationTemplate({
    adminId,
    id,
    language,
  }: {
    adminId: string;
    id: number;
    language: Language;
  }) {
    await this.assertAdmin({ adminId, t: accountMessages[language] });
    try {
      const deleted = await this.prisma.notificationTemplate.delete({
        where: { id },
      });
      this.invalidateNotificationCopy();
      return deleted;
    } catch (error) {
      this.logger.error('Error deleting notification template:', error);
      throw new InternalServerError(bulkErrorMessage(error));
    }
  }

  async deleteNotificationTemplateTranslation({
    adminId,
    notificationTemplateId,
    translationLanguage,
    language,
  }: {
    adminId: string;
    notificationTemplateId: number;
    translationLanguage: Language;
    language: Language;
  }) {
    await this.assertAdmin({ adminId, t: accountMessages[language] });
    try {
      const deleted = await this.prisma.notificationTemplateTranslation.delete({
        where: {
          notificationTemplateId_language: {
            notificationTemplateId,
            language: translationLanguage,
          },
        },
      });
      this.invalidateNotificationCopy();
      return deleted;
    } catch (error) {
      this.logger.error(
        'Error deleting notification template translation:',
        error,
      );
      throw new InternalServerError(bulkErrorMessage(error));
    }
  }

  async bulkUpsertNotificationTemplates({
    adminId,
    rows,
    language,
  }: {
    adminId: string;
    rows: NotificationTemplateUpsertRowInput[];
    language: Language;
  }) {
    await this.assertAdmin({ adminId, t: accountMessages[language] });

    // A partially-failed batch still changed some rows, so the cache is dropped
    // regardless of the per-row outcomes.
    try {
      return await processBulkRows(this.logger, rows, async (row) => {
        const data = pickDefined({
          type: row.type,
          title: row.title,
          message: row.message,
          isActive: row.isActive,
        });

        if (row.id != null) {
          await this.prisma.notificationTemplate.update({
            where: { id: row.id },
            data,
          });
          return { outcome: 'updated', id: row.id };
        }

        // No id: `type` is unique, so match on it to update in place.
        if (row.type != null) {
          const existing = await this.prisma.notificationTemplate.findUnique({
            where: { type: row.type },
            select: { id: true },
          });
          if (existing) {
            await this.prisma.notificationTemplate.update({
              where: { id: existing.id },
              data,
            });
            return { outcome: 'updated', id: existing.id };
          }
        }

        requireBulkFields(row, ['type', 'title', 'message']);
        const created = await this.prisma.notificationTemplate.create({
          data: {
            type: row.type!,
            title: row.title!,
            message: row.message!,
            isActive: row.isActive ?? undefined,
          },
        });
        return { outcome: 'created', id: created.id };
      });
    } finally {
      this.invalidateNotificationCopy();
    }
  }

  async bulkUpsertNotificationTemplateTranslations({
    adminId,
    rows,
    language,
  }: {
    adminId: string;
    rows: NotificationTemplateTranslationUpsertRowInput[];
    language: Language;
  }) {
    await this.assertAdmin({ adminId, t: accountMessages[language] });

    try {
      return await processBulkRows(this.logger, rows, async (row) => {
        const data = pickDefined({ title: row.title, message: row.message });

        if (row.id != null) {
          await this.prisma.notificationTemplateTranslation.update({
            where: { id: row.id },
            data,
          });
          return { outcome: 'updated', id: row.id };
        }

        const { notificationTemplateId, language: rowLanguage } = row;
        if (notificationTemplateId == null || !rowLanguage) {
          throw new Error(
            'notificationTemplateId and language are required when no id is provided',
          );
        }

        const existing =
          await this.prisma.notificationTemplateTranslation.findUnique({
            where: {
              notificationTemplateId_language: {
                notificationTemplateId,
                language: rowLanguage,
              },
            },
            select: { id: true },
          });

        if (existing) {
          await this.prisma.notificationTemplateTranslation.update({
            where: { id: existing.id },
            data,
          });
          return { outcome: 'updated', id: existing.id };
        }

        requireBulkFields(row, ['title', 'message']);
        const created =
          await this.prisma.notificationTemplateTranslation.create({
            data: {
              notificationTemplateId,
              language: rowLanguage,
              title: row.title!,
              message: row.message!,
            },
          });
        return { outcome: 'created', id: created.id };
      });
    } finally {
      this.invalidateNotificationCopy();
    }
  }

  // ─── Bulk helpers ───────────────────────────────────────────────────────────

  /**
   * Parses the JSON-text `benefits` cell for a `Json?` column: `undefined`
   * leaves it untouched, an empty cell clears it (`Prisma.DbNull`), otherwise
   * the parsed JSON value is stored.
   */
  private parseBenefits(
    benefits?: string | null,
  ): Prisma.InputJsonValue | typeof Prisma.DbNull | undefined {
    if (benefits === undefined) return undefined;
    if (benefits === null || benefits.trim() === '') return Prisma.DbNull;
    try {
      return JSON.parse(benefits) as Prisma.InputJsonValue;
    } catch {
      throw new Error('benefits: not valid JSON');
    }
  }
}
