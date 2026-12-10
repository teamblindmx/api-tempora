import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ThrottlerStorage } from '@nestjs/throttler';
import { Clock } from '../src/common/clock.js';
import { offlineCode, stepOf } from '../src/modules/attendance/rules/offline.js';
import {
  acceptPrivacy,
  as,
  createTenants,
  startApp,
  type Tenants,
  type TestApp,
  type TestUser,
} from './helpers.js';

/** Marcaje sin conexión (ADR 0029): llave del líder, código de 10 minutos y marcajes que llegan después. */

let t: TestApp;
let x: Tenants;
let clock: Clock;

const SITE = { latitude: 20.676667, longitude: -103.347222 };
const NEAR = { latitude: 20.6768, longitude: -103.3474, accuracyM: 12 };

const setNow = (iso: string) => {
  clock.now = () => new Date(iso);
};
const site = () => x.siteA1.id;
const keyOf = async (by: TestUser = x.leaderA1) =>
  (await as(t, by).post(`/api/v1/sites/${site()}/daily-code/offline-key`).expect(200)).body as {
    keyId: string;
    secret: string;
    periodSeconds: number;
    validUntil: string;
  };
/** El código que mostraría el teléfono del líder a esa hora. */
const codeAt = (secret: string, iso: string) =>
  offlineCode(Buffer.from(secret, 'base64url'), stepOf(new Date(iso)));
const audit = (action: string) =>
  as(t, x.adminA).get(`/api/v1/companies/${x.companyA.id}/audit?action=${action}`).expect(200);
const offlineIn = (user: TestUser, body: object) =>
  as(t, user).post(`/api/v1/sites/${site()}/attendance/offline/check-in`, body);
const offlineOut = (user: TestUser, body: object) =>
  as(t, user).post(`/api/v1/sites/${site()}/attendance/offline/check-out`, body);

beforeAll(async () => {
  t = await startApp();
  x = await createTenants(t);
  clock = t.app.get(Clock);
  await as(t, x.adminA)
    .put(`/api/v1/sites/${site()}`, { ...SITE, radiusM: 300, shiftStart: '08:00', shiftEnd: '17:00' })
    .expect(200);
  await acceptPrivacy(t, site(), x.workerA1, x.leaderA1, x.adminA);
});
afterAll(async () => {
  await t?.close();
});
beforeEach(() => {
  setNow('2026-12-01T14:00:00Z');
  const storage = t.app.get<unknown, Record<string, Map<string, unknown>>>(ThrottlerStorage);
  for (const k of ['_storage', 'hitExpirations']) storage[k]?.clear();
});

describe('Llave de los códigos sin conexión', () => {
  it('el líder recibe una llave de 32 bytes que vale 30 días, y la misma si la vuelve a pedir', async () => {
    const k = await keyOf();
    expect(Buffer.from(k.secret, 'base64url')).toHaveLength(32);
    expect(k).toMatchObject({ periodSeconds: 600, validUntil: '2026-12-31T14:00:00.000Z' });
    setNow('2026-12-20T14:00:00Z');
    expect((await keyOf()).keyId).toBe(k.keyId);
  });

  it('a 7 días de vencer, el teléfono recibe una llave nueva', async () => {
    const k = await keyOf();
    setNow('2026-12-25T14:00:00Z');
    const renewed = await keyOf();
    expect(renewed.keyId).not.toBe(k.keyId);
    expect(renewed.secret).not.toBe(k.secret);
  });

  it('el trabajador nunca la recibe, ni otra compañía, ni sin sesión', async () => {
    await as(t, x.workerA1).post(`/api/v1/sites/${site()}/daily-code/offline-key`).expect(403);
    await as(t, x.adminB).post(`/api/v1/sites/${site()}/daily-code/offline-key`).expect(403);
    await request(t.server).post(`/api/v1/sites/${site()}/daily-code/offline-key`).expect(401);
  });
});

describe('El líder sin señal, el trabajador con señal', () => {
  it('la entrada normal acepta el código de 10 minutos y no va a revisión', async () => {
    setNow('2026-12-02T14:03:00Z');
    const k = await keyOf();
    const r = await as(t, x.workerA1)
      .post(`/api/v1/sites/${site()}/attendance/check-in`, {
        code: codeAt(k.secret, '2026-12-02T14:03:00Z'),
        location: NEAR,
      })
      .expect(201);
    expect(r.body).toMatchObject({
      checkInAt: '2026-12-02T14:03:00.000Z',
      needsReview: false,
      checkInReceivedAt: null,
      checkInClock: null,
    });
  });

  it('un código de 10 minutos de hace media hora no sirve, ni como entrada tardía', async () => {
    setNow('2026-12-03T14:40:00Z');
    const k = await keyOf();
    const old = codeAt(k.secret, '2026-12-03T14:05:00Z');
    const r = await as(t, x.workerA1)
      .post(`/api/v1/sites/${site()}/attendance/check-in`, { code: old, location: NEAR })
      .expect(422);
    expect(r.body.code).toBe('TEMPORA_CODE_INVALID');
    await as(t, x.workerA1)
      .post(`/api/v1/sites/${site()}/attendance/late-check-in`, { code: old, location: NEAR })
      .expect(422);
  });
});

