import { describe, expect, it } from 'vitest';
import { actingLeaderMaxUntil, isActive, untilProblem } from './acting-leader.js';

const TZ = 'America/Mexico_City'; // UTC-6
const at = (iso: string) => new Date(iso);

describe('actingLeaderMaxUntil (ADR 0019)', () => {
  it('sin horario o con turno de día: el fin del día local', () => {
    const now = at('2026-12-03T16:00:00Z'); // 10:00 local
    expect(actingLeaderMaxUntil(now, TZ, null).toISOString()).toBe('2026-12-04T06:00:00.000Z');
    expect(actingLeaderMaxUntil(now, TZ, { start: '08:00', end: '17:00' }).toISOString()).toBe(
      '2026-12-04T06:00:00.000Z',
    );
  });
  it('turno de noche: hasta su cierre del día siguiente', () => {
    const now = at('2026-12-04T03:00:00Z'); // 21:00 local del día 3
    expect(actingLeaderMaxUntil(now, TZ, { start: '20:00', end: '06:00' }).toISOString()).toBe(
      '2026-12-04T12:00:00.000Z',
    );
  });
  it('de madrugada en un turno de noche, el fin del día alcanza', () => {
    const now = at('2026-12-04T08:00:00Z'); // 02:00 local del día 4
    expect(actingLeaderMaxUntil(now, TZ, { start: '20:00', end: '06:00' }).toISOString()).toBe(
      '2026-12-05T12:00:00.000Z',
    );
  });
});

describe('untilProblem', () => {
  const now = at('2026-12-03T16:00:00Z');
  const max = at('2026-12-04T06:00:00Z');
  it('en el pasado o ahora mismo no vale', () => {
    expect(untilProblem(now, now, max)).toBe('past');
    expect(untilProblem(at('2026-12-03T15:00:00Z'), now, max)).toBe('past');
  });
  it('más allá del límite no vale', () => {
    expect(untilProblem(at('2026-12-04T06:00:01Z'), now, max)).toBe('too-long');
  });
  it('dentro del día vale, incluido el límite', () => {
    expect(untilProblem(at('2026-12-03T23:00:00Z'), now, max)).toBeNull();
    expect(untilProblem(max, now, max)).toBeNull();
  });
});

describe('isActive', () => {
  const now = at('2026-12-03T16:00:00Z');
  it('vigente si no se revocó y no ha vencido', () => {
    expect(isActive({ until: at('2026-12-03T20:00:00Z'), revokedAt: null }, now)).toBe(true);
    expect(isActive({ until: now, revokedAt: null }, now)).toBe(false);
    expect(isActive({ until: at('2026-12-03T20:00:00Z'), revokedAt: now }, now)).toBe(false);
  });
});
