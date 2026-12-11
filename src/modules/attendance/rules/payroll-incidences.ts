import type { DayInfo } from './calendar.js';

/**
 * Incidencias para el sistema de nómina (ADR 0032): de las jornadas, faltas, comisiones y justificaciones
 * de un periodo salen las incidencias que se capturan en CONTPAQi Nóminas o Aspel NOI. Tempora no calcula
 * dinero (regla 17): manda días y horas con la clave que la compañía usa en su sistema. Funciones puras.
 */

export const INCIDENCE_TYPES = [
  'absence',
  'justifiedAbsence',
  'late',
  'overtimeDouble',
  'overtimeTriple',
  'sundayPremium',
  'restWorked',
  'holidayWorked',
] as const;
export type IncidenceType = (typeof INCIDENCE_TYPES)[number];

/** Claves de cada incidencia en el sistema de nómina. Se cambian en los ajustes de la compañía. */
export type PayrollCodes = Record<IncidenceType, string>;

/**
 * Claves por omisión. No son las de ningún sistema en particular: cada empresa da de alta sus propios
 * tipos de incidencia (CONTPAQi) o conceptos (NOI), así que hay que poner las suyas antes de importar.
 */
export const DEFAULT_PAYROLL_CODES: PayrollCodes = {
  absence: 'FINJ',
  justifiedAbsence: 'FJUS',
  late: 'RET',
  overtimeDouble: 'HE2',
  overtimeTriple: 'HE3',
  sundayPremium: 'PDOM',
  restWorked: 'DDT',
  holidayWorked: 'DFT',
};

export const INCIDENCE_LABEL: Record<IncidenceType, string> = {
  absence: 'Falta injustificada',
  justifiedAbsence: 'Falta justificada',
  late: 'Retardo',
  overtimeDouble: 'Horas extra dobles',
  overtimeTriple: 'Horas extra triples',
  sundayPremium: 'Prima dominical (domingo trabajado)',
  restWorked: 'Descanso trabajado',
  holidayWorked: 'Festivo trabajado',
};

/** Unidad de la incidencia: días u horas. */
export const INCIDENCE_UNIT: Record<IncidenceType, 'days' | 'hours'> = {
  absence: 'days',
  justifiedAbsence: 'days',
  late: 'days',
  overtimeDouble: 'hours',
  overtimeTriple: 'hours',
  sundayPremium: 'days',
  restWorked: 'days',
  holidayWorked: 'days',
};

/** Las claves guardadas, con las de omisión donde falte alguna. */
export function payrollCodesOf(saved: unknown): PayrollCodes {
  const out = { ...DEFAULT_PAYROLL_CODES };
  if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
    for (const [k, v] of Object.entries(saved)) {
      const t = INCIDENCE_TYPES.find((x) => x === k);
      if (t && typeof v === 'string' && v.trim()) out[t] = v.trim();
    }
  }
  return out;
}

/** Un día de una persona, ya con todo lo que se sabe de él. */
export interface PersonDay {
  date: string;
  day: DayInfo;
  /** Aún no estaba en la sede, o el día no ha terminado: no cuenta. */
  notCounted: boolean;
  record: {
    late: boolean;
    doubleMinutes: number;
    tripleMinutes: number;
  } | null;
  /** Tuvo una comisión vigente ese día (cuenta como asistencia). */
  commission: boolean;
  /** Justificaciones del día: tipo y estado. */
  justifications: readonly { kind: string; status: string }[];
}

export interface Incidence {
  date: string;
  type: IncidenceType;
  /** Días (1) u horas con dos decimales. */
  value: number;
}

const hours = (minutes: number) => Math.round((minutes / 60) * 100) / 100;
const approved = (d: PersonDay, kind: string) =>
  d.justifications.some((j) => j.kind === kind && j.status === 'approved');

/**
 * Las incidencias de una persona en sus días:
 * - Falta: día laborable sin jornada ni comisión. Justificada si su justificación de falta está aprobada.
 * - Retardo: si no lo excusa una comisión ni una justificación de retardo aprobada.
 * - Horas extra dobles y triples del día (regla 15), en horas.
 * - Domingo trabajado (prima dominical), descanso trabajado y festivo trabajado: un día cada uno.
 */
export function incidencesOf(days: readonly PersonDay[]): Incidence[] {
  const out: Incidence[] = [];
  for (const d of days) {
    if (!d.record) {
      if (d.notCounted || !d.day.workday || d.commission) continue;
      out.push({ date: d.date, type: approved(d, 'absence') ? 'justifiedAbsence' : 'absence', value: 1 });
      continue;
    }
    const r = d.record;
    if (r.late && !approved(d, 'late')) out.push({ date: d.date, type: 'late', value: 1 });
    if (r.doubleMinutes > 0)
      out.push({ date: d.date, type: 'overtimeDouble', value: hours(r.doubleMinutes) });
    if (r.tripleMinutes > 0)
      out.push({ date: d.date, type: 'overtimeTriple', value: hours(r.tripleMinutes) });
    if (d.day.sunday) out.push({ date: d.date, type: 'sundayPremium', value: 1 });
    if (d.day.dayType === 'rest') out.push({ date: d.date, type: 'restWorked', value: 1 });
    if (d.day.dayType === 'holiday') out.push({ date: d.date, type: 'holidayWorked', value: 1 });
  }
  return out;
}

/** Total por tipo de incidencia (horas con dos decimales). */
export function totalsOf(incidences: readonly Incidence[]): Map<IncidenceType, number> {
  const out = new Map<IncidenceType, number>();
  for (const i of incidences) out.set(i.type, Math.round(((out.get(i.type) ?? 0) + i.value) * 100) / 100);
  return out;
}

/** "1FINJ", "2.5HE2": como se escribe una incidencia en la hoja de días y horas de CONTPAQi. */
export const captureText = (value: number, code: string) => `${value}${code}`;
