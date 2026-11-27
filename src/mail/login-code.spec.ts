import { loginCodeTemplates, pickTemplate } from './templates';

describe('sign-in code email (WEB-20)', () => {
  const data = { name: 'Ana <b>', code: '042917', expiresInMinutes: 10 };

  it.each([
    ['es', '042917 es tu código para entrar a Ekoru', 'Caduca en 10 minutos'],
    ['en', '042917 is your Ekoru sign-in code', 'expires in 10 minutes'],
    [
      'fr',
      '042917 est votre code de connexion Ekoru',
      'expire dans 10 minutes',
    ],
  ])(
    'writes the code, its expiry and a way out in %s',
    (locale, subject, expiry) => {
      const mail = pickTemplate(loginCodeTemplates, locale)(data);

      expect(mail.subject).toBe(subject);
      expect(mail.html).toContain('>042917</p>');
      expect(mail.html).toContain(expiry);
      expect(mail.html).toContain(
        `https://app.ekoru.cl/${locale}/forgot-password`,
      );
      expect(mail.text).toContain('042917');
    },
  );

  it('escapes the name', () => {
    const mail = pickTemplate(loginCodeTemplates, 'es')(data);
    expect(mail.html).toContain('Ana &lt;b&gt;');
    expect(mail.html).not.toContain('Ana <b>');
  });

  it('falls back to Spanish for an unknown language', () => {
    expect(pickTemplate(loginCodeTemplates, 'de')(data).subject).toContain(
      'es tu código',
    );
  });
});
