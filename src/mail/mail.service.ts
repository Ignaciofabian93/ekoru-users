import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import {
  adminAccessTemplates,
  businessApplicationReceivedTemplates,
  businessApplicationReviewMail,
  businessApprovedTemplates,
  businessRejectedTemplates,
  dealOfferTemplates,
  eventCancelledTemplates,
  eventRegistrationTemplates,
  loginAlertTemplates,
  loginCodeTemplates,
  noticeTemplates,
  passwordResetTemplates,
  pickTemplate,
  transactionTemplates,
  welcomeTemplates,
  type AdminAccessData,
  type BusinessApplicationData,
  type BusinessRejectedData,
  type BusinessReviewData,
  type DealOfferData,
  type EventCancelledData,
  type EventRegistrationData,
  type LoginAlertData,
  type LoginCodeData,
  type NoticeData,
  type PasswordResetData,
  type RenderedMail,
  type TransactionData,
} from './templates';

const FROM = 'Ekoru <contacto@ekoru.cl>';

/**
 * Renders and delivers transactional email.
 *
 * This layer has no opinion about *whether* an email should go out — that gate
 * lives in `NotificationsService`, which owns the `SellerPreferences` lookup.
 * Callers that reach MailService directly (the welcome email) are sending mail
 * that is not subject to a preference.
 *
 * Delivery failures are logged, never thrown: no registration, login or deal
 * should fail because SMTP was briefly unavailable.
 */
