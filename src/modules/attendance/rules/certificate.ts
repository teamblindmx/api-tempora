/**
 * Constancia del registro de jornada (ADR 0030): folio y bitácora de cambios. Funciones puras; el
 * servicio junta los datos y el PDF los pinta.
 */

const FOLIO_PREFIX = 'TEM-';

/** 123 → "TEM-000123". */
export function folioOf(n: bigint | number): string {
  return `${FOLIO_PREFIX}${n.toString().padStart(6, '0')}`;
}

/** "TEM-000123" (o "tem-123") → 123n; null si no es un folio. */
export function parseFolio(folio: string): bigint | null {
  const m = /^TEM-(\d{1,15})$/i.exec(folio.trim());
  if (!m) return null;
  const n = BigInt(m[1]!);
  return n > 0n ? n : null;
}

/** "HH:MM" en la zona de la sede. */
export function wallTime(d: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('es-MX', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(d);
}

/** "YYYY-MM-DD" de un instante en la zona de la sede. */
export function wallDate(d: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone }).format(d);
}

/** "YYYY-MM-DD" → "DD/MM/YYYY". */
export const dmy = (date: string) => `${date.slice(8, 10)}/${date.slice(5, 7)}/${date.slice(0, 4)}`;

/**
 * Hora de una marca para la constancia: "HH:MM", y si cae en otro día que la jornada (turno de noche o
 * salida pendiente), "HH:MM (DD/MM)".
 */
export function markTime(d: Date, workDate: string, timeZone: string): string {
  const date = wallDate(d, timeZone);
  const time = wallTime(d, timeZone);
  return date === workDate ? time : `${time} (${date.slice(8, 10)}/${date.slice(5, 7)})`;
}

/** "DD/MM/YYYY HH:MM" en la zona dada. */
export function stamp(d: Date, timeZone: string): string {
  return `${dmy(wallDate(d, timeZone))} ${wallTime(d, timeZone)}`;
}

/** Lo que la constancia necesita saber de una marca (entrada o salida) para decir cómo se hizo. */
export interface MarkOrigin {
  source: 'self' | 'manual' | null;
  /** Quién la registró a mano (nombre ya resuelto). */
  by: string | null;
  /** Llegó sin conexión: cuándo llegó al servidor. */
  receivedAt: Date | null;
  clock: 'ok' | 'mismatch' | 'unverified' | null;
  /** Distancia a la sede en metros; null sin ubicación. */
  distanceM: number | null;
  /** Solo en la entrada: con un código de hoy ya vencido (regla 10). */
  codeExpired?: boolean;
}

/** Cómo se registró una marca, en palabras: lo que verá el inspector. */
export function originLabel(o: MarkOrigin, timeZone: string): string {
  if (!o.source) return '';
  if (o.source === 'manual') return `Registró el líder${o.by ? `: ${o.by}` : ''}`;
  const parts = [o.receivedAt ? 'Trabajador, sin conexión' : 'Trabajador, con código'];
  if (o.codeExpired) parts.push('código vencido');
  if (o.receivedAt) {
    parts.push(`llegó ${stamp(o.receivedAt, timeZone)}`);
    if (o.clock === 'mismatch') parts.push('hora del teléfono dudosa');
  }
  parts.push(o.distanceM != null ? `a ${o.distanceM} m` : 'sin ubicación');
  return parts.join(', ');
}

/** Una línea de la bitácora: qué cambió, de qué a qué, quién, cuándo y por qué. */
export interface ChangeEntry {
  workDate: string;
  siteName: string;
  what: string;
  before: string;
  after: string;
  by: string;
  /** Cuándo se hizo el cambio. Null si no se sabe (no debería pasar). */
  at: Date | null;
  reason: string;
  timezone: string;
}

/** Una jornada con lo necesario para su bitácora (tal como está hoy). */
export interface ChangeSource {
  workDate: string;
  siteName: string;
  timezone: string;
  userName: string;
  checkInAt: Date;
  checkOutAt: Date | null;
  checkInSource: 'self' | 'manual';
  checkInBy: string | null;
  checkInComment: string | null;
  checkInReceivedAt: Date | null;
  checkInClock: 'ok' | 'mismatch' | 'unverified' | null;
  checkOutSource: 'self' | 'manual' | null;
  checkOutBy: string | null;
  checkOutComment: string | null;
  checkOutReceivedAt: Date | null;
  checkOutClock: 'ok' | 'mismatch' | 'unverified' | null;
  reviewedAt: Date | null;
  reviewedBy: string | null;
  reviewComment: string | null;
  reviewedReasons: readonly string[];
  /** Cuándo se registraron a mano la entrada y la salida (de la auditoría). */
  manualInAt: Date | null;
  manualOutAt: Date | null;
  corrections: readonly {
    correctedAt: Date;
    correctedBy: string;
    checkInBefore: Date;
    checkInAfter: Date;
    checkOutBefore: Date | null;
    checkOutAfter: Date | null;
    comment: string;
  }[];
}

