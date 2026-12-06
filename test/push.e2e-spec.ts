import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RoleKey } from '../src/auth/permissions.js';
import { Clock } from '../src/common/clock.js';
import { PushDispatcher } from '../src/modules/push/push.service.js';
import {
  acceptPrivacy,
  as,
  createTenants,
  createUser,
  FRONTEND,
  ownerRollback,
  startApp,
  type Tenants,
  type TestApp,
  type TestUser,
} from './helpers.js';

/**
 * Semana 12 (ADR 0021): notificaciones push de los avisos y canal del código de acceso (WhatsApp o
 * SMS). Sede A1 (Guadalajara): 08:00 a 17:00 en CDMX. El lunes 7 de diciembre de 2026 Ana no vino.
 */

let t: TestApp;
let x: Tenants;
let clock: Clock;
let ana: TestUser;
let leaderA2: TestUser;
let rh: TestUser;

const SITE = { latitude: 20.676667, longitude: -103.347222 };
const A1 = { ...SITE, radiusM: 300, shiftStart: '08:00', shiftEnd: '17:00' };
const setNow = (iso: string) => {
  clock.now = () => new Date(iso);
};
const site = () => x.siteA1.id;
const path = (p: string, siteId = site()) => `/api/v1/sites/${siteId}${p}`;

/** Una suscripción como la da `PushSubscription.toJSON()`. */
const sub = (name: string, host = 'https://fcm.googleapis.com/fcm/send/') => ({
  endpoint: `${host}${name}`,
  keys: { p256dh: 'B' + 'p'.repeat(86), auth: 'a'.repeat(22) },
  expirationTime: null,
});
const subscribe = (u: TestUser, body: object, siteId = site()) =>
  as(t, u).put(path('/push-subscriptions', siteId), body);

/** Consulta como dueño con la compañía fijada (RLS también aplica al dueño). */
const companyQuery = <T extends object>(sql: string, params: unknown[] = []) =>
  ownerRollback<T>(async (c) => {
    await c.query(`SELECT set_config('app.company_id', $1, true)`, [x.companyA.id]);
    const rows = (await c.query(sql, params)).rows as T[];
    await c.query('COMMIT');
    return rows;
  });

const pushesTo = (name: string) => t.pushes.filter((p) => p.endpoint.endsWith(`/${name}`));

beforeAll(async () => {
  t = await startApp();
  x = await createTenants(t);
  clock = t.app.get(Clock);
  const assign = (u: TestUser, key: RoleKey, scope: { type: 'site' | 'company'; id: string }) =>
    t.auth.axeda.assignments.assign(x.owner.actor, { userId: u.userId, roleId: x.roleId(key), scope });
  ana = await createUser(t, 'Ana', { ip: '10.12.0.1' });
  leaderA2 = await createUser(t, 'Lalo', { ip: '10.12.0.2' });
  rh = await createUser(t, 'Rita', { ip: '10.12.0.3' });
  await assign(ana, 'worker', { type: 'site', id: site() });
  await assign(leaderA2, 'leader', { type: 'site', id: x.siteA2.id });
  await assign(rh, 'hr', { type: 'company', id: x.companyA.id });
  await as(t, x.adminA).put(`/api/v1/sites/${site()}`, A1).expect(200);
  await acceptPrivacy(t, site(), ana);
});
afterAll(async () => {
  await t?.close();
});

