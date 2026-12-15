import type { DayInfo } from './calendar.js';

/**
 * Concentrado de horas del periodo (apartado Horas del gestor): lo trabajado, lo normal y lo extra, con las
 * faltas, los retardos y los días especiales, sumado por sede, por equipo y por persona. Solo días y horas,
 * nunca dinero (regla 17). Normales = trabajadas menos extra (las que pasan del cierre oficial del turno).
 */

/** Lo que se suma; los minutos son enteros. */
export interface HoursCounts {
  /** Jornadas con entrada. */
  records: number;
  workedMinutes: number;
  normalMinutes: number;
  /** Después del cierre oficial, autorizadas o no; dobles + triples. */
  extraMinutes: number;
  doubleMinutes: number;
  tripleMinutes: number;
  unauthorizedMinutes: number;
  absences: number;
  justifiedAbsences: number;
  /** Retardos sin justificación aprobada. */
  late: number;
  sundays: number;
  restWorked: number;
  holidaysWorked: number;
  commissionMinutes: number;
}

export const HOURS_FIELDS = [
  'records',
  'workedMinutes',
  'normalMinutes',
  'extraMinutes',
  'doubleMinutes',
  'tripleMinutes',
  'unauthorizedMinutes',
  'absences',
  'justifiedAbsences',
  'late',
  'sundays',
  'restWorked',
  'holidaysWorked',
  'commissionMinutes',
] as const satisfies readonly (keyof HoursCounts)[];

/** Algo que suma a una persona en una sede: una jornada, una falta, un retardo o una comisión. */
export interface HoursEntry {
  siteId: string;
  siteName: string;
  userId: string;
  name: string;
  counts: Partial<HoursCounts>;
}

/** Lo que suma una jornada: trabajadas, extra separadas en dobles y triples, y el tipo de día. */
export function dayCounts(
  workedMinutes: number | null,
  split: { doubleMinutes: number; tripleMinutes: number; unauthorizedMinutes: number } | null,
  day: Pick<DayInfo, 'sunday' | 'dayType'>,
): Partial<HoursCounts> {
  const worked = workedMinutes ?? 0;
  const extra = split ? split.doubleMinutes + split.tripleMinutes : 0;
  return {
    records: 1,
    workedMinutes: worked,
    normalMinutes: Math.max(0, worked - extra),
    extraMinutes: extra,
    doubleMinutes: split?.doubleMinutes ?? 0,
    tripleMinutes: split?.tripleMinutes ?? 0,
    unauthorizedMinutes: split?.unauthorizedMinutes ?? 0,
    sundays: day.sunday ? 1 : 0,
    restWorked: day.dayType === 'rest' ? 1 : 0,
    holidaysWorked: day.dayType === 'holiday' ? 1 : 0,
  };
}

export type HoursTotals = HoursCounts & { people: number };
export interface PersonHours extends HoursCounts {
  userId: string;
  name: string;
  /** Su equipo en la sede; null si no está en uno. */
  crewId: string | null;
}
export interface CrewHours extends HoursTotals {
  /** null: quienes no están en ningún equipo de la sede. */
  crewId: string | null;
  name: string;
}
export interface SiteHours extends HoursTotals {
  siteId: string;
  siteName: string;
  /** Vacío si la sede no usa equipos. */
  byCrew: CrewHours[];
  /** De más horas extra a menos. */
  byPerson: PersonHours[];
}

const zero = (): HoursCounts => Object.fromEntries(HOURS_FIELDS.map((f) => [f, 0])) as unknown as HoursCounts;
const add = (to: HoursCounts, c: Partial<HoursCounts>) => {
  for (const f of HOURS_FIELDS) to[f] += c[f] ?? 0;
};
const totalOf = (people: readonly HoursCounts[]): HoursTotals => {
  const t = { ...zero(), people: people.length };
  for (const p of people) add(t, p);
  return t;
};
const byWorked = (a: HoursTotals, b: HoursTotals) => b.workedMinutes - a.workedMinutes;

/**
 * Suma todo por sede, equipo y persona. `crewOf` da el equipo de cada persona en una sede
 * (`siteId|userId`). Sedes y equipos van de más horas a menos; las personas, de más extra a menos.
 */
export function summarizeHours(
  entries: readonly HoursEntry[],
  crewOf: ReadonlyMap<string, { id: string; name: string }>,
): { totals: HoursTotals; sites: SiteHours[] } {
  const sites = new Map<string, { siteName: string; people: Map<string, PersonHours> }>();
  for (const e of entries) {
    const site = sites.get(e.siteId) ?? { siteName: e.siteName, people: new Map() };
    sites.set(e.siteId, site);
    const person = site.people.get(e.userId) ?? {
      ...zero(),
      userId: e.userId,
      name: e.name,
      crewId: crewOf.get(`${e.siteId}|${e.userId}`)?.id ?? null,
    };
    site.people.set(e.userId, person);
    add(person, e.counts);
  }

  const out: SiteHours[] = [...sites].map(([siteId, s]) => {
    const people = [...s.people.values()].toSorted(
      (a, b) =>
        b.extraMinutes - a.extraMinutes ||
        b.workedMinutes - a.workedMinutes ||
        a.name.localeCompare(b.name, 'es'),
    );
    const crewNames = new Map<string, string>();
    for (const p of people) {
      const c = p.crewId ? crewOf.get(`${siteId}|${p.userId}`) : undefined;
      if (c) crewNames.set(c.id, c.name);
    }
    const crews: CrewHours[] =
      crewNames.size === 0
        ? []
        : [...crewNames, [null, ''] as const]
            .map(([crewId, name]) => ({
              crewId,
              name,
              ...totalOf(people.filter((p) => p.crewId === crewId)),
            }))
            .filter((c) => c.people > 0)
            .toSorted(
              (a, b) =>
                Number(a.crewId === null) - Number(b.crewId === null) ||
                byWorked(a, b) ||
                a.name.localeCompare(b.name, 'es'),
            );
    return { siteId, siteName: s.siteName, ...totalOf(people), byCrew: crews, byPerson: people };
  });
  out.sort((a, b) => byWorked(a, b) || a.siteName.localeCompare(b.siteName, 'es'));

  // Una persona en dos sedes cuenta una vez en el total.
  const totals = { ...zero(), people: new Set(out.flatMap((s) => s.byPerson.map((p) => p.userId))).size };
  for (const s of out) add(totals, s);
  return { totals, sites: out };
}