describe('Entrada sin conexión', () => {
  it('con el código de esa hora: se guarda con la hora del teléfono, "por revisar, sin conexión"', async () => {
    setNow('2026-12-04T13:00:00Z');
    const k = await keyOf();
    // Marcó a las 08:02 sin señal; el teléfono la envió a las 11:30.
    setNow('2026-12-04T17:30:00Z');
    const r = await offlineIn(x.workerA1, {
      code: codeAt(k.secret, '2026-12-04T14:02:00Z'),
      location: NEAR,
      capturedAt: '2026-12-04T14:02:00.000Z',
    }).expect(201);
    expect(r.body).toMatchObject({
      workDate: '2026-12-04',
      checkInAt: '2026-12-04T14:02:00.000Z',
      checkInReceivedAt: '2026-12-04T17:30:00.000Z',
      checkInClock: 'unverified',
      late: false,
      needsReview: true,
      reviewReasons: ['entry:offline'],
    });
  });

  it('el retardo se cuenta con la hora del marcaje, no con la de envío', async () => {
    setNow('2026-12-07T13:00:00Z');
    const k = await keyOf();
    setNow('2026-12-07T20:00:00Z');
    const r = await offlineIn(x.workerA1, {
      code: codeAt(k.secret, '2026-12-07T14:25:00Z'),
      location: NEAR,
      capturedAt: '2026-12-07T14:25:00.000Z',
      clock: { elapsedMs: 5.5 * 3_600_000 },
    }).expect(201);
    expect(r.body).toMatchObject({ late: true, lateMinutes: 25, checkInClock: 'ok' });
  });

  it('con un código que no corresponde a esa hora: 422, no se guarda nada', async () => {
    setNow('2026-12-08T13:00:00Z');
    const k = await keyOf();
    setNow('2026-12-08T16:00:00Z');
    const r = await offlineIn(x.workerA1, {
      code: codeAt(k.secret, '2026-12-08T13:00:00Z'),
      capturedAt: '2026-12-08T14:00:00.000Z',
    }).expect(422);
    expect(r.body.code).toBe('TEMPORA_CODE_INVALID');
    const me = await as(t, x.workerA1).get(`/api/v1/sites/${site()}/attendance/me`).expect(200);
    expect(me.body.record).toBeNull();
  });

  it('con el código del servidor que valía a esa hora; si ya había vencido, entrada tardía', async () => {
    setNow('2026-12-09T14:00:00Z');
    const code = (await as(t, x.leaderA1).post(`/api/v1/sites/${site()}/daily-code`).expect(201)).body.code;
    setNow('2026-12-09T18:00:00Z');
    const r = await offlineIn(x.workerA1, {
      code,
      capturedAt: '2026-12-09T14:50:00.000Z',
      location: NEAR,
    }).expect(201);
    expect(r.body).toMatchObject({
      checkInAt: '2026-12-09T14:50:00.000Z',
      checkInCodeExpired: true,
      late: true,
      reviewReasons: ['entry:offline'],
    });
  });

  it('un código del servidor no sirve para una hora anterior a que existiera', async () => {
    setNow('2026-12-10T14:30:00Z');
    const code = (await as(t, x.leaderA1).post(`/api/v1/sites/${site()}/daily-code`).expect(201)).body.code;
    setNow('2026-12-10T16:00:00Z');
    await offlineIn(x.workerA1, { code, capturedAt: '2026-12-10T13:50:00.000Z' }).expect(422);
  });

  it('más de 72 horas después, o con una hora del futuro: 422', async () => {
    setNow('2026-12-11T13:00:00Z');
    const k = await keyOf();
    setNow('2026-12-14T15:00:00Z');
    const old = await offlineIn(x.workerA1, {
      code: codeAt(k.secret, '2026-12-11T14:00:00Z'),
      capturedAt: '2026-12-11T14:00:00.000Z',
    }).expect(422);
    expect(old.body.code).toBe('TEMPORA_OFFLINE_TOO_OLD');
    const future = await offlineIn(x.workerA1, {
      code: codeAt(k.secret, '2026-12-14T16:00:00Z'),
      capturedAt: '2026-12-14T16:00:00.000Z',
    }).expect(422);
    expect(future.body.code).toBe('TEMPORA_OFFLINE_TIME_INVALID');
  });

  it('si la app vio que la hora del teléfono se movió: también "por revisar, reloj"', async () => {
    setNow('2026-12-15T13:00:00Z');
    const k = await keyOf();
    setNow('2026-12-15T15:00:00Z');
    const r = await offlineIn(x.workerA1, {
      code: codeAt(k.secret, '2026-12-15T14:00:00Z'),
      capturedAt: '2026-12-15T14:00:00.000Z',
      clock: { clockJumped: true },
    }).expect(201);
    expect(r.body).toMatchObject({
      checkInClock: 'mismatch',
      reviewReasons: ['entry:no-location', 'entry:offline', 'entry:clock'],
    });
  });

  it('si ya tenía entrada ese día (por ejemplo, la registró el líder), 409', async () => {
    setNow('2026-12-15T15:30:00Z');
    const k = await keyOf();
    const r = await offlineIn(x.workerA1, {
      code: codeAt(k.secret, '2026-12-15T15:20:00Z'),
      capturedAt: '2026-12-15T15:20:00.000Z',
    }).expect(409);
    expect(r.body.code).toBe('TEMPORA_ALREADY_CHECKED_IN');
  });
});

