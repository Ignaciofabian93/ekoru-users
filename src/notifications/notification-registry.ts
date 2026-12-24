import { NotificationPriority, NotificationType } from '@prisma/client';
import type { MailLocale } from '../mail/templates';

/**
 * Which HTML email renders a notification, if any. Maps onto the templates in
 * `src/mail/templates/`. Types without an entry are in-app (and push) only.
 * `notice` is generic: it emails the notification's own title and message.
 */
export type EmailKind = 'transaction' | 'dealOffer' | 'loginAlert' | 'notice';

/**
 * What decides whether the email for this notification is sent.
 *
 * - `transactional`: always sent. Orders, payments, P2P deals, bookings and
 *   quotations are things the person is part of and has to act on, so the
 *   email opt-in (which defaults to off) must not swallow them (USR-1,
 *   decision D2).
 * - `enableEmailNotifications`: optional mail (digests, news). The opt-in
 *   governs only these.
 * - `enableLoginAlerts`: security notices keep their own switch, so muting
 *   activity mail never mutes "someone signed in as you".
 */
export type EmailGate =
  | 'transactional'
  | 'enableEmailNotifications'
  | 'enableLoginAlerts';

export interface NotificationSpec {
  priority: NotificationPriority;
  /** Absent = no email for this type. */
  email?: EmailKind;
  emailGate: EmailGate;
  /** Whether this type is worth waking a phone for. */
  push: boolean;
  /**
   * Copy used when no `NotificationTemplate` row exists for the type. Admins
   * can override the text in the panel; this keeps the feed working before
   * they do, and stops a deleted template from producing a blank notification.
   * `{{placeholders}}` are filled from the emit payload.
   */
  fallback: Record<MailLocale, { title: string; message: string }>;
}

/** Generic copy for types nobody has written a template or fallback for yet. */
const GENERIC: NotificationSpec['fallback'] = {
  es: { title: 'Novedades en Ekoru', message: 'Tienes una actualización.' },
  en: { title: 'Ekoru update', message: 'You have an update.' },
  fr: { title: 'Nouveautés Ekoru', message: 'Vous avez une mise à jour.' },
};

const DEFAULTS = {
  priority: NotificationPriority.MEDIUM,
  emailGate: 'enableEmailNotifications' as EmailGate,
  push: true,
  fallback: GENERIC,
};

/** Activity the person takes part in: its email ignores the opt-in. */
const TRANSACTIONAL = {
  ...DEFAULTS,
  emailGate: 'transactional' as EmailGate,
};

/**
 * The contract between domain events and delivery.
 *
 * Adding a notification means adding a row here — nothing else needs to know
 * about channels, priorities or gating. Types absent from this map still work:
 * they fall back to in-app + push with generic copy, so a new
 * `NotificationType` can never crash `emit()`.
 */
export const NOTIFICATION_REGISTRY: Partial<
  Record<NotificationType, NotificationSpec>