const CLOCK_LABEL = {
  ok: 'la hora del teléfono cuadra',
  mismatch: 'la hora del teléfono no cuadra',
  unverified: 'sin forma de comprobar la hora del teléfono',
} as const;

/**
 * La bitácora de una jornada: marcas manuales, marcas que llegaron sin conexión, correcciones de hora
 * (con la hora anterior y la nueva) y la revisión del líder. El registro original nunca se pierde: la
 * primera corrección guarda la hora con que se marcó.
 */
export function changeLog(
  r: ChangeSource,
  name: (userId: string | null) => string,
  reviewLabel: (reason: string) => string,
): ChangeEntry[] {
  const tz = r.timezone;
  const base = { workDate: r.workDate, siteName: r.siteName, timezone: tz };
  const t = (d: Date) => markTime(d, r.workDate, tz);
  const out: ChangeEntry[] = [];
  // La hora que se marcó es la anterior a la primera corrección (si la hubo).
  const sorted = r.corrections.toSorted((a, b) => a.correctedAt.getTime() - b.correctedAt.getTime());
  const firstIn = sorted[0]?.checkInBefore ?? r.checkInAt;
  const firstOut = sorted.find((c) => c.checkOutBefore)?.checkOutBefore ?? r.checkOutAt;

  if (r.checkInSource === 'manual') {
    out.push({
      ...base,
      what: 'Entrada registrada por el líder',
      before: 'Sin marca del trabajador',
      after: t(firstIn),
      by: name(r.checkInBy),
      at: r.manualInAt,
      reason: r.checkInComment ?? '',
    });
  } else if (r.checkInReceivedAt) {
    out.push({
      ...base,
      what: 'Entrada sin conexión',
      before: `Hora del teléfono ${t(firstIn)}`,
      after: `Llegó ${stamp(r.checkInReceivedAt, tz)}`,
      by: r.userName,
      at: r.checkInReceivedAt,
      reason: r.checkInClock ? CLOCK_LABEL[r.checkInClock] : '',
    });
  }
  if (r.checkOutSource === 'manual') {
    out.push({
      ...base,
      what: 'Salida registrada por el líder',
      before: 'Sin marca del trabajador',
      after: firstOut ? t(firstOut) : '',
      by: name(r.checkOutBy),
      at: r.manualOutAt,
      reason: r.checkOutComment ?? '',
    });
  } else if (r.checkOutReceivedAt) {
    const out0 = firstOut;
    out.push({
      ...base,
      what: 'Salida sin conexión',
      before: out0 ? `Hora del teléfono ${t(out0)}` : '',
      after: `Llegó ${stamp(r.checkOutReceivedAt, tz)}`,
      by: r.userName,
      at: r.checkOutReceivedAt,
      reason: r.checkOutClock ? CLOCK_LABEL[r.checkOutClock] : '',
    });
  }
  for (const c of sorted) {
    if (c.checkInBefore.getTime() !== c.checkInAfter.getTime()) {
      out.push({
        ...base,
        what: 'Corrección de la entrada',
        before: t(c.checkInBefore),
        after: t(c.checkInAfter),
        by: name(c.correctedBy),
        at: c.correctedAt,
        reason: c.comment,
      });
    }
    if ((c.checkOutBefore?.getTime() ?? null) !== (c.checkOutAfter?.getTime() ?? null)) {
      out.push({
        ...base,
        what: 'Corrección de la salida',
        before: c.checkOutBefore ? t(c.checkOutBefore) : 'Sin salida',
        after: c.checkOutAfter ? t(c.checkOutAfter) : 'Sin salida',
        by: name(c.correctedBy),
        at: c.correctedAt,
        reason: c.comment,
      });
    }
  }
  if (r.reviewedAt) {
    out.push({
      ...base,
      what: 'Revisión del líder',
      before: r.reviewedReasons.map(reviewLabel).join(', '),
      after: 'Revisada',
      by: name(r.reviewedBy),
      at: r.reviewedAt,
      reason: r.reviewComment ?? '',
    });
  }
  return out;
}

/**
 * Cambios hechos después de que el trabajador dio su conformidad, en días que esa conformidad cubre: si
 * hay, la conformidad ya no ampara esos días tal como están.
 */
export function changesAfter(
  entries: readonly ChangeEntry[],
  respondedAt: Date,
  from: string,
  to: string,
): number {
  return entries.filter(
    (e) =>
      e.at && e.at > respondedAt && e.workDate >= from && e.workDate <= to && e.what !== 'Revisión del líder',
  ).length;
}