describe('Suscripciones', () => {
  it('la llave pública: en pruebas (consola) no hay push de verdad', async () => {
    const res = await request(t.server).get('/api/v1/push/public-key').expect(200);
    expect(res.body).toEqual({ enabled: false, publicKey: null });
  });

  it('quien ve los avisos registra su navegador; es idempotente por endpoint', async () => {
    const first = await subscribe(x.leaderA1, sub('lider-a1')).expect(200);
    const again = await subscribe(x.leaderA1, sub('lider-a1')).expect(200);
    expect(again.body.id).toBe(first.body.id);
    await subscribe(x.adminA, sub('admin-a')).expect(200);
    await subscribe(leaderA2, sub('lider-a2'), x.siteA2.id).expect(200);
    await subscribe(rh, sub('rh')).expect(200);
  });

  it('solo servicios de push conocidos (si no, la API haría peticiones a donde le digan)', async () => {
    for (const host of [
      'https://169.254.169.254/',
      'https://fcm.googleapis.com.evil.example/',
      'http://fcm.googleapis.com/',
    ]) {
      const res = await subscribe(x.leaderA1, sub('x', host));
      expect([400, 422], host).toContain(res.status);
    }
    const res = await subscribe(x.leaderA1, sub('x', 'https://evil.example/'));
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('TEMPORA_PUSH_ENDPOINT_NOT_ALLOWED');
    await subscribe(x.leaderA1, { ...sub('x'), keys: { p256dh: 'corta', auth: 'a'.repeat(22) } }).expect(400);
  });

  it('el trabajador no ve avisos, y otra compañía no entra', async () => {
    await subscribe(ana, sub('ana')).expect(403);
    await subscribe(x.adminB, sub('admin-b')).expect(403);
  });

  it('a lo más 10 navegadores por persona: el más viejo sale', async () => {
    for (let i = 0; i < 11; i++) await subscribe(x.adminA, sub(`admin-a-${i}`)).expect(200);
    const rows = await companyQuery<{ endpoint: string }>(
      `SELECT endpoint FROM app.push_subscription WHERE user_id = $1`,
      [x.adminA.userId],
    );
    expect(rows).toHaveLength(10);
    expect(rows.map((r) => r.endpoint)).not.toContain(sub('admin-a').endpoint);
    // Se quita uno al cerrar sesión.
    await as(t, x.adminA)
      .delete(path('/push-subscriptions'))
      .send({ endpoint: sub('admin-a-1').endpoint })
      .expect(204);
    const after = await companyQuery(`SELECT 1 FROM app.push_subscription WHERE user_id = $1`, [
      x.adminA.userId,
    ]);
    expect(after).toHaveLength(9);
  });

  it('la prueba llega a mis navegadores', async () => {
    const res = await as(t, x.leaderA1).post(path('/push-subscriptions/test')).expect(200);
    expect(res.body).toEqual({ sent: 1, removed: 0, failed: 0 });
    expect(pushesTo('lider-a1').at(-1)!.payload).toMatchObject({ title: 'Tempora', data: { type: 'test' } });
  });
});

