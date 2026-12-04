import { addDays, crossesMidnight, localDate, scheduledEnd, type Shift, zonedTime } from './workday.js';

/**
 * Encargado (ADR 0019): el líder presta parte de sus permisos a un trabajador de su sede, por un día.
 * Funciones puras.
 */

/**
 * Hasta cuándo puede durar una designación hecha en `now`: el fin del día local de la sede, o el
 * cierre del turno si el turno cruza la medianoche (el de hoy, o el que sigue abierto de ayer).
 */
export function actingLeaderMaxUntil(now: Date, timeZone: string, shift: Shift | null): Date {
  const today = localDate(now, timeZone);
  let limit = zonedTime(addDays(today, 1), '00:00', timeZone);
  if (shift && crossesMidnight(shift)) {
    const tonight = scheduledEnd(today, shift, timeZone);
    if (tonight > limit) limit = tonight;
  }
  return limit;
}

export type UntilProblem = 'past' | 'too-long';

/** ¿Vale ese vencimiento? Debe ser después de ahora y a lo más `actingLeaderMaxUntil`. */
export function untilProblem(until: Date, now: Date, max: Date): UntilProblem | null {
  if (until <= now) return 'past';
  if (until > max) return 'too-long';
  return null;
}

/** ¿Está vigente? No se revocó y no ha vencido. */
export function isActive(a: { until: Date; revokedAt: Date | null }, now: Date): boolean {
  return !a.revokedAt && a.until > now;
}