@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);
  private transporter: nodemailer.Transporter;

  constructor(private configService: ConfigService) {
    this.transporter = nodemailer.createTransport({
      host: this.configService.get<string>('mail.host') || 'smtp.zoho.com',
      port: this.configService.get<number>('mail.port') || 587,
      secure: false,
      auth: {
        user: this.configService.get<string>('mail.user') || '',
        pass: this.configService.get<string>('mail.password') || '',
      },
    });
  }

  async sendWelcomeEmail({
    email,
    name,
    businessName,
    locale = 'es',
  }: {
    email: string;
    name: string;
    businessName: string;
    locale?: string;
  }) {
    const displayName = name || businessName || 'usuario';
    const template = pickTemplate(welcomeTemplates, locale);
    await this.send('welcome', email, template({ name: displayName }));
  }

  /**
   * Security notice sent after a successful sign-in. Gated on
   * `SellerPreferences.enableLoginAlerts` by the caller.
   */
  async sendLoginAlertEmail({
    email,
    locale,
    data,
  }: {
    email: string;
    locale?: string;
    data: LoginAlertData;
  }) {
    const template = pickTemplate(loginAlertTemplates, locale);
    await this.send('login alert', email, template(data));
  }

  /**
   * One-time link for the "forgot password" flow. Never gated on a preference:
   * an account owner who cannot sign in must always be able to recover, and
   * opting out of marketing or activity mail is not consent to be locked out.
   *
   * Returns whether SMTP accepted the message so the caller can log a failed
   * recovery attempt — the mutation itself still answers the same way either
   * way, so the response never reveals whether the address exists.
   */
  async sendPasswordResetEmail({
    email,
    locale,
    data,
  }: {
    email: string;
    locale?: string;
    data: PasswordResetData;
  }): Promise<boolean> {
    const template = pickTemplate(passwordResetTemplates, locale);
    return this.send('password reset', email, template(data));
  }

  /**
   * The code of a two-step sign-in (WEB-20). Never gated on a preference: the
   * owner turned two-step verification on and can't sign in without it.
   * Returns whether SMTP accepted it, so the gateway can tell the person.
   */
  async sendLoginCodeEmail({
    email,
    locale,
    data,
  }: {
    email: string;
    locale?: string;
    data: LoginCodeData;
  }): Promise<boolean> {
    const template = pickTemplate(loginCodeTemplates, locale);
    return this.send('login code', email, template(data));
  }

  /**
   * A one-time link into the admin panel to choose a password (USR-15): the
   * invite a business owner or team member gets, or a panel password reset.
   * Never gated on a preference. Returns whether SMTP accepted it.
   */
  async sendAdminAccessEmail({
    email,
    locale,
    data,
  }: {
    email: string;
    locale?: string;
    data: AdminAccessData;
  }): Promise<boolean> {
    const template = pickTemplate(adminAccessTemplates, locale);
    return this.send(`admin ${data.kind}`, email, template(data));
  }

  /** The admin panel's base URL, without a trailing slash. */
  adminPanelUrl(): string {
    const panel =
      this.configService.get<string>('adminPanelUrl') ||
      'https://admin.ekoru.cl';
    return panel.replace(/\/$/, '');
  }

  /**
   * Order / P2P deal lifecycle update. Transactional: sent whatever the
   * seller's email opt-in says (USR-1).
   */
  async sendTransactionEmail({
    email,
    locale,
    data,
  }: {
    email: string;
    locale?: string;
    data: TransactionData;
  }) {
    const template = pickTemplate(transactionTemplates, locale);
    await this.send('transaction', email, template(data));
  }

  /**
   * Tells a product owner that another seller proposed a sale or exchange.
   * Transactional: sent whatever the seller's email opt-in says (USR-1).
   */
  async sendDealOfferEmail({
    email,
    locale,
    data,
  }: {
    email: string;
    locale?: string;
    data: DealOfferData;
  }) {
    const template = pickTemplate(dealOfferTemplates, locale);
    await this.send('deal offer', email, template(data));
  }

  /**
   * A notification's own title and message as an email (service bookings and
   * quotations). Transactional: sent whatever the email opt-in says (USR-1).
   */
  async sendNoticeEmail({
    email,
    locale,
    data,
  }: {
    email: string;
    locale?: string;
    data: NoticeData;
  }) {
    const template = pickTemplate(noticeTemplates, locale);
    await this.send('notice', email, template(data));
  }

  // ─── Business onboarding review ─────────────────────────────────────────
  // None of these are gated on a preference: a business that cannot sign in
  // until it is reviewed has no other way to hear from us.

  /** Confirms to a new business that its application is waiting for review. */
  async sendBusinessApplicationReceivedEmail({
    email,
    locale,
    data,
  }: {
    email: string;
    locale?: string;
    data: BusinessReviewData;
  }) {
    const template = pickTemplate(businessApplicationReceivedTemplates, locale);
    await this.send('business application received', email, template(data));
  }

  /**
   * Hands a new application to EKORU's review inbox. Reply-To is the business,
   * so answering the email writes to the applicant directly.
   */
  async sendBusinessApplicationReviewEmail({
    data,
  }: {
    data: Omit<BusinessApplicationData, 'reviewUrl'>;
  }) {
    const inbox =
      this.configService.get<string>('mail.reviewInbox') || 'contacto@ekoru.cl';
    const reviewUrl = `${this.adminPanelUrl()}/es/users/${data.sellerId}`;
    await this.send(
      'business application review',
      inbox,
      businessApplicationReviewMail({ ...data, reviewUrl }),
      data.email,
    );
  }

  async sendBusinessApprovedEmail({
    email,
    locale,
    data,
  }: {
    email: string;
    locale?: string;
    data: BusinessReviewData;
  }) {
    const template = pickTemplate(businessApprovedTemplates, locale);
    await this.send('business approved', email, template(data));
  }

  async sendBusinessRejectedEmail({
    email,
    locale,
    data,
  }: {
    email: string;
    locale?: string;
    data: BusinessRejectedData;
  }) {
    const template = pickTemplate(businessRejectedTemplates, locale);
    await this.send('business rejected', email, template(data));
  }

  /**
   * Confirms a community-event reservation to the address the attendee typed.
   * Not preference-gated: guests have no account, and the person asked for
   * this place moments ago.
   */
  async sendEventRegistrationEmail({
    email,
    locale,
    data,
  }: {
    email: string;
    locale?: string;
    data: EventRegistrationData;
  }): Promise<boolean> {
    const template = pickTemplate(eventRegistrationTemplates, locale);
    return this.send('event registration', email, template(data));
  }

  /** Tells a registrant (guest or member) that the event was cancelled. */
  async sendEventCancelledEmail({
    email,
    locale,
    data,
  }: {
    email: string;
    locale?: string;
    data: EventCancelledData;
  }): Promise<boolean> {
    const template = pickTemplate(eventCancelledTemplates, locale);
    return this.send('event cancelled', email, template(data));
  }

  /** Returns true when SMTP accepted the message. Never throws — see the class doc. */
  private async send(
    kind: string,
    to: string,
    mail: RenderedMail,
    replyTo?: string,
  ): Promise<boolean> {
    try {
      await this.transporter.sendMail({
        from: FROM,
        to,
        ...(replyTo && { replyTo }),
        subject: mail.subject,
        text: mail.text,
        html: mail.html,
      });
      return true;
    } catch (error) {
      this.logger.error(`Error sending ${kind} email:`, error);
      return false;
    }
  }
}