describe('Avisos como notificación push', () => {
  let justificationId: string;

  it('una justificación nueva llega al líder de la sede, sin el nombre de la persona', async () => {
    t.pushes.length = 0;
    setNow('2026-12-08T15:00:00Z');
    justificationId = (
      await as(t, ana)
        .post(path('/justifications'), { workDate: '2026-12-07', kind: 'absence', reason: 'Cita en el IMSS' })
        .expect(201)
    ).body.id;
    await t.pushIdle();
    expect(t.pushes).toHaveLength(1);
    const [p] = pushesTo('lider-a1');
    expect(p!.payload).toMatchObject({
      title: 'Justificación nueva',
      body: 'Guadalajara: llegó una justificación del 7 dic para aprobar o rechazar.',
      data: { type: 'notice', siteId: site(), kind: 'justification', workDate: '2026-12-07' },
    });
    expect(JSON.stringify(p!.payload)).not.toMatch(/Ana/);
    expect(p!.options).toMatchObject({ ttl: 86_400, urgency: 'normal' });
    expect(p!.options.topic).toMatch(/^[0-9a-f]{32}$/);
    // El administrador de la compañía, el líder de otra sede y RH no reciben este aviso.
    expect(pushesTo('admin-a-10')).toHaveLength(0);
    expect(pushesTo('lider-a2')).toHaveLength(0);
    expect(pushesTo('rh')).toHaveLength(0);
    // El aviso ya no espera push y no se vuelve a mandar.
    const n = await companyQuery<{ push_pending_since: Date | null }>(
      `SELECT push_pending_since FROM app.notice WHERE justification_id = $1`,
      [justificationId],
    );
    expect(n[0]!.push_pending_since).toBeNull();
    expect((await t.app.get(PushDispatcher).dispatch(x.companyA.id)).sent).toBe(0);
  });

  it('una disputa llega también a Recursos Humanos', async () => {
    t.pushes.length = 0;
    setNow('2026-12-08T16:00:00Z');
    await as(t, x.leaderA1)
      .post(path(`/justifications/${justificationId}/reject`), { comment: 'No trajo comprobante' })
      .expect(200);
    await as(t, ana)
      .post(path(`/justifications/${justificationId}/dispute`), { comment: 'Lo tiene RH' })
      .expect(200);
    await t.pushIdle();
    expect(pushesTo('rh').map((p) => p.payload.title)).toEqual(['Justificación en disputa']);
    expect(pushesTo('lider-a1').map((p) => p.payload.title)).toEqual(['Justificación en disputa']);
    // El administrador de la compañía también puede decidirla.
    expect(pushesTo('admin-a-10').map((p) => p.payload.title)).toEqual(['Justificación en disputa']);
    expect(pushesTo('lider-a2')).toHaveLength(0);
  });

  it('una suscripción que ya no existe (410) se borra; un fallo del servicio no la borra', async () => {
    t.pushes.length = 0;
    t.pushReply.set(sub('lider-a1').endpoint, 'gone');
    t.pushReply.set(sub('rh').endpoint, 'error');
    setNow('2026-12-09T15:00:00Z');
    await as(t, ana)
      .post(path('/justifications'), { workDate: '2026-12-08', kind: 'absence', reason: 'Enfermedad' })
      .expect(201);
    await t.pushIdle();
    const left = await companyQuery<{ endpoint: string }>(`SELECT endpoint FROM app.push_subscription`);
    expect(left.map((r) => r.endpoint)).not.toContain(sub('lider-a1').endpoint);
    expect(left.map((r) => r.endpoint)).toContain(sub('rh').endpoint);
    t.pushReply.clear();
  });

  it('un aviso que esperó más de una hora (la API se cayó) ya no se manda', async () => {
    await subscribe(x.leaderA1, sub('lider-a1-nuevo')).expect(200);
    t.pushes.length = 0;
    await companyQuery(
      `UPDATE app.notice SET push_pending_since = now() - interval '2 hours'
        WHERE justification_id = $1 AND kind = 'justification-dispute'`,
      [justificationId],
    );
    const stats = await t.app.get(PushDispatcher).dispatch(x.companyA.id);
    expect(stats.sent).toBe(0);
    expect(t.pushes).toHaveLength(0);
    const n = await companyQuery<{ push_pending_since: Date | null }>(
      `SELECT push_pending_since FROM app.notice WHERE justification_id = $1 AND kind = 'justification-dispute'`,
      [justificationId],
    );
    expect(n[0]!.push_pending_since).toBeNull();
  });

  it('las suscripciones son de la compañía (RLS)', async () => {
    const other = await ownerRollback<{ n: string }>(async (c) => {
      await c.query(`SELECT set_config('app.company_id', $1, true)`, [x.companyB.id]);
      return (await c.query(`SELECT count(*) AS n FROM app.push_subscription`)).rows;
    });
    expect(Number(other[0]!.n)).toBe(0);
  });
});

const sendOtp = (phoneNumber: string, query = '') =>
  request(t.server)
    .post(`/api/auth/phone-number/send-otp${query}`)
    .set('Origin', FRONTEND)
    .send({ phoneNumber });

describe('Canal del código de acceso (ADR 0021)', () => {
  it('por omisión el principal; con ?channel=sms, SMS primero; otro valor se ignora', async () => {
    await sendOtp('+523310000001').expect(200);
    expect(t.smsChannel.get('+523310000001')).toBeUndefined();
    await sendOtp('+523310000002', '?channel=sms').expect(200);
    expect(t.smsChannel.get('+523310000002')).toBe('sms');
    expect(t.sms.get('+523310000002')).toMatch(/tu código es \d{6}/);
    await sendOtp('+523310000003', '?channel=paloma').expect(200);
    expect(t.smsChannel.get('+523310000003')).toBeUndefined();
  });
});
