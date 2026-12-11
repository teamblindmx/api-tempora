import { addDays, scheduledEnd, type Shift, zonedTime } from './workday.js';

/**
 * Reglas de la revisión periódica de avisos de Recursos Humanos y del administrador (ADR 0031). Funciones
 * puras: el servicio junta los datos y estas deciden si toca un aviso. Los umbrales son los valores por
 * omisión que se propusieron; si se ajustan, se cambian aquí.
 */
export const SWEEP = {
  /** Cada cuánto corre la revisión. */
  everyMinutes: 15,
  /** Faltas seguidas (días laborables sin jornada, comisión ni justificación) que avisan a RH. */
  absenceStreak: 3,
  /** Días hacia atrás que se miran para las faltas seguidas. */
  absenceLookbackDays: 14,
  /** Días antes del último día de la semana de nómina desde los que se avisa del cierre (0 = ese día). */
  payrollCloseDaysBefore: 1,
  /** Días de gracia antes de avisar que alguien no ha aceptado el aviso de privacidad o el acuerdo. */
  consentGraceDays: 3,
  /** Días sin aceptarse para que una invitación cuente como olvidada. */
  staleInvitationDays: 3,
  /** Minutos después de la entrada oficial sin código del día para avisar. */
  noDailyCodeAfterMin: 30,
  /** Minutos después del cierre oficial para mandar el resumen del día. */
  dailySummaryAfterMin: 60,
  /** Hora del resumen del día en una sede sin horario. */
  dailySummaryDefault: '19:00',
  /** Después de esto, un resumen que no salió (p. ej. la API estaba apagada) ya no se manda. */
  dailySummaryLateMin: 6 * 60,
  /** Días que se miran para los ajustes a mano y los marcajes lejos de la sede. */
  windowDays: 7,
  /** Marcajes manuales más correcciones en la sede en `windowDays` que se consideran inusuales. */
  unusualCorrections: 5,
  /** Marcajes de una persona fuera del radio o sin ubicación en `windowDays`. */
  farMarks: 3,
  /** Fracción del límite del plan desde la que se avisa que está cerca. */
  planNear: 0.9,
} as const;

/** Motivos de revisión que dicen que se marcó lejos de la sede o sin ubicación. */
export const FAR_REASONS: readonly string[] = [
  'entry:no-location',
  'entry:outside-radius',
  'exit:no-location',
  'exit:outside-radius',
];

/** Cómo quedó un día de una persona para contar faltas seguidas. */
export type DayMark = 'absent' | 'present' | 'off' | 'before-start';

/**
 * La racha de faltas que termina en el último día de `days` (ordenados del más antiguo al más reciente).
 * Los descansos y festivos no la cortan ni cuentan; una jornada, una comisión o una justificación la
 * cortan, y también el día antes de que la persona empezara en la sede. null si no llega al umbral.
 */
export function absenceStreak(
  days: readonly { date: string; mark: DayMark }[],
  min: number = SWEEP.absenceStreak,
): { from: string; to: string; count: number } | null {
  let count = 0;
  let from: string | null = null;
  let to: string | null = null;
  for (let i = days.length - 1; i >= 0; i--) {
    const d = days[i]!;
    if (d.mark === 'off') continue;
    if (d.mark !== 'absent') break;
    count++;
    from = d.date;
    to ??= d.date;
  }
  return count >= min && from && to ? { from, to, count } : null;
}

/** ¿Ya toca avisar del cierre de la semana de nómina que termina `weekEnd`? */
export function payrollCloseDue(today: string, weekEnd: string): boolean {
  return today >= addDays(weekEnd, -SWEEP.payrollCloseDaysBefore) && today <= weekEnd;
}

/** ¿Ya pasó el margen desde la entrada oficial sin que se generara el código del día? */
export function noDailyCodeDue(now: Date, today: string, shift: Shift | null, timeZone: string): boolean {
  if (!shift) return false;
  const due = zonedTime(today, shift.start, timeZone).getTime() + SWEEP.noDailyCodeAfterMin * 60_000;
  return now.getTime() >= due && now.getTime() < scheduledEnd(today, shift, timeZone).getTime();
}

/** Cuándo sale el resumen del día `date`: una hora después del cierre, o a las 19:00 sin horario. */
export function dailySummaryAt(date: string, shift: Shift | null, timeZone: string): Date {
  return shift
    ? new Date(scheduledEnd(date, shift, timeZone).getTime() + SWEEP.dailySummaryAfterMin * 60_000)
    : zonedTime(date, SWEEP.dailySummaryDefault, timeZone);
}

/** El día cuyo resumen toca mandar ahora (hoy, o ayer si el turno cruza la medianoche), o null. */
export function dailySummaryDay(
  now: Date,
  today: string,
  shift: Shift | null,
  timeZone: string,
): string | null {
  for (const d of [today, addDays(today, -1)]) {
    const at = dailySummaryAt(d, shift, timeZone).getTime();
    if (now.getTime() >= at && now.getTime() < at + SWEEP.dailySummaryLateMin * 60_000) return d;
  }
  return null;
}

/** Qué tan cerca está del límite del plan. Un límite null o 0 no avisa. */
export function planLevel(used: number, limit: number | null): 'near' | 'reached' | null {
  if (limit === null || limit <= 0) return null;
  if (used >= limit) return 'reached';
  return used >= Math.ceil(limit * SWEEP.planNear) ? 'near' : null;
}

/** Cuenta los elementos por clave. */
export function countBy<T>(items: readonly T[], key: (t: T) => string): Map<string, number> {
  const out = new Map<string, number>();
  for (const t of items) out.set(key(t), (out.get(key(t)) ?? 0) + 1);
  return out;
}
