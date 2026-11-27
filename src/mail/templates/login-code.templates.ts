import {
  APP_BASE_URL,
  SUPPORT_EMAIL,
  buildHtml,
  escapeHtml,
  footer,
  header,
  type MailLocale,
  type TemplateMap,
} from './layout';

/** The second sign-in step's code (WEB-20). */
export interface LoginCodeData {
  name: string;
  /** Six digits. */
  code: string;
  /** How long the code works, in minutes — shown to the reader. */
  expiresInMinutes: number;
}

interface Copy {
  tagline: string;
  subject: (code: string) => string;
  heading: (name: string) => string;
  lead: string;
  expiry: (minutes: number) => string;
  noticeTitle: string;
  notice: string;
  cta: string;
  help: (email: string) => string;
  footer: string;
  text: (d: LoginCodeData, resetUrl: string) => string;
}

const COPY: Record<MailLocale, Copy> = {
  es: {
    tagline: 'Verificación en dos pasos',
    subject: (code) => `${code} es tu código para entrar a Ekoru`,
    heading: (name) => `Hola, ${name}`,
    lead: 'Escribe este código en Ekoru para terminar de iniciar sesión:',
    expiry: (minutes) =>
      `Caduca en ${minutes} minutos. Nadie de Ekoru te lo pedirá nunca: no lo compartas.`,
    noticeTitle: '¿No estabas iniciando sesión?',
    notice:
      'Alguien escribió tu contraseña correcta. No podrá entrar sin este código, pero cambia tu contraseña ahora.',
    cta: 'Cambiar mi contraseña',
    help: (email) =>
      `¿Necesitas ayuda? Escríbenos a <a href="mailto:${email}">${email}</a>.`,
    footer:
      'Recibiste este correo porque tu cuenta tiene activada la verificación en dos pasos.',
    text: (d, resetUrl) =>
      `Hola ${d.name}, tu código para entrar a Ekoru es ${d.code}. Caduca en ${d.expiresInMinutes} minutos; no lo compartas. Si no estabas iniciando sesión, cambia tu contraseña: ${resetUrl}`,
  },

  en: {
    tagline: 'Two-step verification',
    subject: (code) => `${code} is your Ekoru sign-in code`,
    heading: (name) => `Hi, ${name}`,
    lead: 'Enter this code in Ekoru to finish signing in:',
    expiry: (minutes) =>
      `It expires in ${minutes} minutes. Nobody at Ekoru will ever ask you for it: don't share it.`,
    noticeTitle: "Weren't you signing in?",
    notice:
      "Someone typed your correct password. They can't get in without this code, but change your password now.",
    cta: 'Change my password',
    help: (email) =>
      `Need help? Write to us at <a href="mailto:${email}">${email}</a>.`,
    footer:
      'You received this email because your account has two-step verification turned on.',
    text: (d, resetUrl) =>
      `Hi ${d.name}, your Ekoru sign-in code is ${d.code}. It expires in ${d.expiresInMinutes} minutes; don't share it. If you weren't signing in, change your password: ${resetUrl}`,
  },

  fr: {
    tagline: 'Validation en deux étapes',
    subject: (code) => `${code} est votre code de connexion Ekoru`,
    heading: (name) => `Bonjour, ${name}`,
    lead: 'Saisissez ce code dans Ekoru pour terminer votre connexion :',
    expiry: (minutes) =>
      `Il expire dans ${minutes} minutes. Personne chez Ekoru ne vous le demandera jamais : ne le partagez pas.`,
    noticeTitle: "Vous n'étiez pas en train de vous connecter ?",
    notice:
      "Quelqu'un a saisi votre mot de passe correct. Il ne pourra pas entrer sans ce code, mais changez votre mot de passe dès maintenant.",
    cta: 'Changer mon mot de passe',
    help: (email) =>
      `Besoin d'aide ? Écrivez-nous à <a href="mailto:${email}">${email}</a>.`,
    footer:
      'Vous recevez cet e-mail car la validation en deux étapes est activée sur votre compte.',
    text: (d, resetUrl) =>
      `Bonjour ${d.name}, votre code de connexion Ekoru est ${d.code}. Il expire dans ${d.expiresInMinutes} minutes ; ne le partagez pas. Si vous n'étiez pas en train de vous connecter, changez votre mot de passe : ${resetUrl}`,
  },
};

/** Big, spaced and monospaced, so it reads at a glance and copies cleanly. */
const CODE_STYLE =
  'margin:28px 0;text-align:center;font-family:Menlo,Consolas,monospace;font-size:34px;font-weight:700;letter-spacing:10px;color:#1a1a1a;';

function render(locale: MailLocale, data: LoginCodeData) {
  const t = COPY[locale];
  // Only digits ever reach here, but the template doesn't rely on it.
  const code = escapeHtml(data.code);
  const resetUrl = `${APP_BASE_URL}/${locale}/forgot-password`;

  return {
    subject: t.subject(data.code),
    text: t.text(data, resetUrl),
    html: buildHtml(
      `
      ${header(t.tagline)}
      <div class="body">
        <h2>${escapeHtml(t.heading(data.name))}</h2>
        <p>${escapeHtml(t.lead)}</p>
        <p style="${CODE_STYLE}">${code}</p>
        <p>${escapeHtml(t.expiry(data.expiresInMinutes))}</p>
        <div class="divider"></div>
        <div class="notice">
          <p><strong>${escapeHtml(t.noticeTitle)}</strong><br />${escapeHtml(t.notice)}</p>
        </div>
        <div class="cta">
          <a class="secondary" href="${resetUrl}">${escapeHtml(t.cta)}</a>
        </div>
        <p>${t.help(SUPPORT_EMAIL)}</p>
      </div>
      ${footer(t.footer)}
    `,
      locale,
    ),
  };
}

export const loginCodeTemplates: TemplateMap<LoginCodeData> = {
  es: (data) => render('es', data),
  en: (data) => render('en', data),
  fr: (data) => render('fr', data),
};
