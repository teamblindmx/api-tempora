import { createHmac } from 'node:crypto';

/**
 * Marcaje sin conexión (ADR 0029). El líder descarga una llave de su sede cuando tiene señal y, sin
 * internet, su teléfono calcula un código nuevo cada 10 minutos (TOTP, RFC 6238). El trabajador nunca
 * recibe la llave: escribe el código, su teléfono guarda el marcaje con la hora y la ubicación, y lo
 * envía cuando vuelve la señal. El servidor recalcula qué código correspondía a esa hora.
 */

/** Cada cuánto cambia el código sin conexión. */
export const OFFLINE_CODE_PERIOD_S = 600;
/** Pasos de 10 minutos que se aceptan antes y después del de la hora del marcaje (relojes de dos teléfonos). */
export const OFFLINE_CODE_STEP_TOLERANCE = 1;
/** Plazo para enviar un marcaje hecho sin conexión. Después, lo registra el líder a mano. */
export const OFFLINE_MAX_AGE_H = 72;
/** Una hora de marcaje "en el futuro" de hasta este margen se tolera (relojes casi iguales). */
export const OFFLINE_FUTURE_TOLERANCE_MS = 2 * 60_000;
/** Diferencia que se tolera entre la hora del teléfono y la que dice su reloj monotónico. */
export const CLOCK_TOLERANCE_MS = 5 * 60_000;
/** Vigencia de una llave. El teléfono del líder pide otra cuando a la suya le quedan menos de 7 días. */
export const OFFLINE_KEY_VALID_DAYS = 30;
export const OFFLINE_KEY_RENEW_DAYS = 7;
/** Bytes de la llave (HMAC-SHA1 usa bloques de 64; 32 son 256 bits de secreto). */
export const OFFLINE_KEY_BYTES = 32;

const DIGITS = 6;

/** Número de paso de 10 minutos de un instante. */
export const stepOf = (at: Date) => Math.floor(at.getTime() / 1000 / OFFLINE_CODE_PERIOD_S);

/** HOTP (RFC 4226) de 6 dígitos para un paso. Es lo mismo que calcula el teléfono del líder. */
export function offlineCode(secret: Uint8Array, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', secret).update(counter).digest();
  const offset = mac[mac.length - 1]! & 0x0f;
  const bin = (mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** DIGITS;
  return String(bin).padStart(DIGITS, '0');
}

export interface OfflineKey {
  id: string;
  secret: Uint8Array;
  createdAt: Date;
  validUntil: Date;
}

/**
 * La llave cuyo código coincide a la hora `at` (paso de esa hora, uno antes o uno después), o null.
 * Una llave solo vale entre su alta y su vencimiento, con el mismo margen de un paso.
 */
export function matchOfflineCode<K extends OfflineKey>(keys: readonly K[], code: string, at: Date): K | null {
  const step = stepOf(at);
  const margin = OFFLINE_CODE_PERIOD_S * 1000 * OFFLINE_CODE_STEP_TOLERANCE;
  for (const key of keys) {
    if (at.getTime() < key.createdAt.getTime() - margin) continue;
    if (at.getTime() > key.validUntil.getTime() + margin) continue;
    for (let d = -OFFLINE_CODE_STEP_TOLERANCE; d <= OFFLINE_CODE_STEP_TOLERANCE; d++) {
      if (offlineCode(key.secret, step + d) === code) return key;
    }
  }
  return null;
}

export type OfflineTimeProblem = 'future' | 'too-old';

/** La hora de un marcaje sin conexión no puede ser del futuro ni de hace más de 72 horas. */
export function offlineTimeProblem(capturedAt: Date, receivedAt: Date): OfflineTimeProblem | null {
  if (capturedAt.getTime() > receivedAt.getTime() + OFFLINE_FUTURE_TOLERANCE_MS) return 'future';
  if (capturedAt.getTime() < receivedAt.getTime() - OFFLINE_MAX_AGE_H * 3_600_000) return 'too-old';
  return null;
}

/** Lo que el teléfono sabe de su reloj al enviar un marcaje sin conexión. */
export interface ClockEvidence {
  /**
   * Milisegundos entre el marcaje y el envío según el reloj monotónico (`performance.now()`), si la app
   * no se cerró en medio. Ese reloj no cambia si alguien mueve la hora del teléfono.
   */
  elapsedMs: number | null;
  /** Última hora del servidor que vio el teléfono antes de marcar (de una respuesta de la API). */
  lastServerAt: Date | null;
  /** La app vio que la hora del teléfono se movió hacia atrás mientras estaba abierta. */
  clockJumped: boolean;
}

/**
 * ¿Es creíble la hora del marcaje?
 *  - mismatch: el teléfono la movió hacia atrás, el marcaje es anterior a la última hora del servidor que
 *    vio, o dice una hora más tardía que la que permite el reloj monotónico.
 *  - ok: había con qué comprobarla y no se encontró nada raro.
 *  - unverified: la app se cerró y no vio al servidor antes: solo cuentan el código y el plazo.
 *
 * El reloj monotónico de muchos teléfonos se detiene cuando el teléfono duerme, así que solo puede decir
 * que el marcaje NO pudo ser tan tarde, nunca que no pudo ser tan temprano. Para la entrada, lo que acota
 * la hora es el código (vale 10 minutos).
 */
export function evaluateClock(
  capturedAt: Date,
  receivedAt: Date,
  clock: ClockEvidence,
): 'ok' | 'mismatch' | 'unverified' {
  if (clock.clockJumped) return 'mismatch';
  if (clock.lastServerAt && capturedAt.getTime() < clock.lastServerAt.getTime() - CLOCK_TOLERANCE_MS) {
    return 'mismatch';
  }
  if (clock.elapsedMs !== null) {
    const latest = receivedAt.getTime() - clock.elapsedMs;
    if (capturedAt.getTime() > latest + CLOCK_TOLERANCE_MS) return 'mismatch';
    return 'ok';
  }
  return clock.lastServerAt ? 'ok' : 'unverified';
}
