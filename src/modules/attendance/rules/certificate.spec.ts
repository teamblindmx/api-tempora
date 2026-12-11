import { describe, expect, it } from 'vitest';
import {
  type ChangeSource,
  changeLog,
  changesAfter,
  folioOf,
  markTime,
  originLabel,
  parseFolio,
} from './certificate.js';

const TZ = 'America/Mexico_City';
const at = (iso: string) => new Date(iso);
const names: Record<string, string> = { lider: 'Laura Líder', rh: 'Raúl RH' };
const name = (id: string | null) => (id ? (names[id] ?? id) : '');

const source = (extra: Partial<ChangeSource> = {}): ChangeSource => ({
  workDate: '2026-12-08',
  siteName: 'Guadalajara',
  timezone: TZ,
  userName: 'Ana',
  checkInAt: at('2026-12-08T14:05:00Z'),
  checkOutAt: at('2026-12-08T23:00:00Z'),
  checkInSource: 'self',
  checkInBy: null,
  checkInComment: null,
  checkInReceivedAt: null,
  checkInClock: null,
  checkOutSource: 'self',
  checkOutBy: null,
  checkOutComment: null,
  checkOutReceivedAt: null,
  checkOutClock: null,
  reviewedAt: null,
  reviewedBy: null,
  reviewComment: null,
  reviewedReasons: [],
  manualInAt: null,
  manualOutAt: null,
  corrections: [],
  ...extra,
});

describe('folio', () => {
  it('ida y vuelta, con ceros a la izquierda', () => {
    expect(folioOf(123n)).toBe('TEM-000123');
    expect(folioOf(1234567)).toBe('TEM-1234567');
    expect(parseFolio('TEM-000123')).toBe(123n);
    expect(parseFolio(' tem-5 ')).toBe(5n);
    expect(parseFolio('TEM-0')).toBeNull();
    expect(parseFolio('123')).toBeNull();
    expect(parseFolio('TEM-12a')).toBeNull();
  });
});

describe('markTime y originLabel', () => {
  it('pone la fecha cuando la marca cae en otro día que la jornada', () => {
    expect(markTime(at('2026-12-08T14:05:00Z'), '2026-12-08', TZ)).toBe('08:05');
    expect(markTime(at('2026-12-09T07:30:00Z'), '2026-12-08', TZ)).toBe('01:30 (09/12)');
  });

  it('dice cómo se marcó: con código, sin conexión, a mano', () => {
    const base = { by: null, receivedAt: null, clock: null, distanceM: 24 } as const;
    expect(originLabel({ ...base, source: 'self' }, TZ)).toBe('Trabajador, con código, a 24 m');
    expect(originLabel({ ...base, source: 'self', distanceM: null, codeExpired: true }, TZ)).toBe(
      'Trabajador, con código, código vencido, sin ubicación',
    );
    expect(
      originLabel({ ...base, source: 'self', receivedAt: at('2026-12-08T18:00:00Z'), clock: 'mismatch' }, TZ),
    ).toBe('Trabajador, sin conexión, llegó 08/12/2026 12:00, hora del teléfono dudosa, a 24 m');
    expect(originLabel({ ...base, source: 'manual', by: 'Laura' }, TZ)).toBe('Registró el líder: Laura');
    expect(originLabel({ ...base, source: null }, TZ)).toBe('');
  });
});

describe('changeLog', () => {
  it('una jornada marcada en línea y sin cambios no tiene bitácora', () => {
    expect(changeLog(source(), name, (x) => x)).toEqual([]);
  });

  it('marca del líder, corrección con la hora original y revisión', () => {
    const log = changeLog(
      source({
        checkInSource: 'manual',
        checkInBy: 'lider',
        checkInComment: 'Sin teléfono',
        manualInAt: at('2026-12-08T15:00:00Z'),
        checkInAt: at('2026-12-08T14:00:00Z'),
        reviewedAt: at('2026-12-09T16:00:00Z'),
        reviewedBy: 'lider',
        reviewedReasons: ['exit:off-schedule'],
        corrections: [
          {
            correctedAt: at('2026-12-09T15:00:00Z'),
            correctedBy: 'rh',
            checkInBefore: at('2026-12-08T14:20:00Z'),
            checkInAfter: at('2026-12-08T14:00:00Z'),
            checkOutBefore: at('2026-12-08T23:00:00Z'),
            checkOutAfter: at('2026-12-08T23:00:00Z'),
            comment: 'Llegó a las 8',
          },
        ],
      }),
      name,
      (x) => (x === 'exit:off-schedule' ? 'Salida fuera de horario' : x),
    );
    expect(log.map((e) => [e.what, e.before, e.after, e.by, e.reason])).toEqual([
      ['Entrada registrada por el líder', 'Sin marca del trabajador', '08:20', 'Laura Líder', 'Sin teléfono'],
      ['Corrección de la entrada', '08:20', '08:00', 'Raúl RH', 'Llegó a las 8'],
      ['Revisión del líder', 'Salida fuera de horario', 'Revisada', 'Laura Líder', ''],
    ]);
  });

  it('marcas sin conexión dicen la hora del teléfono y cuándo llegaron', () => {
    const log = changeLog(
      source({
        checkInReceivedAt: at('2026-12-08T16:00:00Z'),
        checkInClock: 'ok',
        checkOutReceivedAt: at('2026-12-09T01:00:00Z'),
        checkOutClock: 'mismatch',
      }),
      name,
      (x) => x,
    );
    expect(log.map((e) => [e.what, e.before, e.after, e.by])).toEqual([
      ['Entrada sin conexión', 'Hora del teléfono 08:05', 'Llegó 08/12/2026 10:00', 'Ana'],
      ['Salida sin conexión', 'Hora del teléfono 17:00', 'Llegó 08/12/2026 19:00', 'Ana'],
    ]);
    expect(log[1]!.reason).toBe('la hora del teléfono no cuadra');
  });

  it('changesAfter cuenta solo cambios posteriores en los días que cubre la conformidad', () => {
    const log = changeLog(
      source({
        corrections: [
          {
            correctedAt: at('2026-12-10T15:00:00Z'),
            correctedBy: 'rh',
            checkInBefore: at('2026-12-08T14:20:00Z'),
            checkInAfter: at('2026-12-08T14:05:00Z'),
            checkOutBefore: null,
            checkOutAfter: at('2026-12-08T23:00:00Z'),
            comment: 'Ajuste',
          },
        ],
      }),
      name,
      (x) => x,
    );
    expect(log).toHaveLength(2);
    expect(changesAfter(log, at('2026-12-10T14:00:00Z'), '2026-12-01', '2026-12-10')).toBe(2);
    expect(changesAfter(log, at('2026-12-10T16:00:00Z'), '2026-12-01', '2026-12-10')).toBe(0);
    expect(changesAfter(log, at('2026-12-10T14:00:00Z'), '2026-12-09', '2026-12-10')).toBe(0);
  });
});
