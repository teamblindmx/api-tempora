import { describe, expect, it } from 'vitest';
import {
  absenceStreak,
  countBy,
  dailySummaryDay,
  noDailyCodeDue,
  payrollCloseDue,
  planLevel,
} from './notice-sweep.js';

const TZ = 'America/Mexico_City'; // UTC-6, sin horario de verano
const shift = { start: '09:00', end: '18:00' };
const at = (iso: string) => new Date(iso);

const d = (date: string, mark: 'absent' | 'present' | 'off' | 'before-start') => ({ date, mark });

describe('absenceStreak', () => {
  it('cuenta las faltas que terminan en el último día; los descansos no la cortan', () => {
    expect(
      absenceStreak([
        d('2026-12-03', 'present'),
        d('2026-12-04', 'absent'),
        d('2026-12-05', 'off'),
        d('2026-12-06', 'off'),
        d('2026-12-07', 'absent'),
        d('2026-12-08', 'absent'),
      ]),
    ).toEqual({ from: '2026-12-04', to: '2026-12-08', count: 3 });
  });

  it('no avisa con menos de 3, ni si el último día trabajó', () => {
    expect(absenceStreak([d('2026-12-07', 'absent'), d('2026-12-08', 'absent')])).toBeNull();
    expect(
      absenceStreak([
        d('2026-12-05', 'absent'),
        d('2026-12-06', 'absent'),
        d('2026-12-07', 'absent'),
        d('2026-12-08', 'present'),
      ]),
    ).toBeNull();
  });

  it('antes de empezar en la sede no es falta', () => {
    expect(
      absenceStreak([d('2026-12-05', 'before-start'), d('2026-12-07', 'absent'), d('2026-12-08', 'absent')]),
    ).toBeNull();
  });
});

describe('payrollCloseDue', () => {
  it('avisa los dos últimos días de la semana de nómina', () => {
    expect(payrollCloseDue('2026-12-11', '2026-12-13')).toBe(false);
    expect(payrollCloseDue('2026-12-12', '2026-12-13')).toBe(true);
    expect(payrollCloseDue('2026-12-13', '2026-12-13')).toBe(true);
    expect(payrollCloseDue('2026-12-14', '2026-12-13')).toBe(false);
  });
});

describe('noDailyCodeDue', () => {
  it('desde 30 minutos después de la entrada y hasta el cierre', () => {
    expect(noDailyCodeDue(at('2026-12-10T15:29:00Z'), '2026-12-10', shift, TZ)).toBe(false);
    expect(noDailyCodeDue(at('2026-12-10T15:30:00Z'), '2026-12-10', shift, TZ)).toBe(true);
    expect(noDailyCodeDue(at('2026-12-11T00:00:00Z'), '2026-12-10', shift, TZ)).toBe(false);
  });

  it('sin horario no avisa', () => {
    expect(noDailyCodeDue(at('2026-12-10T18:00:00Z'), '2026-12-10', null, TZ)).toBe(false);
  });
});

describe('dailySummaryDay', () => {
  it('una hora después del cierre, y no más de 6 horas tarde', () => {
    expect(dailySummaryDay(at('2026-12-11T00:59:00Z'), '2026-12-10', shift, TZ)).toBeNull();
    expect(dailySummaryDay(at('2026-12-11T01:00:00Z'), '2026-12-10', shift, TZ)).toBe('2026-12-10');
    expect(dailySummaryDay(at('2026-12-11T07:30:00Z'), '2026-12-11', shift, TZ)).toBeNull();
  });

  it('sin horario, a las 19:00', () => {
    expect(dailySummaryDay(at('2026-12-11T01:00:00Z'), '2026-12-10', null, TZ)).toBe('2026-12-10');
    expect(dailySummaryDay(at('2026-12-11T00:59:00Z'), '2026-12-10', null, TZ)).toBeNull();
  });

  it('un turno que cruza la medianoche se resume al día siguiente', () => {
    const night = { start: '22:00', end: '06:00' };
    expect(dailySummaryDay(at('2026-12-11T13:00:00Z'), '2026-12-11', night, TZ)).toBe('2026-12-10');
  });
});

describe('planLevel', () => {
  it('cerca desde el 90 %, alcanzado al llegar', () => {
    expect(planLevel(13, 15)).toBeNull();
    expect(planLevel(14, 15)).toBe('near');
    expect(planLevel(15, 15)).toBe('reached');
    expect(planLevel(16, 15)).toBe('reached');
    expect(planLevel(1, 1)).toBe('reached');
  });

  it('sin límite no avisa', () => {
    expect(planLevel(500, null)).toBeNull();
  });
});

describe('countBy', () => {
  it('cuenta por clave', () => {
    expect([...countBy(['a', 'b', 'a'], (x) => x)]).toEqual([
      ['a', 2],
      ['b', 1],
    ]);
  });
});
