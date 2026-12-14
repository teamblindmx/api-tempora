/**
 * Envío de correos y mensajes al teléfono. Axeda y Better Auth no envían nada: la aplicación aporta
 * estos canales. En desarrollo se imprimen en la consola; en producción, correo con Resend (mail/) y
 * mensajes por WhatsApp (Meta) y SMS (Twilio) en sms/, cada uno respaldo del otro (ADR 0021).
 */
export interface Mailer {
  sendVerificationEmail(to: string, url: string): Promise<void>;
  sendInvitationEmail(to: string, url: string): Promise<void>;
  /** Enlace para crear una contraseña nueva (recuperar la contraseña). */
  sendPasswordResetEmail(to: string, url: string): Promise<void>;
  /** Al correo actual: aprobar que la cuenta cambie a otro correo (ADR 0034). */
  sendEmailChangeApproval(to: string, url: string): Promise<void>;
}

/** Un canal de solo texto (SMS). */
export interface SmsSender {
  /** `to` en formato E.164. El texto no debe llevar datos personales. */
  send(to: string, text: string): Promise<void>;
}

/**
 * Lo que la API manda al teléfono. Es un mensaje con tipo y no un texto porque WhatsApp solo deja
 * iniciar conversaciones con plantillas aprobadas por Meta: cada tipo es una plantilla.
 */
export type PhoneMessage =
  | { kind: 'otp'; code: string }
  /** Código para crear una contraseña nueva desde el teléfono (`/phone-number/request-password-reset`). */
  | { kind: 'password-reset'; code: string }
  /** `business` y `place` (ver invitation-place.ts) van en el texto: dicen quién invita y a dónde. */
  | { kind: 'invitation'; url: string; business: string; place: string };

export type PhoneChannel = 'whatsapp' | 'sms';

export interface PhoneSender {
  /**
   * `to` en formato E.164. `prefer` pone ese canal primero (p. ej. "no me llegó por WhatsApp,
   * mándalo por SMS"); los demás quedan de respaldo.
   */
  send(to: string, message: PhoneMessage, prefer?: PhoneChannel): Promise<void>;
}

export const consoleMailer: Mailer = {
  async sendVerificationEmail(to, url) {
    console.info(`[correo de desarrollo] Verificación para ${to}: ${url}`);
  },
  async sendInvitationEmail(to, url) {
    console.info(`[correo de desarrollo] Invitación para ${to}: ${url}`);
  },
  async sendPasswordResetEmail(to, url) {
    console.info(`[correo de desarrollo] Recuperar contraseña de ${to}: ${url}`);
  },
  async sendEmailChangeApproval(to, url) {
    console.info(`[correo de desarrollo] Aprobar el cambio de correo de ${to}: ${url}`);
  },
};

export const consoleSms: SmsSender = {
  async send(to, text) {
    console.info(`[SMS de desarrollo] ${to}: ${text}`);
  },
};

export const smsText = {
  otp: (code: string) => `Tempora: tu código es ${code}. Vence en 5 minutos. No lo compartas.`,
  passwordReset: (code: string) =>
    `Tempora: tu código para crear una contraseña nueva es ${code}. Vence en 5 minutos. Si no lo pediste, ignóralo.`,
  invitation: (url: string, business: string, place: string) =>
    `Tempora: ${business} te invitó a registrar tu jornada (${place}). Acepta aquí: ${url}`,
};

/** El texto de un mensaje, para los canales de solo texto (SMS y la consola). */
export const phoneText = (m: PhoneMessage): string =>
  m.kind === 'invitation'
    ? smsText.invitation(m.url, m.business, m.place)
    : m.kind === 'password-reset'
      ? smsText.passwordReset(m.code)
      : smsText.otp(m.code);

/** Un canal de texto como canal de mensajes: manda el texto de cada mensaje. */
export const textChannel = (sms: SmsSender): PhoneSender => ({
  send: (to, message) => sms.send(to, phoneText(message)),
});

export const consolePhone: PhoneSender = textChannel(consoleSms);
