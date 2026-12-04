import { sendNotification, WebPushError } from 'web-push';
import type { AppConfig } from '../../config/config.js';

/** Una suscripción del navegador, tal como la guarda la base. */
export interface PushTarget {
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface PushOptions {
  /** Segundos que el servicio de push guarda el mensaje si el teléfono está apagado. */
  ttl: number;
  /** Un mensaje nuevo con el mismo tema reemplaza al anterior que siga sin entregarse. */
  topic?: string;
  urgency?: 'normal' | 'high';
}

/** "sent": el servicio lo aceptó. "gone": la suscripción ya no existe (404/410) y se borra. */
export type PushResult = 'sent' | 'gone';

export interface PushSender {
  /** Lanza si el servicio de push falla por otra razón (la suscripción se queda). */
  send(target: PushTarget, payload: string, options: PushOptions): Promise<PushResult>;
}

export const PUSH_SENDER = Symbol('PUSH_SENDER');

/** Error de push sin el contenido ni la URL de la suscripción. */
export class PushSendError extends Error {
  constructor(
    readonly status: number | undefined,
    readonly host: string,
  ) {
    super(`push: el servicio ${host} no aceptó el mensaje (HTTP ${status ?? 'sin respuesta'})`);
    this.name = 'PushSendError';
  }
}

const hostOf = (endpoint: string) => {
  try {
    return new URL(endpoint).host;
  } catch {
    return '?';
  }
};

/** Solo desarrollo: imprime a dónde iría y qué diría. */
export const consolePush: PushSender = {
  async send(target, payload) {
    const p: unknown = JSON.parse(payload);
    const field = (k: string) =>
      typeof p === 'object' && p !== null && k in p ? String(Reflect.get(p, k)) : '';
    console.info(`[push de desarrollo] ${hostOf(target.endpoint)}: ${field('title')} — ${field('body')}`);
    return 'sent';
  },
};

/** Web Push (RFC 8030) cifrado (RFC 8291) y firmado con VAPID (RFC 8292), con la librería web-push. */
export function webPush(vapid: { subject: string; publicKey: string; privateKey: string }): PushSender {
  return {
    async send(target, payload, options) {
      try {
        await sendNotification(
          { endpoint: target.endpoint, keys: { p256dh: target.p256dh, auth: target.auth } },
          payload,
          {
            vapidDetails: vapid,
            TTL: options.ttl,
            topic: options.topic,
            urgency: options.urgency ?? 'normal',
            timeout: 10_000,
          },
        );
        return 'sent';
      } catch (err) {
        const status = err instanceof WebPushError ? err.statusCode : undefined;
        if (status === 404 || status === 410) return 'gone';
        throw new PushSendError(status, hostOf(target.endpoint));
      }
    },
  };
}

export function pushFromConfig(config: AppConfig): PushSender {
  if (config.PUSH_PROVIDER === 'console') return consolePush;
  return webPush({
    subject: config.VAPID_SUBJECT!,
    publicKey: config.VAPID_PUBLIC_KEY!,
    privateKey: config.VAPID_PRIVATE_KEY!,
  });
}
