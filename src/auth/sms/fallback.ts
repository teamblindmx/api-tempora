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
 * Canal principal según el tipo de mensaje (ADR 0021, cambiado en ADR 0024): todo va primero por
 * WhatsApp (cuesta menos que un SMS y es lo que la gente usa) y el SMS queda de respaldo si Meta lo
 * rechaza. Si Meta lo acepta pero no llega (p. ej. el número no tiene WhatsApp), la persona pide el
 * código otra vez con `?channel=sms`, y a la invitación se le pide al administrador reenviarla.
 */
export const PRIMARY: Record<PhoneMessage['kind'], PhoneChannel> = {
  otp: 'whatsapp',
  'password-reset': 'whatsapp',
  invitation: 'whatsapp',
};

/**
 * Ordena los canales: primero el preferido (o el principal del tipo de mensaje, que `primary` puede
 * cambiar), luego los demás.
 */
export function routed(
  channels: readonly NamedSender[],
  log?: (msg: string) => void,
  primary: Partial<Record<PhoneMessage['kind'], PhoneChannel>> = {},
): PhoneSender {
  if (channels.length === 0) throw new Error('routed: hace falta al menos un canal');
  const order = { ...PRIMARY, ...primary };
  return {
    send(to, message, prefer) {
      const first = prefer ?? order[message.kind];
      const ordered = [
        ...channels.filter((c) => c.channel === first),
        ...channels.filter((c) => c.channel !== first),
      ];
      return sendWithFallback(ordered, to, message, log);
    },
  };
}
