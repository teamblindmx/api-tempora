import { describe, expect, it } from 'vitest';
import { commissionMinutes, coversExit, excusesLateness } from './commission.js';

const at = (iso: string) => new Date(iso);
// Turno de 08:00 a 17:00 en la Ciudad de México (UTC-6).
const start = at('2026-12-03T14:00:00Z');
const end = at('2026-12-03T23:00:00Z');

describe('excusesLateness (regla 11)', () => {
  it('una comisión desde el inicio del turno excusa llegar tarde', () => {
    const c = { startsAt: at('2026-12-03T14:00:00Z'), endsAt: at('2026-12-03T17:00:00Z') };
    expect(excusesLateness(c, at('2026-12-03T17:20:00Z'), start, 10)).toBe(true);
  });
  it('vale hasta el final de la tolerancia, no después', () => {
    expect(
      excusesLateness(
        { startsAt: at('2026-12-03T14:10:00Z'), endsAt: null },
        at('2026-12-03T16:00:00Z'),
        start,
        10,
      ),
    ).toBe(true);
    expect(
      excusesLateness(
        { startsAt: at('2026-12-03T14:11:00Z'), endsAt: null },
        at('2026-12-03T16:00:00Z'),
        start,
        10,
      ),
    ).toBe(false);
  });
  it('sin horario, si empezó antes de la entrada', () => {
    const c = { startsAt: at('2026-12-03T15:00:00Z'), endsAt: null };
    expect(excusesLateness(c, at('2026-12-03T16:00:00Z'), null, 10)).toBe(true);
    expect(excusesLateness(c, at('2026-12-03T14:30:00Z'), null, 10)).toBe(false);
  });
});

describe('coversExit', () => {
  it('sin fin, cubre cualquier salida después de empezar', () => {
    const c = { startsAt: at('2026-12-03T19:00:00Z'), endsAt: null };
    expect(coversExit(c, at('2026-12-03T19:05:00Z'), end)).toBe(true);
    expect(coversExit(c, at('2026-12-03T18:00:00Z'), end)).toBe(false);
  });
  it('con fin, solo si llega hasta que se habilita la salida normal (30 minutos antes del cierre)', () => {
    expect(
      coversExit(
        { startsAt: at('2026-12-03T19:00:00Z'), endsAt: at('2026-12-03T22:30:00Z') },
        at('2026-12-03T19:05:00Z'),
        end,
      ),
    ).toBe(true);
    expect(
      coversExit(
        { startsAt: at('2026-12-03T19:00:00Z'), endsAt: at('2026-12-03T21:00:00Z') },
        at('2026-12-03T19:05:00Z'),
        end,
      ),
    ).toBe(false);
  });
});

describe('commissionMinutes', () => {
  it('hasta el fin o hasta el cierre del turno', () => {
    expect(
      commissionMinutes({ startsAt: at('2026-12-03T19:00:00Z'), endsAt: at('2026-12-03T20:30:00Z') }, end),
    ).toBe(90);
    expect(commissionMinutes({ startsAt: at('2026-12-03T19:00:00Z'), endsAt: null }, end)).toBe(240);
    expect(commissionMinutes({ startsAt: at('2026-12-03T19:00:00Z'), endsAt: null }, null)).toBeNull();
  });
});
