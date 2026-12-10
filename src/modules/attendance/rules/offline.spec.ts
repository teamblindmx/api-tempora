import { describe, expect, it } from 'vitest';
import {
  evaluateClock,
  matchOfflineCode,
  offlineCode,
  offlineTimeProblem,
  stepOf,
  type OfflineKey,
} from './offline.js';

const H = 3_600_000;
const at = (iso: string) => new Date(iso);

describe('offlineCode', () => {
  it('es el HOTP de RFC 4226 (vectores de prueba del apéndice D)', () => {
    const secret = Buffer.from('12345678901234567890', 'ascii');
    expect(offlineCode(secret, 0)).toBe('755224');
    expect(offlineCode(secret, 1)).toBe('287082');
    expect(offlineCode(secret, 9)).toBe('520489');
  });

  it('cambia cada 10 minutos', () => {
    expect(stepOf(at('2026-12-10T14:00:00Z'))).toBe(stepOf(at('2026-12-10T14:09:59Z')));
    expect(stepOf(at('2026-12-10T14:10:00Z'))).toBe(stepOf(at('2026-12-10T14:00:00Z')) + 1);
  });
});

describe('matchOfflineCode', () => {
  const key: OfflineKey = {
    id: 'k1',
    secret: Buffer.alloc(32, 7),
    createdAt: at('2026-12-01T00:00:00Z'),
    validUntil: at('2026-12-31T00:00:00Z'),
  };
  const now = at('2026-12-10T14:05:00Z');
  const codeAt = (iso: string) => offlineCode(key.secret, stepOf(at(iso)));

  it('acepta el código del paso de la hora, el anterior y el siguiente', () => {
    expect(matchOfflineCode([key], codeAt('2026-12-10T14:05:00Z'), now)).toBe(key);
    expect(matchOfflineCode([key], codeAt('2026-12-10T13:55:00Z'), now)).toBe(key);
    expect(matchOfflineCode([key], codeAt('2026-12-10T14:15:00Z'), now)).toBe(key);
  });

  it('rechaza un código de hace más de un paso', () => {
    expect(matchOfflineCode([key], codeAt('2026-12-10T13:45:00Z'), now)).toBeNull();
    expect(matchOfflineCode([key], codeAt('2026-12-10T14:25:00Z'), now)).toBeNull();
  });

  it('una llave vencida o de después no sirve', () => {
    const old = { ...key, validUntil: at('2026-12-05T00:00:00Z') };
    expect(matchOfflineCode([old], codeAt('2026-12-10T14:05:00Z'), now)).toBeNull();
    const later = { ...key, createdAt: at('2026-12-11T00:00:00Z') };
    expect(matchOfflineCode([later], codeAt('2026-12-10T14:05:00Z'), now)).toBeNull();
  });

  it('prueba cada llave de la sede (una por líder)', () => {
    const other = { ...key, id: 'k2', secret: Buffer.alloc(32, 9) };
    expect(matchOfflineCode([key, other], offlineCode(other.secret, stepOf(now)), now)).toBe(other);
  });
});

describe('offlineTimeProblem', () => {
  const received = at('2026-12-10T14:00:00Z');
  it('dentro de 72 horas, bien', () => {
    expect(offlineTimeProblem(new Date(received.getTime() - 71 * H), received)).toBeNull();
    expect(offlineTimeProblem(new Date(received.getTime() + 60_000), received)).toBeNull();
  });
  it('más viejo que 72 horas o del futuro, no', () => {
    expect(offlineTimeProblem(new Date(received.getTime() - 73 * H), received)).toBe('too-old');
    expect(offlineTimeProblem(new Date(received.getTime() + 5 * 60_000), received)).toBe('future');
  });
});

describe('evaluateClock', () => {
  const received = at('2026-12-10T15:00:00Z');
  const none = { elapsedMs: null, lastServerAt: null, clockJumped: false };

  it('sin nada con qué comparar: sin verificar', () => {
    expect(evaluateClock(at('2026-12-10T14:00:00Z'), received, none)).toBe('unverified');
  });

  it('el reloj monotónico confirma la hora', () => {
    expect(evaluateClock(at('2026-12-10T14:00:00Z'), received, { ...none, elapsedMs: H })).toBe('ok');
    // El teléfono durmió: el monotónico cuenta menos tiempo. No es motivo de sospecha.
    expect(evaluateClock(at('2026-12-10T14:00:00Z'), received, { ...none, elapsedMs: 10 * 60_000 })).toBe(
      'ok',
    );
  });

  it('una hora más tardía de lo posible (adelantó el reloj para salir más tarde)', () => {
    expect(evaluateClock(at('2026-12-10T14:50:00Z'), received, { ...none, elapsedMs: H })).toBe('mismatch');
  });

  it('antes de la última hora del servidor que vio: atrasó el reloj', () => {
    expect(
      evaluateClock(at('2026-12-10T13:00:00Z'), received, {
        ...none,
        lastServerAt: at('2026-12-10T13:30:00Z'),
      }),
    ).toBe('mismatch');
    expect(
      evaluateClock(at('2026-12-10T14:00:00Z'), received, {
        ...none,
        lastServerAt: at('2026-12-10T13:30:00Z'),
      }),
    ).toBe('ok');
  });

  it('la app vio que la hora del teléfono saltó hacia atrás', () => {
    expect(evaluateClock(at('2026-12-10T14:00:00Z'), received, { ...none, clockJumped: true })).toBe(
      'mismatch',
    );
  });
});
