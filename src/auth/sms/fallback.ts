import type { PhoneChannel, PhoneMessage, PhoneSender } from '../messaging.js';

export interface NamedSender {
  name: string;
  /** Qué canal es, para `prefer` y para el orden por tipo de mensaje. */
  channel: PhoneChannel;
  sender: PhoneSender;
}

/**
 * Prueba los canales en orden y se queda con el primero que funcione.
 * Los registros llevan el canal y el error, nunca el mensaje (puede traer un código de acceso).
 */
export async function sendWithFallback(
  channels: readonly NamedSender[],
  to: string,
  message: PhoneMessage,
  log: (msg: string) => void = (msg) => console.warn(msg),
): Promise<void> {
  if (channels.length === 0) throw new Error('sendWithFallback: hace falta al menos un canal');
  const errors: unknown[] = [];
  for (const [i, { name, sender }] of channels.entries()) {
    try {
      await sender.send(to, message);
      return;
    } catch (err) {
      errors.push(err);
      const next = channels[i + 1];
      log(
        `[mensajes] falló ${name}: ${err instanceof Error ? err.message : String(err)}` +
          (next ? `; se intenta con ${next.name}` : ''),
      );
    }
  }
  throw new AggregateError(errors, 'No se pudo enviar el mensaje por ningún canal');
}

/**
 * Canal principal según el tipo de mensaje (ADR 0021):
 * - El código de acceso va primero por WhatsApp (es lo que más se manda y ahí cuesta menos) y el SMS
 *   queda de respaldo.
 * - La invitación va primero por SMS: llega a cualquier número, tenga o no WhatsApp, y se manda una
 *   sola vez por persona.
 */
export const PRIMARY: Record<PhoneMessage['kind'], PhoneChannel> = { otp: 'whatsapp', invitation: 'sms' };

/** Ordena los canales: primero el preferido (o el principal del tipo de mensaje), luego los demás. */
export function routed(channels: readonly NamedSender[], log?: (msg: string) => void): PhoneSender {
  if (channels.length === 0) throw new Error('routed: hace falta al menos un canal');
  return {
    send(to, message, prefer) {
      const first = prefer ?? PRIMARY[message.kind];
      const ordered = [
        ...channels.filter((c) => c.channel === first),
        ...channels.filter((c) => c.channel !== first),
      ];
      return sendWithFallback(ordered, to, message, log);
    },
  };
}
