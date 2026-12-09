import type { PhoneSender } from '../messaging.js';
import { SmsSendError } from './twilio.js';

export interface WhatsAppOptions {
  /** Token de un usuario del sistema del portafolio de negocio, con permiso whatsapp_business_messaging. */
  accessToken: string;
  /** Id del número de WhatsApp Business que envía (no el número en sí). */
  phoneNumberId: string;
  /** Versión de la Graph API, p. ej. "v25.0". */
  apiVersion: string;
  /**
   * Plantilla de autenticación con botón "copiar código" (categoría AUTHENTICATION). Sirve para el código
   * de acceso y para el de crear una contraseña nueva: Meta fija el texto de estas plantillas.
   */
  otpTemplate: string;
  /**
   * Plantilla de utilidad con dos variables en el cuerpo ({{1}} negocio, {{2}} lugar) y un botón de enlace
   * dinámico cuya URL base termina en "token=": el botón solo lleva el token (ADR 0021 y 0027).
   */
  invitationTemplate: string;
  /** Idioma de las plantillas, p. ej. "es_MX". */
  language: string;
  /** Para pruebas. */
  fetch?: typeof fetch;
  baseUrl?: string;
  timeoutMs?: number;
}

type Component = {
  type: 'body' | 'button';
  sub_type?: 'url';
  index?: string;
  parameters: { type: 'text'; text: string }[];
};

const text = (value: string) => ({ type: 'text' as const, text: value });

/** El token de una URL de invitación (`.../invitacion?token=...`). */
function invitationToken(url: string): string {
  const token = new URL(url).searchParams.get('token');
  if (!token) throw new Error('whatsapp: la URL de la invitación no trae token');
  return token;
}

/**
 * Envía mensajes por la API de WhatsApp Cloud de Meta (POST /{versión}/{id del número}/messages).
 * Sin SDK: es una sola llamada HTTP. Solo plantillas, porque la API no deja abrir una conversación
 * con texto libre. Que Meta acepte el mensaje no garantiza que llegue (p. ej. si el número no tiene
 * WhatsApp): por eso el código de acceso se puede pedir otra vez por SMS (ADR 0021).
 */
export function metaWhatsApp(options: WhatsAppOptions): PhoneSender {
  const doFetch = options.fetch ?? fetch;
  const baseUrl = options.baseUrl ?? 'https://graph.facebook.com';
  const url = `${baseUrl}/${options.apiVersion}/${encodeURIComponent(options.phoneNumberId)}/messages`;

  return {
    async send(to, message) {
      let name: string;
      let components: Component[];
      if (message.kind === 'otp' || message.kind === 'password-reset') {
        // El botón "copiar código" de una plantilla de autenticación lleva el código otra vez.
        name = options.otpTemplate;
        components = [
          { type: 'body', parameters: [text(message.code)] },
          { type: 'button', sub_type: 'url', index: '0', parameters: [text(message.code)] },
        ];
      } else {
        name = options.invitationTemplate;
        // Cuerpo: {{1}} quién invita y {{2}} a dónde. Botón: solo el token (la URL base está en la plantilla).
        components = [
          { type: 'body', parameters: [text(message.business), text(message.place)] },
          { type: 'button', sub_type: 'url', index: '0', parameters: [text(invitationToken(message.url))] },
        ];
      }
      const body = {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: to.replace(/^\+/, ''),
        type: 'template',
        template: { name, language: { code: options.language }, components },
      };

      let res: Response;
      try {
        res = await doFetch(url, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${options.accessToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
        });
      } catch {
        throw new SmsSendError('whatsapp', undefined, undefined);
      }
      if (!res.ok) {
        const data: unknown = await res.json().catch(() => undefined);
        const error = typeof data === 'object' && data !== null && 'error' in data ? data.error : undefined;
        const code =
          typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'number'
            ? error.code
            : undefined;
        throw new SmsSendError('whatsapp', res.status, code);
      }
    },
  };
}