describe('Salida sin conexión', () => {
  it('cierra la jornada a la hora del teléfono, "por revisar, sin conexión"', async () => {
    // Jornada del 4 (entrada sin conexión a las 08:02). Salió a las 17:05 y lo envió a las 17:40.
    setNow('2026-12-04T23:40:00Z');
    const r = await offlineOut(x.workerA1, {
      location: NEAR,
      capturedAt: '2026-12-04T23:05:00.000Z',
      clock: { elapsedMs: 35 * 60_000 },
    }).expect(200);
    expect(r.body).toMatchObject({
      status: 'closed',
      checkOutAt: '2026-12-04T23:05:00.000Z',
      checkOutReceivedAt: '2026-12-04T23:40:00.000Z',
      checkOutClock: 'ok',
      checkOutKind: 'regular',
      reviewReasons: ['entry:offline', 'exit:offline'],
    });
  });

  it('una hora de salida más tardía de lo que permite el reloj monotónico: "por revisar, reloj"', async () => {
    // Jornada del 7. Dice que salió a las 19:00, pero el envío fue a las 19:10 y el monotónico cuenta 2 horas.
    setNow('2026-12-08T01:10:00Z');
    const r = await offlineOut(x.workerA1, {
      capturedAt: '2026-12-08T01:00:00.000Z',
      clock: { elapsedMs: 2 * 3_600_000 },
    }).expect(200);
    expect(r.body.checkOutClock).toBe('mismatch');
    expect(r.body.reviewReasons).toEqual(expect.arrayContaining(['exit:offline', 'exit:clock']));
  });

  it('antes de la entrada: 422', async () => {
    setNow('2026-12-09T20:00:00Z');
    const r = await offlineOut(x.workerA1, { capturedAt: '2026-12-09T14:00:00.000Z' }).expect(422);
    expect(r.body.code).toBe('TEMPORA_OFFLINE_TIME_INVALID');
  });

  it('una salida anticipada pide motivo igual que en línea', async () => {
    setNow('2026-12-09T20:00:00Z');
    const r = await offlineOut(x.workerA1, { capturedAt: '2026-12-09T19:00:00.000Z' }).expect(422);
    expect(r.body.code).toBe('TEMPORA_EARLY_EXIT_REASON_REQUIRED');
    await offlineOut(x.workerA1, {
      capturedAt: '2026-12-09T19:00:00.000Z',
      reason: 'Cita médica',
    }).expect(200);
  });

  it('si ya tenía salida, 409 (el teléfono lo da por enviado)', async () => {
    setNow('2026-12-09T21:00:00Z');
    const r = await offlineOut(x.workerA1, { capturedAt: '2026-12-09T20:30:00.000Z' }).expect(409);
    expect(r.body.code).toBe('TEMPORA_ALREADY_CHECKED_OUT');
  });
});

describe('El líder lo revisa', () => {
  it('las jornadas sin conexión aparecen en la lista por revisar con su motivo', async () => {
    setNow('2026-12-16T15:00:00Z');
    const r = await as(t, x.leaderA1)
      .get(`/api/v1/sites/${site()}/attendance/review?from=2026-12-01&to=2026-12-31`)
      .expect(200);
    const text = JSON.stringify(r.body);
    expect(text).toContain('entry:offline');
    expect(text).toContain('exit:clock');
  });

  it('la auditoría dice que llegó sin conexión, cuándo y con qué llave, y nunca guarda la llave', async () => {
    const marks = JSON.stringify((await audit('attendance.offline-check-in')).body);
    expect(marks).toContain('offlineCodeKeyId');
    expect(marks).toContain('"offline":true');
    const keys = JSON.stringify((await audit('offline-key.issue')).body);
    expect(keys).toContain('offline-code-key');
    expect(keys).not.toContain('secret');
  });
});
