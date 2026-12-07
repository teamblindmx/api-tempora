import { describe, expect, it } from 'vitest';
import {
  authorizedEnd,
  doubleLimit,
  overtimeMinutes,
  payrollWeekStart,
  splitWeeklyOvertime,
} from './overtime.js';

const h = (hours: number) => hours * 60;

describe('splitWeeklyOvertime (en minutos)', () => {
  it('hasta 3 horas al día son dobles', () => {
    expect(splitWeeklyOvertime([h(2), h(3)])).toEqual([
      { double: h(2), triple: 0 },
      { double: h(3), triple: 0 },
    ]);
  });
  it('más de 3 horas en un día pasan a triples', () => {
    expect(splitWeeklyOvertime([270])).toEqual([{ double: h(3), triple: 90 }]);
  });
  it('después de 9 horas dobles en la semana, todo es triple', () => {
    expect(splitWeeklyOvertime([h(3), h(3), h(3), h(2)])).toEqual([
      { double: h(3), triple: 0 },
      { double: h(3), triple: 0 },
      { double: h(3), triple: 0 },
      { double: 0, triple: h(2) },
    ]);
    expect(splitWeeklyOvertime([h(3), h(3), h(2), h(3)])[3]).toEqual({ double: h(1), triple: h(2) });
  });
  it('rechaza minutos negativos o con fracción', () => {
    expect(() => splitWeeklyOvertime([-1])).toThrow(RangeError);
    expect(() => splitWeeklyOvertime([1.5])).toThrow(RangeError);
  });
});

describe('payrollWeekStart', () => {
  it('lunes por omisión: el jueves 3 de diciembre de 2026 es de la semana del lunes 30 de noviembre', () => {
    expect(payrollWeekStart('2026-12-03', 1)).toBe('2026-11-30');
    expect(payrollWeekStart('2026-11-30', 1)).toBe('2026-11-30');
    expect(payrollWeekStart('2026-12-06', 1)).toBe('2026-11-30');
  });
  it('acepta otro inicio (jueves) y el domingo', () => {
    expect(payrollWeekStart('2026-12-02', 4)).toBe('2026-11-26');
    expect(payrollWeekStart('2026-12-03', 4)).toBe('2026-12-03');
    expect(payrollWeekStart('2026-12-05', 0)).toBe('2026-11-29');
  });
  it('rechaza un día fuera de 0 a 6', () => {
    expect(() => payrollWeekStart('2026-12-03', 7)).toThrow(RangeError);
  });
});

describe('doubleLimit', () => {
  it('ok, cerca del tope (quedan 60 minutos o menos) y tope alcanzado', () => {
    expect(doubleLimit(h(7), 0)).toBe('ok');
    expect(doubleLimit(h(8), 0)).toBe('near');
    expect(doubleLimit(h(9), 0)).toBe('reached');
    expect(doubleLimit(h(3), 30)).toBe('reached');
  });
});

const at = (iso: string) => new Date(iso);

describe('overtimeMinutes (regla 9)', () => {
  const end = new Date('2026-12-01T23:00:00Z');

  it('sin autorización, todo lo posterior al cierre es tiempo no autorizado', () => {
    expect(overtimeMinutes(end, at('2026-12-02T00:30:00Z'), null)).toEqual({
      extraMinutes: 90,
      authorizedMinutes: 0,
      unauthorizedMinutes: 90,
    });
    expect(overtimeMinutes(end, at('2026-12-01T22:00:00Z'), null).extraMinutes).toBe(0);
  });

  it('autorizada hasta una hora: lo que pasa de esa hora no está autorizado', () => {
    const auth = { until: at('2026-12-02T01:00:00Z'), closedAt: null };
    expect(overtimeMinutes(end, at('2026-12-02T00:30:00Z'), auth)).toMatchObject({
      authorizedMinutes: 90,
      unauthorizedMinutes: 0,
    });
    expect(overtimeMinutes(end, at('2026-12-02T02:00:00Z'), auth)).toMatchObject({
      authorizedMinutes: 120,
      unauthorizedMinutes: 60,
    });
  });

  it('jornada abierta: todo autorizado hasta que el líder la cierra', () => {
    expect(overtimeMinutes(end, at('2026-12-02T03:00:00Z'), { until: null, closedAt: null })).toMatchObject({
      authorizedMinutes: 240,
      unauthorizedMinutes: 0,
    });
    const closed = { until: null, closedAt: at('2026-12-02T01:00:00Z') };
    expect(overtimeMinutes(end, at('2026-12-02T03:00:00Z'), closed)).toMatchObject({
      authorizedMinutes: 120,
      unauthorizedMinutes: 120,
    });
  });

  it('cerrar antes de `until` corta la autorización', () => {
    const auth = { until: at('2026-12-02T03:00:00Z'), closedAt: at('2026-12-01T23:30:00Z') };
    expect(authorizedEnd(auth)).toEqual(at('2026-12-01T23:30:00Z'));
    expect(overtimeMinutes(end, at('2026-12-02T01:00:00Z'), auth)).toMatchObject({
      authorizedMinutes: 30,
      unauthorizedMinutes: 90,
    });
  });
});
