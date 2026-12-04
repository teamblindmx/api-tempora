import { addDays } from './workday.js';

/**
 * Justificaciones (regla 12, ADR 0014 y 0019): la escribe el trabajador o el líder por él; la otra
 * parte la confirma o la rechaza; si el trabajador no está de acuerdo, la disputa y decide Recursos
 * Humanos. Una justificación no borra el retardo: lo explica.
 */

export const JUSTIFICATION_KINDS = ['late', 'early-exit', 'absence'] as const;
export const JUSTIFICATION_STATUSES = ['pending', 'approved', 'rejected', 'disputed'] as const;
export type JustificationKind = (typeof JUSTIFICATION_KINDS)[number];
export type JustificationStatus = (typeof JUSTIFICATION_STATUSES)[number];

/** Lo que viene de la columna de texto (la base ya lo restringe con CHECK). */
export function asKind(s: string): JustificationKind {
  const k = JUSTIFICATION_KINDS.find((x) => x === s);
  if (!k) throw new RangeError(`Tipo de justificación desconocido: ${s}`);
  return k;
}
export function asStatus(s: string): JustificationStatus {
  const k = JUSTIFICATION_STATUSES.find((x) => x === s);
  if (!k) throw new RangeError(`Estado de justificación desconocido: ${s}`);
  return k;
}

/** Días hacia atrás que se pueden justificar (una quincena y algo). */
export const JUSTIFICATION_MAX_DAYS_BACK = 31;

export type JustificationProblem =
  'future' | 'too-old' | 'not-late' | 'not-early-exit' | 'has-record' | 'no-record' | 'not-workday';

export interface JustificationInput {
  kind: JustificationKind;
  workDate: string;
  today: string;
  /** La jornada de ese día, si existe. */
  record: { late: boolean; checkOutKind: string | null } | null;
  /** ¿Era día laborable? Una falta en un descanso o festivo no se justifica. */
  workday: boolean;
}

/** ¿Tiene sentido esta justificación? null si sí. */
export function justificationProblem(input: JustificationInput): JustificationProblem | null {
  if (input.workDate > input.today) return 'future';
  if (input.workDate < addDays(input.today, -JUSTIFICATION_MAX_DAYS_BACK)) return 'too-old';
  switch (input.kind) {
    case 'late':
      if (!input.record) return 'no-record';
      return input.record.late ? null : 'not-late';
    case 'early-exit':
      if (!input.record) return 'no-record';
      return input.record.checkOutKind === 'early' ? null : 'not-early-exit';
    case 'absence':
    default:
      if (input.record) return 'has-record';
      // Una falta es de un día que ya pasó: hoy todavía puede llegar.
      if (input.workDate === input.today) return 'future';
      return input.workday ? null : 'not-workday';
  }
}

/** Días que tiene el trabajador para disputar, desde que el líder la escribió o la rechazó. */
export const DISPUTE_MAX_DAYS = 7;
const DAY = 86_400_000;

export interface JustificationParties {
  status: JustificationStatus;
  userId: string;
  submittedBy: string;
  submittedAt: Date;
  resolvedBy: string | null;
  resolvedAt: Date | null;
}

/** ¿La escribió el trabajador o el líder por él? */
export const authorOf = (j: Pick<JustificationParties, 'userId' | 'submittedBy'>): 'worker' | 'leader' =>
  j.submittedBy === j.userId ? 'worker' : 'leader';

export type DisputeProblem = 'not-yours' | 'not-disputable' | 'too-late';

/**
 * ¿Puede `actorId` disputarla ahora? Solo el trabajador, y solo si la escribió el líder y está
 * pendiente, o si la escribió él y el líder la rechazó; dentro de DISPUTE_MAX_DAYS.
 */
export function disputeProblem(j: JustificationParties, actorId: string, now: Date): DisputeProblem | null {
  if (actorId !== j.userId) return 'not-yours';
  const author = authorOf(j);
  const since =
    author === 'leader' && j.status === 'pending'
      ? j.submittedAt
      : author === 'worker' && j.status === 'rejected' && j.resolvedAt
        ? j.resolvedAt
        : null;
  if (!since) return 'not-disputable';
  return now.getTime() - since.getTime() > DISPUTE_MAX_DAYS * DAY ? 'too-late' : null;
}

/** ¿Puede `actorId` decidirla como Recursos Humanos? No si es parte (el trabajador, quien la escribió o la resolvió). */
export function isParty(j: JustificationParties, actorId: string): boolean {
  return actorId === j.userId || actorId === j.submittedBy || actorId === j.resolvedBy;
}
