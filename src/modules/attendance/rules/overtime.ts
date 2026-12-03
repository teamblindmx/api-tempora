import { addDays } from './workday.js';
import { weekday } from './calendar.js';

/**
 * Tope de horas extra dobles (regla 15; LFT art. 66 a 68, pendiente de validar con un laboralista),
 * en minutos: 3 horas por día y 9 por semana de nómina. Lo que pase de ahí es triple.
 */
export const DOUBLE_PER_DAY_MIN = 180;
export const DOUBLE_PER_WEEK_MIN = 540;
/** Se avisa al líder cuando a alguien le quedan esta cantidad de minutos dobles o menos en la semana. */
export const DOUBLE_NEAR_LIMIT_MIN = 60;
/** Primer día de la semana de nómina por omisión: lunes (ADR 0018). */
export const DEFAULT_PAYROLL_WEEK_START = 1;

export interface OvertimeSplit {
  double: number;
  triple: number;
}

/**
 * Regla 15: separa los minutos extra de cada día de una semana en dobles y triples. Dobles hasta
 * 3 horas por día y 9 por semana; el resto, triples. Recibe los días en orden. Solo tiempo, no dinero.
 */
export function splitWeeklyOvertime(extraMinutesByDay: readonly number[]): OvertimeSplit[] {
  let weekDouble = 0;
  return extraMinutesByDay.map((minutes) => {
    if (!Number.isInteger(minutes) || minutes < 0)
      throw new RangeError(`Minutos extra inválidos: ${minutes}`);
    const double = Math.min(minutes, DOUBLE_PER_DAY_MIN, Math.max(0, DOUBLE_PER_WEEK_MIN - weekDouble));
    weekDouble += double;
    return { double, triple: minutes - double };
  });
}

/** Primer día ("YYYY-MM-DD") de la semana de nómina que contiene `date`. `startDay`: 0 = domingo. */
export function payrollWeekStart(date: string, startDay: number): string {
  if (!Number.isInteger(startDay) || startDay < 0 || startDay > 6) {
    throw new RangeError(`Día de inicio inválido: ${startDay}`);
  }
  return addDays(date, -((weekday(date) - startDay + 7) % 7));
}

/** "ok", "near" (le quedan pocas dobles) o "reached" (ya tiene triples, por día o por semana). */
export type DoubleLimit = 'ok' | 'near' | 'reached';

export function doubleLimit(weekDouble: number, weekTriple: number): DoubleLimit {
  if (weekTriple > 0 || weekDouble >= DOUBLE_PER_WEEK_MIN) return 'reached';
  return DOUBLE_PER_WEEK_MIN - weekDouble <= DOUBLE_NEAR_LIMIT_MIN ? 'near' : 'ok';
}

const MIN = 60_000;

/** Autorización de horas extra de un día, como la necesita el cálculo. */
export interface OvertimeWindow {
  /** Hasta qué hora; null: jornada abierta. */
  until: Date | null;
  /** Cuándo la cerró el líder; null si sigue abierta. */
  closedAt: Date | null;
}

export interface OvertimeMinutes {
  /** Minutos después del cierre oficial. */
  extraMinutes: number;
  /** De esos, los que cubre la autorización. */
  authorizedMinutes: number;
  /** El resto: "tiempo no autorizado" para revisión (regla 9). Se trabajó, así que se reporta. */
  unauthorizedMinutes: number;
}

/** Hasta cuándo vale una autorización: lo que llegue primero entre `until` y el cierre del líder. */
export function authorizedEnd(w: OvertimeWindow): Date | null {
  const ends = [w.until, w.closedAt].filter((d): d is Date => d !== null);
  return ends.length ? new Date(Math.min(...ends.map((d) => d.getTime()))) : null;
}

/**
 * Regla 9: tiempo después del cierre oficial, separado en autorizado y no autorizado. Se cuenta solo
 * lo posterior al cierre (llegar antes no es hora extra). `exitAt` es la salida, o "ahora" si la
 * jornada sigue abierta. Dobles y triples (regla 15) se separan después, con splitWeeklyOvertime.
 */
export function overtimeMinutes(
  scheduledEnd: Date,
  exitAt: Date,
  auth: OvertimeWindow | null,
): OvertimeMinutes {
  const extraMinutes = Math.max(0, Math.floor((exitAt.getTime() - scheduledEnd.getTime()) / MIN));
  if (!auth) return { extraMinutes, authorizedMinutes: 0, unauthorizedMinutes: extraMinutes };
  const end = authorizedEnd(auth);
  const coveredUntil = end ? Math.min(end.getTime(), exitAt.getTime()) : exitAt.getTime();
  const authorizedMinutes = Math.min(
    extraMinutes,
    Math.max(0, Math.floor((coveredUntil - scheduledEnd.getTime()) / MIN)),
  );
  return { extraMinutes, authorizedMinutes, unauthorizedMinutes: extraMinutes - authorizedMinutes };
}