> = {
  // ─── P2P deals ────────────────────────────────────────────────────────────
  [NotificationType.SALE_PROPOSAL]: {
    ...TRANSACTIONAL,
    priority: NotificationPriority.HIGH,
    email: 'dealOffer',
    fallback: {
      // `{{message}}` is the proposer's own note; it collapses to nothing when
      // they didn't write one (see `interpolate`).
      es: {
        title: 'Nueva propuesta de compra',
        message:
          '{{actorName}} quiere comprar {{requestedProductTitle}}. {{message}}',
      },
      en: {
        title: 'New purchase proposal',
        message:
          '{{actorName}} wants to buy {{requestedProductTitle}}. {{message}}',
      },
      fr: {
        title: "Nouvelle proposition d'achat",
        message:
          '{{actorName}} souhaite acheter {{requestedProductTitle}}. {{message}}',
      },
    },
  },

  [NotificationType.EXCHANGE_PROPOSAL]: {
    ...TRANSACTIONAL,
    priority: NotificationPriority.HIGH,
    email: 'dealOffer',
    fallback: {
      es: {
        title: 'Nueva propuesta de intercambio',
        message:
          '{{actorName}} te propone un intercambio por {{requestedProductTitle}}. {{message}}',
      },
      en: {
        title: 'New exchange proposal',
        message:
          '{{actorName}} is proposing a trade for {{requestedProductTitle}}. {{message}}',
      },
      fr: {
        title: "Nouvelle proposition d'échange",
        message:
          '{{actorName}} vous propose un échange contre {{requestedProductTitle}}. {{message}}',
      },
    },
  },

  [NotificationType.EXCHANGE_ACCEPTED]: {
    ...TRANSACTIONAL,
    priority: NotificationPriority.HIGH,
    email: 'transaction',
    fallback: {
      es: {
        title: 'Trato aceptado',
        // The note is "the other side already confirmed", when there is one.
        message:
          'Tu trato {{reference}} está en curso. Coordina la entrega. {{note}}',
      },
      en: {
        title: 'Deal accepted',
        message:
          'Your deal {{reference}} is underway. Arrange the handover. {{note}}',
      },
      fr: {
        title: 'Accord accepté',
        message:
          'Votre accord {{reference}} est en cours. Organisez la remise. {{note}}',
      },
    },
  },

  [NotificationType.EXCHANGE_COMPLETED]: {
    ...TRANSACTIONAL,
    email: 'transaction',
    fallback: {
      es: {
        title: 'Trato completado',
        message: 'El trato {{reference}} se completó. ¡Ganaste eco-puntos!',
      },
      en: {
        title: 'Deal completed',
        message: 'Deal {{reference}} is complete. You earned eco-points!',
      },
      fr: {
        title: 'Accord terminé',
        message:
          "L'accord {{reference}} est terminé. Vous avez gagné des éco-points !",
      },
    },
  },

  [NotificationType.EXCHANGE_DECLINED]: {
    ...TRANSACTIONAL,
    email: 'transaction',
    fallback: {
      es: {
        title: 'Trato cancelado',
        message: 'El trato {{reference}} fue cancelado. {{note}}',
      },
      en: {
        title: 'Deal cancelled',
        message: 'Deal {{reference}} was cancelled. {{note}}',
      },
      fr: {
        title: 'Accord annulé',
        message: "L'accord {{reference}} a été annulé. {{note}}",
      },
    },
  },

  // One side reported a problem (MOB-24): nothing is cancelled yet.
  [NotificationType.EXCHANGE_DISPUTED]: {
    ...TRANSACTIONAL,
    priority: NotificationPriority.HIGH,
    email: 'transaction',
    fallback: {
      es: {
        title: 'Trato en revisión',
        message:
          'La otra persona informó un problema con el trato {{reference}}. Queda en pausa mientras EKORU lo revisa. {{note}}',
      },
      en: {
        title: 'Deal under review',
        message:
          'The other person reported a problem with deal {{reference}}. It is on hold while EKORU reviews it. {{note}}',
      },
      fr: {
        title: 'Accord en cours de vérification',
        message:
          "L'autre personne a signalé un problème avec l'accord {{reference}}. Il est en pause pendant qu'EKORU l'examine. {{note}}",
      },
    },
  },

  // ─── Orders ───────────────────────────────────────────────────────────────
  [NotificationType.ORDER_RECEIVED]: {
    ...TRANSACTIONAL,
    priority: NotificationPriority.HIGH,
    email: 'transaction',
    fallback: {
      es: {
        title: 'Nueva orden {{reference}}',
        message: 'Se ha iniciado una transacción por {{summary}}.',
      },
      en: {
        title: 'New order {{reference}}',
        message: 'A transaction has started for {{summary}}.',
      },
      fr: {
        title: 'Nouvelle commande {{reference}}',
        message: 'Une transaction a démarré pour {{summary}}.',
      },
    },
  },

  [NotificationType.ORDER_CONFIRMED]: {
    ...TRANSACTIONAL,
    email: 'transaction',
    fallback: {
      es: {
        title: 'Orden {{reference}} confirmada',
        message: 'El pago fue recibido y la orden está en proceso.',
      },
      en: {
        title: 'Order {{reference}} confirmed',
        message: 'Payment received — the order is now in process.',
      },
      fr: {
        title: 'Commande {{reference}} confirmée',
        message: 'Paiement reçu — la commande est en cours.',
      },
    },
  },

  [NotificationType.ORDER_SHIPPED]: {
    ...TRANSACTIONAL,
    email: 'transaction',
    fallback: {
      es: {
        title: 'Orden {{reference}} en camino',
        message: '{{note}}',
      },
      en: { title: 'Order {{reference}} on its way', message: '{{note}}' },
      fr: { title: 'Commande {{reference}} en route', message: '{{note}}' },
    },
  },

  [NotificationType.ORDER_DELIVERED]: {
    ...TRANSACTIONAL,
    email: 'transaction',
    fallback: {
      es: {
        title: 'Orden {{reference}} entregada',
        message: '¡Tu pedido fue entregado! Cuéntanos cómo te fue.',
      },
      en: {
        title: 'Order {{reference}} delivered',
        message: 'Your order was delivered! Tell us how it went.',
      },
      fr: {
        title: 'Commande {{reference}} livrée',
        message:
          'Votre commande a été livrée ! Dites-nous comment ça s’est passé.',
      },
    },
  },

  [NotificationType.ORDER_CANCELLED]: {
    ...TRANSACTIONAL,
    email: 'transaction',
    fallback: {
      es: {
        title: 'Orden {{reference}} cancelada',
        message: 'Esta orden fue cancelada.',
      },
      en: {
        title: 'Order {{reference}} cancelled',
        message: 'This order was cancelled.',
      },
      fr: {
        title: 'Commande {{reference}} annulée',
        message: 'Cette commande a été annulée.',
      },
    },
  },

  [NotificationType.PAYMENT_REFUNDED]: {
    ...TRANSACTIONAL,
    email: 'transaction',
    fallback: {
      es: {
        title: 'Reembolso de {{reference}}',
        message: 'Procesamos el reembolso de esta transacción.',
      },
      en: {
        title: 'Refund for {{reference}}',
        message: 'We processed the refund for this transaction.',
      },
      fr: {
        title: 'Remboursement de {{reference}}',
        message: 'Nous avons traité le remboursement de cette transaction.',
      },
    },
  },

  /**
   * A payment that settles something other than an order: today a service
   * quote (WEB-4). Transactional like every other money movement, so it is
   * emailed even to sellers who muted optional mail.
   */
  [NotificationType.PAYMENT_RECEIVED]: {
    ...TRANSACTIONAL,
    email: 'transaction',
    fallback: {
      es: {
        title: 'Pago de {{reference}} recibido',
        message: 'El pago de {{reference}} fue confirmado.',
      },
      en: {
        title: 'Payment for {{reference}} received',
        message: 'The payment for {{reference}} was confirmed.',
      },
      fr: {
        title: 'Paiement de {{reference}} reçu',
        message: 'Le paiement de {{reference}} a été confirmé.',
      },
    },
  },

  // ─── Services: quotations ─────────────────────────────────────────────────
  [NotificationType.QUOTATION_REQUEST]: {
    ...TRANSACTIONAL,
    email: 'notice',
    priority: NotificationPriority.HIGH,
    fallback: {
      es: {
        title: 'Nueva solicitud de cotización',
        message: '{{actorName}} solicitó una cotización para {{serviceName}}.',
      },
      en: {
        title: 'New quote request',
        message: '{{actorName}} requested a quote for {{serviceName}}.',
      },
      fr: {
        title: 'Nouvelle demande de devis',
        message: '{{actorName}} a demandé un devis pour {{serviceName}}.',
      },
    },
  },

  [NotificationType.QUOTATION_RECEIVED]: {
    ...TRANSACTIONAL,
    email: 'notice',
    priority: NotificationPriority.HIGH,
    fallback: {
      es: {
        title: 'Recibiste una cotización',
        message: '{{actorName}} respondió tu solicitud para {{serviceName}}.',
      },
      en: {
        title: 'You received a quote',
        message: '{{actorName}} replied to your request for {{serviceName}}.',
      },
      fr: {
        title: 'Vous avez reçu un devis',
        message:
          '{{actorName}} a répondu à votre demande pour {{serviceName}}.',
      },
    },
  },

  [NotificationType.QUOTATION_ACCEPTED]: {
    ...TRANSACTIONAL,
    email: 'notice',
    priority: NotificationPriority.HIGH,
    fallback: {
      es: {
        title: 'Cotización aceptada',
        message: '{{actorName}} aceptó tu cotización para {{serviceName}}.',
      },
      en: {
        title: 'Quote accepted',
        message: '{{actorName}} accepted your quote for {{serviceName}}.',
      },
      fr: {
        title: 'Devis accepté',
        message: '{{actorName}} a accepté votre devis pour {{serviceName}}.',
      },
    },
  },

  [NotificationType.QUOTATION_DECLINED]: {
    ...TRANSACTIONAL,
    email: 'notice',
    fallback: {
      es: {
        title: 'Cotización rechazada',
        message: 'La cotización para {{serviceName}} fue rechazada. {{note}}',
      },
      en: {
        title: 'Quote declined',
        message: 'The quote for {{serviceName}} was declined. {{note}}',
      },
      fr: {
        title: 'Devis refusé',
        message: 'Le devis pour {{serviceName}} a été refusé. {{note}}',
      },
    },
  },

  [NotificationType.QUOTATION_COMPLETED]: {
    ...TRANSACTIONAL,
    email: 'notice',
    fallback: {
      es: {
        title: 'Servicio finalizado',
        message: 'El servicio {{serviceName}} se marcó como completado.',
      },
      en: {
        title: 'Service finished',
        message: '{{serviceName}} was marked as completed.',
      },
      fr: {
        title: 'Service terminé',
        message: '{{serviceName}} a été marqué comme terminé.',
      },
    },
  },

  // ─── Services: bookings ───────────────────────────────────────────────────
  [NotificationType.BOOKING_REQUEST]: {
    ...TRANSACTIONAL,
    email: 'notice',
    priority: NotificationPriority.HIGH,
    fallback: {
      // Bookings are paid on site (SRV-5, decision D7).
      es: {
        title: 'Nueva reserva',
        message:
          '{{actorName}} reservó {{serviceName}} para el {{scheduledFor}}. Te paga directamente a ti, en el lugar del servicio.',
      },
      en: {
        title: 'New booking',
        message:
          '{{actorName}} booked {{serviceName}} for {{scheduledFor}}. They pay you directly, at the place of service.',
      },
      fr: {
        title: 'Nouvelle réservation',
        message:
          '{{actorName}} a réservé {{serviceName}} pour le {{scheduledFor}}. Le paiement se fait directement auprès de vous, sur le lieu du service.',
      },
    },
  },

  [NotificationType.BOOKING_CONFIRMED]: {
    ...TRANSACTIONAL,
    email: 'notice',
    priority: NotificationPriority.HIGH,
    fallback: {
      es: {
        title: 'Reserva confirmada',
        message:
          'Tu reserva de {{serviceName}} quedó confirmada para el {{scheduledFor}}. No pagas nada en EKORU: pagas directamente al proveedor, en el lugar del servicio.',
      },
      en: {
        title: 'Booking confirmed',
        message:
          'Your {{serviceName}} booking is confirmed for {{scheduledFor}}. Nothing is charged on EKORU: you pay the provider directly, at the place of service.',
      },
      fr: {
        title: 'Réservation confirmée',
        message:
          "Votre réservation {{serviceName}} est confirmée pour le {{scheduledFor}}. Rien n'est débité sur EKORU : vous payez directement le prestataire, sur le lieu du service.",
      },
    },
  },

  [NotificationType.BOOKING_CANCELLED]: {
    ...TRANSACTIONAL,
    email: 'notice',
    priority: NotificationPriority.HIGH,
    fallback: {
      es: {
        title: 'Reserva cancelada',
        message: 'La reserva de {{serviceName}} fue cancelada. {{note}}',
      },
      en: {
        title: 'Booking cancelled',
        message: 'The {{serviceName}} booking was cancelled. {{note}}',
      },
      fr: {
        title: 'Réservation annulée',
        message: 'La réservation {{serviceName}} a été annulée. {{note}}',
      },
    },
  },

  [NotificationType.BOOKING_COMPLETED]: {
    ...TRANSACTIONAL,
    email: 'notice',
    fallback: {
      es: {
        title: 'Servicio completado',
        message: '{{serviceName}} se completó. ¡Cuéntanos cómo te fue!',
      },
      en: {
        title: 'Service completed',
        message: '{{serviceName}} is complete. Tell us how it went!',
      },
      fr: {
        title: 'Service terminé',
        message:
          "{{serviceName}} est terminé. Dites-nous comment ça s'est passé !",
      },
    },
  },

  // ─── Security ─────────────────────────────────────────────────────────────
  /**
   * The only type gated on `enableLoginAlerts`. Its email copy lives in code
   * (`mail/templates/login-alert.templates.ts`) and is intentionally NOT
   * admin-editable — an editable security email with editable links is a
   * phishing vector that would send from our own domain. The in-app fallback
   * below is also never read from `NotificationTemplate`; see
   * `NotificationRenderer`.
   */
  [NotificationType.SECURITY_LOGIN_ALERT]: {
    priority: NotificationPriority.HIGH,
    email: 'loginAlert',
    emailGate: 'enableLoginAlerts',
    push: true,
    fallback: {
      es: {
        title: 'Nuevo inicio de sesión',
        message: 'Se inició sesión desde {{browser}} · {{operatingSystem}}.',
      },
      en: {
        title: 'New sign-in',
        message: 'A sign-in happened from {{browser}} · {{operatingSystem}}.',
      },
      fr: {
        title: 'Nouvelle connexion',
        message:
          'Une connexion a eu lieu depuis {{browser}} · {{operatingSystem}}.',
      },
    },
  },

  // ─── Community events (to the organising business) ────────────────────────
  // In-app and push only: an email per reservation would be noise. The
  // attendee's own confirmation goes out by email from ekoru-blog-community
  // through `sendEventRegistrationEmail`, not through this registry.
  // ─── Memberships (USR-3) ──────────────────────────────────────────────────
  // `{{planName}}` and `{{endDate}}` are already in the member's language.
  [NotificationType.MEMBERSHIP_EXPIRING]: {
    ...TRANSACTIONAL,
    email: 'notice',
    priority: NotificationPriority.HIGH,
    fallback: {
      es: {
        title: 'Tu plan termina pronto',
        message:
          'Tu plan {{planName}} termina el {{endDate}}. Renuévalo para mantener sus beneficios.',
      },
      en: {
        title: 'Your plan ends soon',
        message:
          'Your {{planName}} plan ends on {{endDate}}. Renew it to keep its benefits.',
      },
      fr: {
        title: 'Votre forfait se termine bientôt',
        message:
          'Votre forfait {{planName}} se termine le {{endDate}}. Renouvelez-le pour conserver ses avantages.',
      },
    },
  },

  [NotificationType.MEMBERSHIP_EXPIRED]: {
    ...TRANSACTIONAL,
    email: 'notice',
    priority: NotificationPriority.HIGH,
    fallback: {
      es: {
        title: 'Tu plan terminó',
        message:
          'Tu plan {{planName}} terminó el {{endDate}} y tu cuenta volvió al plan gratuito. Puedes contratarlo de nuevo cuando quieras.',
      },
      en: {
        title: 'Your plan has ended',
        message:
          'Your {{planName}} plan ended on {{endDate}} and your account is back on the free plan. You can buy it again any time.',
      },
      fr: {
        title: 'Votre forfait est terminé',
        message:
          "Votre forfait {{planName}} s'est terminé le {{endDate}} et votre compte est revenu au forfait gratuit. Vous pouvez le reprendre à tout moment.",
      },
    },
  },

  // ─── Chat (TRX-18, USR-13) ─────────────────────────────────────────────────
  // ekoru-transactions sends one per unread burst, so this never floods. Email
  // follows the seller's opt-in: a reply in a chat is worth a push, not
  // necessarily a mail. `{{preview}}` is the message as stored, so contact
  // details are already masked.
  [NotificationType.MESSAGE_RECEIVED]: {
    ...DEFAULTS,
    priority: NotificationPriority.HIGH,
    email: 'notice',
    fallback: {
      es: {
        title: 'Nuevo mensaje de {{actorName}}',
        message: '«{{preview}}»',
      },
      en: {
        title: 'New message from {{actorName}}',
        message: '"{{preview}}"',
      },
      fr: {
        title: 'Nouveau message de {{actorName}}',
        message: '« {{preview}} »',
      },
    },
  },

  // ─── Points (docs/POINTS.md) ───────────────────────────────────────────────
  // In-app and push only: an achievement is nice to hear about, not worth an
  // email.
  [NotificationType.LEVEL_REACHED]: {
    ...DEFAULTS,
    fallback: {
      es: {
        title: '¡Subiste de nivel!',
        message:
          'Ahora eres {{levelName}}, con {{points}} puntos. Gracias por cada compra, venta o reparación circular.',
      },
      en: {
        title: 'You levelled up!',
        message:
          "You're now {{levelName}}, with {{points}} points. Thanks for every circular purchase, sale or repair.",
      },
      fr: {
        title: 'Vous montez de niveau !',
        message:
          'Vous êtes maintenant {{levelName}}, avec {{points}} points. Merci pour chaque achat, vente ou réparation circulaire.',
      },
    },
  },

  [NotificationType.LABEL_ACHIEVED]: {
    ...DEFAULTS,
    fallback: {
      es: {
        title: 'Nueva insignia',
        message: 'Ganaste la insignia {{labelName}}.',
      },
      en: {
        title: 'New badge',
        message: 'You earned the {{labelName}} badge.',
      },
      fr: {
        title: 'Nouveau badge',
        message: 'Vous avez obtenu le badge {{labelName}}.',
      },
    },
  },

  [NotificationType.EVENT_REGISTRATION_RECEIVED]: {
    ...DEFAULTS,
    fallback: {
      es: {
        title: 'Nueva inscripción',
        message: '{{attendeeName}} reservó un cupo en {{eventTitle}}.',
      },
      en: {
        title: 'New registration',
        message: '{{attendeeName}} reserved a place at {{eventTitle}}.',
      },
      fr: {
        title: 'Nouvelle inscription',
        message: '{{attendeeName}} a réservé une place pour {{eventTitle}}.',
      },
    },
  },
  // To registered members; guests get the email from blog-community instead.
  [NotificationType.EVENT_CANCELLED]: {
    ...DEFAULTS,
    priority: NotificationPriority.HIGH,
    fallback: {
      es: {
        title: 'Evento cancelado',
        message: 'Se canceló {{eventTitle}}. Tu cupo quedó liberado.',
      },
      en: {
        title: 'Event cancelled',
        message: '{{eventTitle}} was cancelled. Your place was released.',
      },
      fr: {
        title: 'Événement annulé',
        message: '{{eventTitle}} a été annulé. Votre place a été libérée.',
      },
    },
  },
  [NotificationType.EVENT_REGISTRATION_CANCELLED]: {
    ...DEFAULTS,
    priority: NotificationPriority.LOW,
    push: false,
    fallback: {
      es: {
        title: 'Cupo liberado',
        message: '{{attendeeName}} canceló su cupo en {{eventTitle}}.',
      },
      en: {
        title: 'Place released',
        message: '{{attendeeName}} cancelled their place at {{eventTitle}}.',
      },
      fr: {
        title: 'Place libérée',
        message: '{{attendeeName}} a annulé sa place pour {{eventTitle}}.',
      },
    },
  },
};

/** Types whose copy must never come from an admin-editable template. */
export const SECURITY_TYPES: ReadonlySet<NotificationType> = new Set([
  NotificationType.SECURITY_LOGIN_ALERT,
]);

export function specFor(type: NotificationType): NotificationSpec {
  return NOTIFICATION_REGISTRY[type] ?? DEFAULTS;
}
