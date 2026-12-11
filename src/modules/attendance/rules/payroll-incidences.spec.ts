import { describe, expect, it } from 'vitest';
import { dayInfo } from './calendar.js';
import {
  captureText,
  DEFAULT_PAYROLL_CODES,
  incidencesOf,
  payrollCodesOf,
  type PersonDay,
  totalsOf,
} from './payroll-incidences.js';

const day = (date: string, over: Partial<PersonDay> = {}): PersonDay => ({
  date,
  day: dayInfo(date, [0], null),
  notCounted: false,
  record: null,
  commission: false,
  justifications: [],
  ...over,
});
const worked = (late = false, doubleMinutes = 0, tripleMinutes = 0) => ({ late, doubleMinutes, tripleMinutes });

describe('incidencesOf', () => {
  it('una falta es un día laborable sin jornada ni comisión; justificada si se aprobó', () => {
    expect(
      incidencesOf([
        day('2026-12-07'),
        day('2026-12-08', { justifications: [{ kind: 'absence', status: 'approved' }] }),
        day('2026-12-09', { justifications: [{ kind: 'absence', status: 'pending' }] }),
        day('2026-12-10', { commission: true }),
        day('2026-12-13'), // domingo de descanso
        day('2026-12-11', { notCounted: true }),
      ]),
    ).toEqual([
      { date: '2026-12-07', type: 'absence', value: 1 },
      { date: '2026-12-08', type: 'justifiedAbsence', value: 1 },
      { date: '2026-12-09', type: 'absence', value: 1 },
    ]);
  });

  it('retardo, horas dobles y triples, domingo, descanso y festivo trabajados', () => {
    expect(
      incidencesOf([
        day('2026-12-07', { record: worked(true, 90, 0) }),
        day('2026-12-08', { record: worked(true), justifications: [{ kind: 'late', status: 'approved' }] }),
        day('2026-12-09', { record: worked(false, 180, 45) }),
        day('2026-12-13', { record: worked() }),
        day('2026-12-12', { day: dayInfo('2026-12-12', [6], 'Virgen'), record: worked() }),
      ]),
    ).toEqual([
      { date: '2026-12-07', type: 'late', value: 1 },
      { date: '2026-12-07', type: 'overtimeDouble', value: 1.5 },
      { date: '2026-12-09', type: 'overtimeDouble', value: 3 },
      { date: '2026-12-09', type: 'overtimeTriple', value: 0.75 },
      { date: '2026-12-13', type: 'sundayPremium', value: 1 },
      { date: '2026-12-13', type: 'restWorked', value: 1 },
      { date: '2026-12-12', type: 'holidayWorked', value: 1 },
    ]);
  });

  it('suma por tipo', () => {
    const t = totalsOf([
      { date: 'a', type: 'overtimeDouble', value: 1.5 },
      { date: 'b', type: 'overtimeDouble', value: 0.75 },
      { date: 'c', type: 'absence', value: 1 },
    ]);
    expect(t.get('overtimeDouble')).toBe(2.25);
    expect(t.get('absence')).toBe(1);
  });
});

describe('claves', () => {
  it('las guardadas ganan; las que faltan o vienen vacías valen las de omisión', () => {
    expect(payrollCodesOf({ absence: 'F01', late: ' ', otra: 'X' })).toEqual({
      ...DEFAULT_PAYROLL_CODES,
      absence: 'F01',
    });
    expect(payrollCodesOf(null)).toEqual(DEFAULT_PAYROLL_CODES);
    expect(captureText(2.5, 'HE2')).toBe('2.5HE2');
  });
});
