import { describe, expect, it } from 'vitest';
import { dayCounts, type HoursEntry, summarizeHours } from './hours.js';

const ordinary = { sunday: false, dayType: 'ordinary' } as const;
const split = (doubleMinutes: number, tripleMinutes = 0, unauthorizedMinutes = 0) => ({
  doubleMinutes,
  tripleMinutes,
  unauthorizedMinutes,
});
const entry = (siteId: string, userId: string, counts: HoursEntry['counts']): HoursEntry => ({
  siteId,
  siteName: `Sede ${siteId}`,
  userId,
  name: `Persona ${userId}`,
  counts,
});

describe('dayCounts', () => {
  it('normales son las trabajadas menos las extra (dobles más triples)', () => {
    expect(dayCounts(600, split(90, 30, 20), ordinary)).toMatchObject({
      records: 1,
      workedMinutes: 600,
      normalMinutes: 480,
      extraMinutes: 120,
      doubleMinutes: 90,
      tripleMinutes: 30,
      unauthorizedMinutes: 20,
    });
  });

  it('sin salida no hay horas ni extra, pero la jornada cuenta', () => {
    expect(dayCounts(null, null, ordinary)).toMatchObject({
      records: 1,
      workedMinutes: 0,
      normalMinutes: 0,
      extraMinutes: 0,
    });
  });

  it('cuenta domingos, descansos y festivos trabajados', () => {
    expect(dayCounts(480, null, { sunday: true, dayType: 'rest' })).toMatchObject({
      sundays: 1,
      restWorked: 1,
      holidaysWorked: 0,
    });
    expect(dayCounts(480, null, { sunday: false, dayType: 'holiday' })).toMatchObject({ holidaysWorked: 1 });
  });
});

describe('summarizeHours', () => {
  it('suma por sede, de la sede con más horas a la de menos, y una persona cuenta una vez en el total', () => {
    const { totals, sites } = summarizeHours(
      [
        entry('a', 'u1', dayCounts(480, null, ordinary)),
        entry('b', 'u1', dayCounts(540, split(60), ordinary)),
        entry('b', 'u2', dayCounts(480, null, ordinary)),
        entry('a', 'u3', { absences: 1 }),
        entry('b', 'u2', { late: 1 }),
      ],
      new Map(),
    );
    expect(sites.map((s) => [s.siteId, s.workedMinutes, s.byPerson.length])).toEqual([
      ['b', 1020, 2],
      ['a', 480, 2],
    ]);
    expect(sites[1]).toMatchObject({ absences: 1, records: 1, byCrew: [] });
    expect(totals).toMatchObject({
      people: 3,
      records: 3,
      workedMinutes: 1500,
      normalMinutes: 1440,
      extraMinutes: 60,
      absences: 1,
      late: 1,
    });
  });

  it('ordena a las personas de más extra a menos', () => {
    const { sites } = summarizeHours(
      [
        entry('a', 'u1', dayCounts(480, null, ordinary)),
        entry('a', 'u2', dayCounts(600, split(120), ordinary)),
        entry('a', 'u3', dayCounts(540, split(60), ordinary)),
      ],
      new Map(),
    );
    expect(sites[0]!.byPerson.map((p) => p.userId)).toEqual(['u2', 'u3', 'u1']);
  });

  it('agrupa por equipo y deja al final a quienes no tienen uno', () => {
    const crewOf = new Map([
      ['a|u1', { id: 'c1', name: 'Turno A' }],
      ['a|u2', { id: 'c2', name: 'Turno B' }],
      ['a|u3', { id: 'c2', name: 'Turno B' }],
    ]);
    const { sites } = summarizeHours(
      [
        entry('a', 'u1', dayCounts(480, null, ordinary)),
        entry('a', 'u2', dayCounts(480, null, ordinary)),
        entry('a', 'u3', dayCounts(480, null, ordinary)),
        entry('a', 'u4', dayCounts(600, null, ordinary)),
        entry('b', 'u5', dayCounts(480, null, ordinary)),
      ],
      crewOf,
    );
    const a = sites.find((s) => s.siteId === 'a')!;
    expect(a.byCrew.map((c) => [c.crewId, c.name, c.people, c.workedMinutes])).toEqual([
      ['c2', 'Turno B', 2, 960],
      ['c1', 'Turno A', 1, 480],
      [null, '', 1, 600],
    ]);
    expect(a.byPerson.find((p) => p.userId === 'u2')?.crewId).toBe('c2');
    expect(sites.find((s) => s.siteId === 'b')!.byCrew).toEqual([]);
  });
});
