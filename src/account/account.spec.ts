import { Test, TestingModule } from '@nestjs/testing';
import { AccountService } from './account.service';
import { PrismaService } from '../prisma/prisma.service';
import { SellersService } from '../sellers/sellers.service';
import { NotificationRenderer } from '../notifications/notification-renderer';
import { MailService } from '../mail/mail.service';
import { PointsService } from '../points/points.service';
import {
  UnAuthorizedError,
  BadRequestError,
  NotFoundError,
  ConflictError,
  InternalServerError,
} from '../common/exceptions';
import { Language, NotificationType, TransactionKind } from '../graphql/enums';
import { accountMessages } from './account.i18n';
import * as bcrypt from 'bcrypt';
import { createHash } from 'crypto';

jest.mock('bcrypt');

describe('AccountService', () => {
  let service: AccountService;
  let prisma: any;
  let mockNotificationRenderer: { invalidate: jest.Mock };
  let mockMailService: {
    sendPasswordResetEmail: jest.Mock;
    sendLoginCodeEmail: jest.Mock;
  };

  const mockSeller = {
    id: 'seller-123',
    email: 'test@example.com',
    password: 'hashed-password',
    isActive: true,
    points: 100,
    sellerLevelId: 1,
  };

  // Platform admin holding both permissions the account module checks.
  const accountAdmin = {
    adminType: 'PLATFORM',
    role: 'MODERATOR',
    permissions: ['MANAGE_USERS', 'MANAGE_SETTINGS'],
    isActive: true,
    sellerId: null,
  };

  const mockPointsService = {
    award: jest.fn().mockResolvedValue(50),
    updateLevel: jest.fn().mockResolvedValue(undefined),
  };

  beforeEach(async () => {
    const mockPrismaService = {
      admin: {
        findUnique: jest.fn().mockResolvedValue(accountAdmin),
      },
      seller: {
        update: jest.fn(),
        findUnique: jest.fn(),
        findUniqueOrThrow: jest.fn(),
        count: jest.fn().mockResolvedValue(0),
      },
      // No ban unless a test says so (USR-17).
      bannedSeller: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      sellerLabel: {
        findMany: jest.fn(),
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
      },
      sellerLabelTranslation: {
        upsert: jest.fn(),
        findUnique: jest.fn(),
        delete: jest.fn(),
      },
      sellerAchievedLabel: {
        count: jest.fn().mockResolvedValue(0),
      },
      sellerLevel: {
        findMany: jest.fn(),
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
      },
      sellerLevelTranslation: {
        upsert: jest.fn(),
        findUnique: jest.fn(),
        delete: jest.fn(),
      },
      notificationTemplate: {
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
      },
      notificationTemplateTranslation: {
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
      },
      passwordResetToken: {
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn(),
        create: jest.fn(),
        deleteMany: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      $executeRaw: jest.fn(),
      $transaction: jest.fn(),
    };

    // Both call styles are used: an array of operations (issuing a reset token)
    // and a callback receiving `tx` (consuming one).
    mockPrismaService.$transaction.mockImplementation((arg: unknown) =>
      typeof arg === 'function'
        ? (arg as (tx: unknown) => unknown)(mockPrismaService)
        : Promise.all(arg as unknown[]),
    );

    mockNotificationRenderer = { invalidate: jest.fn() };

    const mockSellersService = {
      getPendingObligations: jest.fn().mockResolvedValue({ total: 0 }),
    };

    mockMailService = {
      sendPasswordResetEmail: jest.fn().mockResolvedValue(true),
      sendLoginCodeEmail: jest.fn().mockResolvedValue(true),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AccountService,
        {
          provide: PrismaService,
          useValue: mockPrismaService,
        },
        {
          provide: SellersService,
          useValue: mockSellersService,
        },
        {
          provide: NotificationRenderer,
          useValue: mockNotificationRenderer,
        },
        {
          provide: MailService,
          useValue: mockMailService,
        },
        {
          provide: PointsService,
          useValue: mockPointsService,
        },
      ],
    }).compile();

    service = module.get<AccountService>(AccountService);
    prisma = module.get(PrismaService);
  });

  describe('admin permissions (USR-8)', () => {
    it('rejects a business admin on seller labels as FORBIDDEN', async () => {
      prisma.admin.findUnique.mockResolvedValue({
        ...accountAdmin,
        adminType: 'BUSINESS',
      });

      await expect(
        service.deleteSellerLabel({
          adminId: 'admin-biz',
          id: 1,
          language: Language.ES,
        } as any),
      ).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
      expect(prisma.sellerLabel.delete).not.toHaveBeenCalled();
    });

    it("needs MANAGE_USERS to change a seller's points", async () => {
      prisma.admin.findUnique.mockResolvedValue({
        ...accountAdmin,
        permissions: ['MANAGE_SETTINGS'],
      });

      await expect(
        service.addPoints({
          adminId: 'admin-1',
          targetId: 'target-123',
          points: 50,
          language: Language.ES,
        }),
      ).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
      expect(prisma.seller.update).not.toHaveBeenCalled();
    });

    it('rejects an inactive admin', async () => {
      prisma.admin.findUnique.mockResolvedValue({
        ...accountAdmin,
        role: 'SUPER_ADMIN',
        isActive: false,
      });

      await expect(
        service.deductPoints({
          adminId: 'admin-1',
          targetId: 'target-123',
          points: 5,
          language: Language.EN,
        }),
      ).rejects.toThrow(accountMessages[Language.EN].forbidden);
    });
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('deactivateAccount', () => {
    it('should deactivate seller account successfully', async () => {
      const updatedSeller = { ...mockSeller, isActive: false };
      prisma.seller.update.mockResolvedValue(updatedSeller as any);

      const result = await service.deactivateAccount({
        sellerId: 'seller-123',
        language: Language.ES,
      });

      expect(result).toEqual(updatedSeller);
      expect(prisma.seller.update).toHaveBeenCalledWith({
        where: { id: 'seller-123' },
        data: { isActive: false },
      });
    });

    it('should throw UnAuthorizedError when sellerId is not provided', async () => {
      await expect(
        service.deactivateAccount({ sellerId: '', language: Language.ES }),
      ).rejects.toThrow(UnAuthorizedError);
      expect(prisma.seller.update).not.toHaveBeenCalled();
    });

    it('should throw InternalServerError on database error', async () => {
      prisma.seller.update.mockRejectedValue(new Error('Database error'));

      await expect(
        service.deactivateAccount({
          sellerId: 'seller-123',
          language: Language.ES,
        }),
      ).rejects.toThrow(InternalServerError);
    });
  });

  describe('reactivateAccount', () => {
    beforeEach(() => {
      prisma.seller.findUnique.mockResolvedValue({ email: mockSeller.email });
    });

    it('refuses a banned seller, who would otherwise undo the ban (USR-17)', async () => {
      prisma.bannedSeller.findFirst.mockResolvedValue({ id: 'ban-1' });

      await expect(
        service.reactivateAccount({
          sellerId: 'seller-123',
          language: Language.ES,
        }),
      ).rejects.toThrow(accountMessages[Language.ES].accountSuspended);

      expect(prisma.seller.update).not.toHaveBeenCalled();
      // Only a ban in force counts: active, and with no end date or one ahead.
      expect(prisma.bannedSeller.findFirst).toHaveBeenCalledWith({
        where: {
          sellerId: 'seller-123',
          isActive: true,
          OR: [{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }],
        },
        select: { id: true },
      });
    });

    it('refuses a deleted account (USR-17)', async () => {
      prisma.seller.findUnique.mockResolvedValue({
        email: 'deleted+seller-123@deleted.ekoru',
      });

      await expect(
        service.reactivateAccount({
          sellerId: 'seller-123',
          language: Language.ES,
        }),
      ).rejects.toThrow(accountMessages[Language.ES].accountSuspended);
      expect(prisma.seller.update).not.toHaveBeenCalled();
    });

    it('answers not found for a seller that does not exist', async () => {
      prisma.seller.findUnique.mockResolvedValue(null);

      await expect(
        service.reactivateAccount({
          sellerId: 'seller-123',
          language: Language.ES,
        }),
      ).rejects.toThrow(NotFoundError);
      expect(prisma.seller.update).not.toHaveBeenCalled();
    });

    it('should reactivate seller account successfully', async () => {
      const updatedSeller = { ...mockSeller, isActive: true };
      prisma.seller.update.mockResolvedValue(updatedSeller as any);

      const result = await service.reactivateAccount({
        sellerId: 'seller-123',
        language: Language.ES,
      });

      expect(result).toEqual(updatedSeller);
      expect(prisma.seller.update).toHaveBeenCalledWith({
        where: { id: 'seller-123' },
        data: { isActive: true },
      });
    });

    it('should throw UnAuthorizedError when sellerId is not provided', async () => {
      await expect(
        service.reactivateAccount({ sellerId: '', language: Language.ES }),
      ).rejects.toThrow(UnAuthorizedError);
      expect(prisma.seller.update).not.toHaveBeenCalled();
    });

    it('should throw InternalServerError on database error', async () => {
      prisma.seller.update.mockRejectedValue(new Error('Database error'));

      await expect(
        service.reactivateAccount({
          sellerId: 'seller-123',
          language: Language.ES,
        }),
      ).rejects.toThrow(InternalServerError);
    });
  });

  describe('addPoints', () => {
    it('should add points to seller successfully', async () => {
      const updatedSeller = { ...mockSeller, points: 150 };
      prisma.seller.findUniqueOrThrow.mockResolvedValue(updatedSeller as any);

      const result = await service.addPoints({
        adminId: 'admin-1',
        targetId: 'target-123',
        points: 50,
        language: Language.ES,
      });

      expect(result).toEqual(updatedSeller);
      // Admin grants are BONUS awards through the points engine.
      expect(mockPointsService.award).toHaveBeenCalledWith({
        sellerId: 'target-123',
        kind: 'BONUS',
        reference: expect.stringMatching(/^admin-grant:/),
        points: 50,
      });
    });

    it('should throw UnAuthorizedError when sellerId is not provided', async () => {
      await expect(
        service.addPoints({
          adminId: '',
          targetId: 'target-123',
          points: 50,
          language: Language.ES,
        }),
      ).rejects.toThrow(UnAuthorizedError);
      expect(mockPointsService.award).not.toHaveBeenCalled();
    });

    it('should throw InternalServerError on database error', async () => {
      mockPointsService.award.mockRejectedValueOnce(
        new Error('Database error'),
      );

      await expect(
        service.addPoints({
          adminId: 'admin-1',
          targetId: 'target-123',
          points: 50,
          language: Language.ES,
        }),
      ).rejects.toThrow(InternalServerError);
    });
  });

  describe('deductPoints', () => {
    it('should deduct points from seller successfully', async () => {
      const updatedSeller = { ...mockSeller, points: 50 };
      prisma.seller.findUniqueOrThrow.mockResolvedValue(updatedSeller as any);

      const result = await service.deductPoints({
        adminId: 'admin-1',
        targetId: 'target-123',
        points: 50,
        language: Language.ES,
      });

      expect(result).toEqual(updatedSeller);
      // Admin grants are BONUS awards through the points engine.
      expect(mockPointsService.award).toHaveBeenCalledWith({
        sellerId: 'target-123',
        kind: 'BONUS',
        reference: expect.stringMatching(/^admin-grant:/),
        points: -50,
      });
    });

    it('should throw UnAuthorizedError when sellerId is not provided', async () => {
      await expect(
        service.deductPoints({
          adminId: '',
          targetId: 'target-123',
          points: 50,
          language: Language.ES,
        }),
      ).rejects.toThrow(UnAuthorizedError);
      expect(mockPointsService.award).not.toHaveBeenCalled();
    });

    it('should throw InternalServerError on database error', async () => {
      mockPointsService.award.mockRejectedValueOnce(
        new Error('Database error'),
      );

      await expect(
        service.deductPoints({
          adminId: 'admin-1',
          targetId: 'target-123',
          points: 50,
          language: Language.ES,
        }),
      ).rejects.toThrow(InternalServerError);
    });
  });

  describe('updateSellerCategory', () => {
    it('should update seller category successfully', async () => {
      const updatedSeller = { ...mockSeller, sellerLevelId: 2 };
      prisma.seller.update.mockResolvedValue(updatedSeller as any);

      const result = await service.updateSellerCategory({
        adminId: 'admin-1',
        targetId: 'target-123',
        categoryId: 2,
        language: Language.ES,
      });

      expect(result).toEqual(updatedSeller);
      expect(prisma.seller.update).toHaveBeenCalledWith({
        where: { id: 'target-123' },
        data: { sellerLevelId: 2 },
      });
    });

    it('should throw UnAuthorizedError when sellerId is not provided', async () => {
      await expect(
        service.updateSellerCategory({
          adminId: '',
          targetId: 'target-123',
          categoryId: 2,
          language: Language.ES,
        }),
      ).rejects.toThrow(UnAuthorizedError);
      expect(prisma.seller.update).not.toHaveBeenCalled();
    });

    it('should throw InternalServerError on database error', async () => {
      prisma.seller.update.mockRejectedValue(new Error('Database error'));

      await expect(
        service.updateSellerCategory({
          adminId: 'admin-1',
          targetId: 'target-123',
          categoryId: 2,
          language: Language.ES,
        }),
      ).rejects.toThrow(InternalServerError);
    });
  });

  describe('updatePassword', () => {
    beforeEach(() => {
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);
      (bcrypt.genSalt as jest.Mock).mockResolvedValue('salt');
      (bcrypt.hash as jest.Mock).mockResolvedValue('new-hashed-password');
    });

    it('should update password successfully', async () => {
      prisma.seller.findUnique.mockResolvedValue(mockSeller as any);
      prisma.seller.update.mockResolvedValue(mockSeller as any);

      const result = await service.updatePassword({
        sellerId: 'seller-123',
        currentPassword: 'currentPassword',
        newPassword: 'newPassword',
        language: Language.ES,
      });

      expect(result).toEqual(mockSeller);
      expect(prisma.seller.findUnique).toHaveBeenCalledWith({
        where: { id: 'seller-123' },
      });
      expect(bcrypt.compare).toHaveBeenCalledWith(
        'currentPassword',
        'hashed-password',
      );
      expect(bcrypt.genSalt).toHaveBeenCalledWith(12);
      expect(bcrypt.hash).toHaveBeenCalledWith('newPassword', 'salt');
      expect(prisma.seller.update).toHaveBeenCalledWith({
        where: { id: 'seller-123' },
        data: { password: 'new-hashed-password' },
      });
    });

    it('signs every other session out, in the same transaction (USR-17)', async () => {
      prisma.seller.findUnique.mockResolvedValue(mockSeller as any);

      await service.updatePassword({
        sellerId: 'seller-123',
        currentPassword: 'currentPassword',
        newPassword: 'newPassword',
        language: Language.ES,
      });

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      const [sql, sellerId] = prisma.$executeRaw.mock.calls[0] as [
        string[],
        string,
      ];
      expect(sql.join('?')).toMatch(
        /UPDATE "RefreshToken"\s+SET "isRevoked" = true\s+WHERE "userId" = \? AND "isRevoked" = false/,
      );
      expect(sellerId).toBe('seller-123');
    });

    it('refuses a new password under 8 characters (USR-17)', async () => {
      prisma.seller.findUnique.mockResolvedValue(mockSeller as any);

      await expect(
        service.updatePassword({
          sellerId: 'seller-123',
          currentPassword: 'currentPassword',
          newPassword: '1234567',
          language: Language.ES,
        }),
      ).rejects.toThrow(accountMessages[Language.ES].weakPassword);

      expect(prisma.seller.update).not.toHaveBeenCalled();
      expect(prisma.$executeRaw).not.toHaveBeenCalled();
    });

    it('should throw UnAuthorizedError when sellerId is not provided', async () => {
      await expect(
        service.updatePassword({
          sellerId: '',
          currentPassword: 'currentPassword',
          newPassword: 'newPassword',
          language: Language.ES,
        }),
      ).rejects.toThrow(UnAuthorizedError);
      expect(prisma.seller.findUnique).not.toHaveBeenCalled();
    });

    it('should throw BadRequestError when seller is not found', async () => {
      prisma.seller.findUnique.mockResolvedValue(null);

      await expect(
        service.updatePassword({
          sellerId: 'seller-123',
          currentPassword: 'currentPassword',
          newPassword: 'newPassword',
          language: Language.ES,
        }),
      ).rejects.toThrow(BadRequestError);
      expect(prisma.seller.update).not.toHaveBeenCalled();
    });

    it('should throw BadRequestError when current password is incorrect', async () => {
      prisma.seller.findUnique.mockResolvedValue(mockSeller as any);
      (bcrypt.compare as jest.Mock).mockResolvedValue(false);

      await expect(
        service.updatePassword({
          sellerId: 'seller-123',
          currentPassword: 'wrongPassword',
          newPassword: 'newPassword',
          language: Language.ES,
        }),
      ).rejects.toThrow(BadRequestError);
      expect(prisma.seller.update).not.toHaveBeenCalled();
    });

    it('should throw InternalServerError on database error', async () => {
      prisma.seller.findUnique.mockRejectedValue(new Error('Database error'));

      await expect(
        service.updatePassword({
          sellerId: 'seller-123',
          currentPassword: 'currentPassword',
          newPassword: 'newPassword',
          language: Language.ES,
        }),
      ).rejects.toThrow(InternalServerError);
    });
  });

  describe('deleteAccount (USR-17)', () => {
    beforeEach(() => {
      (bcrypt.genSalt as jest.Mock).mockResolvedValue('salt');
      (bcrypt.hash as jest.Mock).mockResolvedValue('locked-password');
      prisma.seller.findUnique.mockResolvedValue({ id: 'seller-123' });
      // The tables the deletion clears or anonymises.
      prisma.businessAddress = { deleteMany: jest.fn() };
      prisma.sellerPreferences = { deleteMany: jest.fn() };
      prisma.personProfile = { updateMany: jest.fn() };
      prisma.businessProfile = { updateMany: jest.fn() };
    });

    const statements = () =>
      (prisma.$executeRaw.mock.calls as Array<[string[], ...unknown[]]>).map(
        ([sql]) => sql.join('?').replace(/\s+/g, ' ').trim(),
      );

    it('revokes the sessions that were open, inside the deletion', async () => {
      const result = await service.deleteAccount({
        sellerId: 'seller-123',
        language: Language.ES,
      });

      expect(result).toBe(true);
      expect(statements()).toContain(
        'UPDATE "RefreshToken" SET "isRevoked" = true WHERE "userId" = ? AND "isRevoked" = false',
      );
      // And the phones trusted for biometric sign-in (WEB-20).
      expect(statements()).toContain(
        'DELETE FROM "TrustedDevice" WHERE "sellerId" = ?',
      );
      expect(prisma.seller.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            email: 'deleted+seller-123@deleted.ekoru',
            isActive: false,
          }),
        }),
      );
    });

    it('revokes nothing when the deletion is refused for open obligations', async () => {
      const sellers = (service as any).sellersService as {
        getPendingObligations: jest.Mock;
      };
      sellers.getPendingObligations.mockResolvedValue({ total: 1 });

      await expect(
        service.deleteAccount({
          sellerId: 'seller-123',
          language: Language.ES,
        }),
      ).rejects.toThrow(BadRequestError);
      expect(prisma.$executeRaw).not.toHaveBeenCalled();
    });
  });

  describe('sendLoginCodeEmail (WEB-20)', () => {
    const seller = {
      id: 'seller-123',
      email: 'ana@example.com',
      contentLanguage: 'EN',
      personProfile: { displayName: null, firstName: 'Ana' },
      businessProfile: null,
    };

    it("emails the code in the signing-in screen's language", async () => {
      prisma.seller.findUnique.mockResolvedValue(seller);

      await expect(
        service.sendLoginCodeEmail({
          sellerId: 'seller-123',
          code: '042917',
          expiresInMinutes: 10,
          language: 'fr',
        }),
      ).resolves.toBe(true);

      expect(mockMailService.sendLoginCodeEmail).toHaveBeenCalledWith({
        email: 'ana@example.com',
        locale: 'fr',
        data: { name: 'Ana', code: '042917', expiresInMinutes: 10 },
      });
    });

    it("falls back to the seller's language", async () => {
      prisma.seller.findUnique.mockResolvedValue(seller);
      await service.sendLoginCodeEmail({
        sellerId: 'seller-123',
        code: '042917',
        expiresInMinutes: 10,
      });
      expect(mockMailService.sendLoginCodeEmail).toHaveBeenCalledWith(
        expect.objectContaining({ locale: 'en' }),
      );
    });

    it('sends nothing for an unknown or deleted account', async () => {
      prisma.seller.findUnique.mockResolvedValueOnce(null);
      prisma.seller.findUnique.mockResolvedValueOnce({
        ...seller,
        email: 'deleted+seller-123@deleted.ekoru',
      });
      const send = () =>
        service.sendLoginCodeEmail({
          sellerId: 'seller-123',
          code: '042917',
          expiresInMinutes: 10,
        });

      await expect(send()).resolves.toBe(false);
      await expect(send()).resolves.toBe(false);
      expect(mockMailService.sendLoginCodeEmail).not.toHaveBeenCalled();
    });

    it('reports a delivery failure to the gateway', async () => {
      prisma.seller.findUnique.mockResolvedValue(seller);
      mockMailService.sendLoginCodeEmail.mockResolvedValueOnce(false);
      await expect(
        service.sendLoginCodeEmail({
          sellerId: 'seller-123',
          code: '042917',
          expiresInMinutes: 10,
        }),
      ).resolves.toBe(false);
    });
  });

  describe('requestPasswordReset', () => {
    const activeSeller = {
      id: 'seller-123',
      email: 'test@example.com',
      isActive: true,
      contentLanguage: 'ES',
      personProfile: { displayName: 'Nacho', firstName: 'Ignacio' },
      businessProfile: null,
    };

    /** The link carries the plaintext token; the row must carry only its hash. */
    const tokenFromLastEmail = () => {
      const { resetUrl } = mockMailService.sendPasswordResetEmail.mock
        .calls[0][0].data as { resetUrl: string };
      return new URL(resetUrl).searchParams.get('token')!;
    };

    it('emails a link and stores only the token hash', async () => {
      prisma.seller.findUnique.mockResolvedValue(activeSeller as any);

      const result = await service.requestPasswordReset({
        email: '  TEST@example.com ',
        language: Language.ES,
      });

      expect(result).toBe(true);
      expect(prisma.seller.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { email: 'test@example.com' } }),
      );
      expect(mockMailService.sendPasswordResetEmail).toHaveBeenCalledTimes(1);

      const token = tokenFromLastEmail();
      const stored = prisma.passwordResetToken.create.mock.calls[0][0].data;
      expect(stored.tokenHash).not.toBe(token);
      expect(stored.tokenHash).toBe(
        createHash('sha256').update(token).digest('hex'),
      );
      expect(stored.sellerId).toBe('seller-123');
      expect(stored.expiresAt.getTime()).toBeGreaterThan(Date.now());
      // Older links for the account stop working the moment a new one is cut.
      expect(prisma.passwordResetToken.deleteMany).toHaveBeenCalledWith({
        where: { sellerId: 'seller-123' },
      });
    });

    it('returns true without sending for an unknown address', async () => {
      prisma.seller.findUnique.mockResolvedValue(null);

      await expect(
        service.requestPasswordReset({
          email: 'nobody@example.com',
          language: Language.ES,
        }),
      ).resolves.toBe(true);
      expect(mockMailService.sendPasswordResetEmail).not.toHaveBeenCalled();
      expect(prisma.passwordResetToken.create).not.toHaveBeenCalled();
    });

    it('returns true without sending for a deactivated account', async () => {
      prisma.seller.findUnique.mockResolvedValue({
        ...activeSeller,
        isActive: false,
      } as any);

      await expect(
        service.requestPasswordReset({
          email: 'test@example.com',
          language: Language.ES,
        }),
      ).resolves.toBe(true);
      expect(mockMailService.sendPasswordResetEmail).not.toHaveBeenCalled();
    });

    it('skips the email when one was already sent inside the cooldown', async () => {
      prisma.seller.findUnique.mockResolvedValue(activeSeller as any);
      prisma.passwordResetToken.findFirst.mockResolvedValue({ id: 'tok-1' });

      await expect(
        service.requestPasswordReset({
          email: 'test@example.com',
          language: Language.ES,
        }),
      ).resolves.toBe(true);
      expect(mockMailService.sendPasswordResetEmail).not.toHaveBeenCalled();
    });

    it('still resolves true when SMTP rejects the message', async () => {
      prisma.seller.findUnique.mockResolvedValue(activeSeller as any);
      mockMailService.sendPasswordResetEmail.mockResolvedValue(false);

      await expect(
        service.requestPasswordReset({
          email: 'test@example.com',
          language: Language.ES,
        }),
      ).resolves.toBe(true);
    });

    it('throws InternalServerError on database error', async () => {
      prisma.seller.findUnique.mockRejectedValue(new Error('Database error'));

      await expect(
        service.requestPasswordReset({
          email: 'test@example.com',
          language: Language.ES,
        }),
      ).rejects.toThrow(InternalServerError);
    });
  });

  describe('resetPassword', () => {
    const validToken = 'a'.repeat(64);
    const tokenRow = {
      id: 'reset-1',
      sellerId: 'seller-123',
      tokenHash: createHash('sha256').update(validToken).digest('hex'),
      expiresAt: new Date(Date.now() + 10 * 60 * 1000),
      usedAt: null,
    };

    beforeEach(() => {
      (bcrypt.genSalt as jest.Mock).mockResolvedValue('salt');
      (bcrypt.hash as jest.Mock).mockResolvedValue('new-hashed-password');
    });

    it('sets the new password, consumes the token and revokes sessions', async () => {
      prisma.passwordResetToken.findUnique.mockResolvedValue(tokenRow as any);

      const result = await service.resetPassword({
        token: validToken,
        newPassword: 'a-strong-password',
        language: Language.ES,
      });

      expect(result).toBe(true);
      expect(prisma.passwordResetToken.findUnique).toHaveBeenCalledWith({
        where: { tokenHash: tokenRow.tokenHash },
      });
      expect(prisma.passwordResetToken.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'reset-1', usedAt: null } }),
      );
      expect(prisma.seller.update).toHaveBeenCalledWith({
        where: { id: 'seller-123' },
        data: { password: 'new-hashed-password' },
      });
      expect(prisma.$executeRaw).toHaveBeenCalled();
    });

    it('rejects a password below the minimum length', async () => {
      await expect(
        service.resetPassword({
          token: validToken,
          newPassword: 'short',
          language: Language.ES,
        }),
      ).rejects.toThrow(BadRequestError);
      expect(prisma.passwordResetToken.findUnique).not.toHaveBeenCalled();
    });

    it('rejects an unknown token', async () => {
      prisma.passwordResetToken.findUnique.mockResolvedValue(null);

      await expect(
        service.resetPassword({
          token: validToken,
          newPassword: 'a-strong-password',
          language: Language.ES,
        }),
      ).rejects.toThrow(BadRequestError);
      expect(prisma.seller.update).not.toHaveBeenCalled();
    });

    it('rejects a token that was already used', async () => {
      prisma.passwordResetToken.findUnique.mockResolvedValue({
        ...tokenRow,
        usedAt: new Date(),
      } as any);

      await expect(
        service.resetPassword({
          token: validToken,
          newPassword: 'a-strong-password',
          language: Language.ES,
        }),
      ).rejects.toThrow(BadRequestError);
      expect(prisma.seller.update).not.toHaveBeenCalled();
    });

    it('rejects an expired token', async () => {
      prisma.passwordResetToken.findUnique.mockResolvedValue({
        ...tokenRow,
        expiresAt: new Date(Date.now() - 1000),
      } as any);

      await expect(
        service.resetPassword({
          token: validToken,
          newPassword: 'a-strong-password',
          language: Language.ES,
        }),
      ).rejects.toThrow(BadRequestError);
      expect(prisma.seller.update).not.toHaveBeenCalled();
    });

    it('rejects when a parallel request consumed the token first', async () => {
      prisma.passwordResetToken.findUnique.mockResolvedValue(tokenRow as any);
      prisma.passwordResetToken.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        service.resetPassword({
          token: validToken,
          newPassword: 'a-strong-password',
          language: Language.ES,
        }),
      ).rejects.toThrow(BadRequestError);
      expect(prisma.seller.update).not.toHaveBeenCalled();
    });
  });

  // ─── Seller Labels ──────────────────────────────────────────────────────────

  const adminId = 'admin-1';
  const mockLabel = {
    id: 1,
    labelName: 'Eco Hero',
    transactionKind: TransactionKind.RECYCLE,
    transactionsRequired: 10,
    description: null,
    badgeIcon: null,
    translations: [],
  };

  describe('createSellerLabel', () => {
    const input = {
      labelName: 'Eco Hero',
      transactionKind: TransactionKind.RECYCLE,
      transactionsRequired: 10,
    };

    it('creates a label when name is free', async () => {
      prisma.sellerLabel.findUnique.mockResolvedValue(null);
      prisma.sellerLabel.create.mockResolvedValue(mockLabel);

      const result = await service.createSellerLabel({
        adminId,
        input,
        language: Language.ES,
      });

      expect(result).toEqual(mockLabel);
      expect(prisma.sellerLabel.create).toHaveBeenCalled();
    });

    it('throws UnAuthorizedError when adminId is empty', async () => {
      await expect(
        service.createSellerLabel({
          adminId: '',
          input,
          language: Language.ES,
        }),
      ).rejects.toThrow(UnAuthorizedError);
      expect(prisma.sellerLabel.create).not.toHaveBeenCalled();
    });

    it('throws BadRequestError when label name already exists', async () => {
      prisma.sellerLabel.findUnique.mockResolvedValue({ id: 9 });

      await expect(
        service.createSellerLabel({ adminId, input, language: Language.ES }),
      ).rejects.toThrow(BadRequestError);
      expect(prisma.sellerLabel.create).not.toHaveBeenCalled();
    });
  });

  describe('updateSellerLabel', () => {
    it('throws NotFoundError when label does not exist', async () => {
      prisma.sellerLabel.findUnique.mockResolvedValue(null);

      await expect(
        service.updateSellerLabel({
          adminId,
          id: 99,
          input: { badgeIcon: 'x' },
          language: Language.ES,
        }),
      ).rejects.toThrow(NotFoundError);
      expect(prisma.sellerLabel.update).not.toHaveBeenCalled();
    });

    it('updates an existing label', async () => {
      prisma.sellerLabel.findUnique.mockResolvedValue(mockLabel);
      prisma.sellerLabel.update.mockResolvedValue({
        ...mockLabel,
        transactionsRequired: 20,
      });

      const result = await service.updateSellerLabel({
        adminId,
        id: 1,
        input: { transactionsRequired: 20 },
        language: Language.ES,
      });

      expect(result.transactionsRequired).toBe(20);
    });
  });

  describe('deleteSellerLabel', () => {
    it('deletes a label that no seller has earned', async () => {
      prisma.sellerLabel.findUnique.mockResolvedValue(mockLabel);
      prisma.sellerAchievedLabel.count.mockResolvedValue(0);
      prisma.sellerLabel.delete.mockResolvedValue(mockLabel);

      const result = await service.deleteSellerLabel({
        adminId,
        id: 1,
        language: Language.ES,
      });

      expect(result).toEqual(mockLabel);
      expect(prisma.sellerLabel.delete).toHaveBeenCalledWith({
        where: { id: 1 },
      });
    });

    it('throws ConflictError when the label has been earned by sellers', async () => {
      prisma.sellerLabel.findUnique.mockResolvedValue(mockLabel);
      prisma.sellerAchievedLabel.count.mockResolvedValue(3);

      await expect(
        service.deleteSellerLabel({ adminId, id: 1, language: Language.ES }),
      ).rejects.toThrow(ConflictError);
      expect(prisma.sellerLabel.delete).not.toHaveBeenCalled();
    });

    it('throws NotFoundError when the label does not exist', async () => {
      prisma.sellerLabel.findUnique.mockResolvedValue(null);

      await expect(
        service.deleteSellerLabel({ adminId, id: 99, language: Language.ES }),
      ).rejects.toThrow(NotFoundError);
    });
  });

  describe('upsertSellerLabelTranslation', () => {
    const input = {
      sellerLabelId: 1,
      language: Language.EN,
      labelName: 'Eco Hero',
      description: 'Recycle champion',
    };

    it('upserts the translation by composite key', async () => {
      prisma.sellerLabel.findUnique.mockResolvedValue({ id: 1 });
      prisma.sellerLabelTranslation.upsert.mockResolvedValue({
        id: 5,
        ...input,
      });

      const result = await service.upsertSellerLabelTranslation({
        adminId,
        input,
        language: Language.ES,
      });

      expect(result).toEqual({ id: 5, ...input });
      expect(prisma.sellerLabelTranslation.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            sellerLabelId_language: {
              sellerLabelId: 1,
              language: Language.EN,
            },
          },
        }),
      );
    });

    it('throws NotFoundError when the label does not exist', async () => {
      prisma.sellerLabel.findUnique.mockResolvedValue(null);

      await expect(
        service.upsertSellerLabelTranslation({
          adminId,
          input,
          language: Language.ES,
        }),
      ).rejects.toThrow(NotFoundError);
      expect(prisma.sellerLabelTranslation.upsert).not.toHaveBeenCalled();
    });
  });

  describe('deleteSellerLabelTranslation', () => {
    it('deletes an existing translation', async () => {
      const translation = { id: 5, sellerLabelId: 1, language: Language.EN };
      prisma.sellerLabelTranslation.findUnique.mockResolvedValue(translation);
      prisma.sellerLabelTranslation.delete.mockResolvedValue(translation);

      const result = await service.deleteSellerLabelTranslation({
        adminId,
        sellerLabelId: 1,
        translationLanguage: Language.EN,
        language: Language.ES,
      });

      expect(result).toEqual(translation);
    });

    it('throws NotFoundError when the translation does not exist', async () => {
      prisma.sellerLabelTranslation.findUnique.mockResolvedValue(null);

      await expect(
        service.deleteSellerLabelTranslation({
          adminId,
          sellerLabelId: 1,
          translationLanguage: Language.EN,
          language: Language.ES,
        }),
      ).rejects.toThrow(NotFoundError);
      expect(prisma.sellerLabelTranslation.delete).not.toHaveBeenCalled();
    });
  });

  // ─── Seller Levels ──────────────────────────────────────────────────────────

  const mockLevel = {
    id: 1,
    levelName: 'Bronze',
    minPoints: 0,
    maxPoints: 99,
    benefits: null,
    badgeIcon: null,
    translations: [],
  };

  describe('createSellerLevel', () => {
    const input = { levelName: 'Bronze', minPoints: 0 };

    it('creates a level when name and points are free', async () => {
      prisma.sellerLevel.findUnique.mockResolvedValue(null);
      prisma.sellerLevel.create.mockResolvedValue(mockLevel);

      const result = await service.createSellerLevel({
        adminId,
        input,
        language: Language.ES,
      });

      expect(result).toEqual(mockLevel);
    });

    it('throws BadRequestError when the level name already exists', async () => {
      prisma.sellerLevel.findUnique.mockResolvedValueOnce({ id: 7 });

      await expect(
        service.createSellerLevel({ adminId, input, language: Language.ES }),
      ).rejects.toThrow(BadRequestError);
      expect(prisma.sellerLevel.create).not.toHaveBeenCalled();
    });

    it('throws BadRequestError when minPoints already exists', async () => {
      prisma.sellerLevel.findUnique
        .mockResolvedValueOnce(null) // name free
        .mockResolvedValueOnce({ id: 7 }); // points taken

      await expect(
        service.createSellerLevel({ adminId, input, language: Language.ES }),
      ).rejects.toThrow(BadRequestError);
      expect(prisma.sellerLevel.create).not.toHaveBeenCalled();
    });

    it('throws UnAuthorizedError when adminId is empty', async () => {
      await expect(
        service.createSellerLevel({
          adminId: '',
          input,
          language: Language.ES,
        }),
      ).rejects.toThrow(UnAuthorizedError);
    });
  });

  describe('deleteSellerLevel', () => {
    it('deletes a level not assigned to any seller', async () => {
      prisma.sellerLevel.findUnique.mockResolvedValue(mockLevel);
      prisma.seller.count.mockResolvedValue(0);
      prisma.sellerLevel.delete.mockResolvedValue(mockLevel);

      const result = await service.deleteSellerLevel({
        adminId,
        id: 1,
        language: Language.ES,
      });

      expect(result).toEqual(mockLevel);
      expect(prisma.sellerLevel.delete).toHaveBeenCalledWith({
        where: { id: 1 },
      });
    });

    it('throws ConflictError when the level is assigned to sellers', async () => {
      prisma.sellerLevel.findUnique.mockResolvedValue(mockLevel);
      prisma.seller.count.mockResolvedValue(5);

      await expect(
        service.deleteSellerLevel({ adminId, id: 1, language: Language.ES }),
      ).rejects.toThrow(ConflictError);
      expect(prisma.sellerLevel.delete).not.toHaveBeenCalled();
    });
  });

  describe('upsertSellerLevelTranslation', () => {
    const input = {
      sellerLevelId: 1,
      language: Language.EN,
      levelName: 'Bronze',
    };

    it('upserts the translation by composite key', async () => {
      prisma.sellerLevel.findUnique.mockResolvedValue({ id: 1 });
      prisma.sellerLevelTranslation.upsert.mockResolvedValue({
        id: 8,
        ...input,
      });

      const result = await service.upsertSellerLevelTranslation({
        adminId,
        input,
        language: Language.ES,
      });

      expect(result).toEqual({ id: 8, ...input });
      expect(prisma.sellerLevelTranslation.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            sellerLevelId_language: {
              sellerLevelId: 1,
              language: Language.EN,
            },
          },
        }),
      );
    });

    it('throws NotFoundError when the level does not exist', async () => {
      prisma.sellerLevel.findUnique.mockResolvedValue(null);

      await expect(
        service.upsertSellerLevelTranslation({
          adminId,
          input,
          language: Language.ES,
        }),
      ).rejects.toThrow(NotFoundError);
    });
  });
  describe('notification template cache', () => {
    // Copy is cached in-process for a minute, so an admin edit that doesn't
    // drop the cache looks like it silently did nothing.
    it('invalidates after deleting a template', async () => {
      prisma.notificationTemplate.delete.mockResolvedValue({ id: 1 });

      await service.deleteNotificationTemplate({
        adminId: 'admin-1',
        id: 1,
        language: Language.ES,
      });

      expect(mockNotificationRenderer.invalidate).toHaveBeenCalledTimes(1);
    });

    it('invalidates after deleting a translation', async () => {
      prisma.notificationTemplateTranslation.delete.mockResolvedValue({
        id: 1,
      });

      await service.deleteNotificationTemplateTranslation({
        adminId: 'admin-1',
        notificationTemplateId: 1,
        translationLanguage: Language.EN,
        language: Language.ES,
      });

      expect(mockNotificationRenderer.invalidate).toHaveBeenCalledTimes(1);
    });

    it('invalidates after a bulk template upsert', async () => {
      prisma.notificationTemplate.findUnique.mockResolvedValue(null);
      prisma.notificationTemplate.create.mockResolvedValue({ id: 9 });

      await service.bulkUpsertNotificationTemplates({
        adminId: 'admin-1',
        rows: [
          {
            type: NotificationType.ORDER_RECEIVED,
            title: 'T',
            message: 'M',
          },
        ] as never,
        language: Language.ES,
      });

      expect(mockNotificationRenderer.invalidate).toHaveBeenCalledTimes(1);
    });

    it('invalidates even when some rows in the batch failed', async () => {
      // A partial failure still changed rows, so a stale cache would show a
      // mix of old and new copy.
      prisma.notificationTemplate.findUnique.mockResolvedValue(null);
      prisma.notificationTemplate.create.mockRejectedValue(
        new Error('constraint'),
      );

      await service.bulkUpsertNotificationTemplates({
        adminId: 'admin-1',
        rows: [
          {
            type: NotificationType.ORDER_RECEIVED,
            title: 'T',
            message: 'M',
          },
        ] as never,
        language: Language.ES,
      });

      expect(mockNotificationRenderer.invalidate).toHaveBeenCalledTimes(1);
    });

    it('does not invalidate when the caller is not an admin', async () => {
      await expect(
        service.deleteNotificationTemplate({
          adminId: '',
          id: 1,
          language: Language.ES,
        }),
      ).rejects.toThrow();

      expect(mockNotificationRenderer.invalidate).not.toHaveBeenCalled();
    });
  });
});
