import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RoleKey } from '../src/auth/permissions.js';
import { Clock } from '../src/common/clock.js';
import { NoticeSweep } from '../src/modules/attendance/notice-sweep.service.js';
import {
  as,
  createTenants,
  createUser,
  startedOn,
  startApp,
  type Tenants,
  type TestApp,
  type TestUser,
} from './helpers.js';

/**
 * ADR 0031: avisos según el rol y revisión periódica. Sede A1 (Guadalajara): 08:00 a 17:00 en CDMX,
 * descansa el domingo. Ana, el trabajador y el líder de A1 empezaron el lunes 7 de diciembre de 2026 y no han
 * venido; nadie ha aceptado el aviso de privacidad ni el acuerdo del registro.
 */

let t: TestApp;
let x: Tenants;
let clock: Clock;
let sweep: NoticeSweep;
let ana: TestUser;
let rh: TestUser;

const A1 = {
  latitude: 20.676667,
  longitude: -103.347222,
  radiusM: 300,
  shiftStart: '08:00',
  shiftEnd: '17:00',
};
const setNow = (iso: string) => {
  clock.now = () => new Date(iso);
};
const site = () => x.siteA1.id;
const path = (p: string) => `/api/v1/sites/${site()}${p}`;
const sub = (name: string) => ({
  endpoint: `https://fcm.googleapis.com/fcm/send/${name}`,
  keys: { p256dh: 'B' + 'p'.repeat(86), auth: 'a'.repeat(22) },
});
const pushesTo = (name: string) => t.pushes.filter((p) => p.endpoint.endsWith(`/${name}`));

interface Item {
  id: string;
  kind: string;
  person: { userId: string } | null;
  workDate: string;
  detail: string[];
}
const listAs = async (u: TestUser) =>
  (await as(t, u).get(path('/notices?status=all')).expect(200)).body as { open: number; items: Item[] };
const kindsAs = async (u: TestUser) => new Set((await listAs(u)).items.map((i) => i.kind));

beforeAll(async () => {
  t = await startApp();
  x = await createTenants(t);
  clock = t.app.get(Clock);
  sweep = t.app.get(NoticeSweep);
  const assign = (u: TestUser, key: RoleKey, scope: { type: 'site' | 'company'; id: string }) =>
    t.auth.axeda.assignments.assign(x.owner.actor, { userId: u.userId, roleId: x.roleId(key), scope });
  ana = await createUser(t, 'Ana', { ip: '10.31.0.1' });
  rh = await createUser(t, 'Rita', { ip: '10.31.0.2' });
  await assign(ana, 'worker', { type: 'site', id: site() });
  await assign(rh, 'hr', { type: 'company', id: x.companyA.id });
  await startedOn(ana, '2026-12-07T06:00:00Z');
  await startedOn(x.workerA1, '2026-12-07T06:00:00Z');
  // El líder también marca su jornada: cuenta en las faltas y las aceptaciones.
  await startedOn(x.leaderA1, '2026-12-07T06:00:00Z');
  await as(t, x.adminA).put(path(''), A1).expect(200);
  for (const [u, name] of [
    [x.leaderA1, 'lider'],
    [rh, 'rh'],
    [x.adminA, 'admin'],
  ] as const)
    await as(t, u).put(path('/push-subscriptions'), sub(name)).expect(200);
});
afterAll(async () => {
  await t?.close();
});

describe('Revisión periódica (jueves 10 de diciembre, 09:00)', () => {
  it('crea los avisos de RH y del administrador y no los repite', async () => {
    setNow('2026-12-10T15:00:00Z');
    t.pushes.length = 0;
    const created = await sweep.sweepCompany(x.companyA.id);
    expect(created).toBeGreaterThanOrEqual(4);
    expect(await sweep.sweepCompany(x.companyA.id)).toBe(0);
    await t.pushIdle();

    const hr = await listAs(rh);
    const streak = hr.items.find((i) => i.kind === 'absence-streak' && i.person?.userId === ana.userId);
    expect(streak).toMatchObject({ workDate: '2026-12-07', detail: ['3', '2026-12-09'] });
    expect(hr.items.find((i) => i.kind === 'pending-consent')).toMatchObject({
      person: null,
      workDate: '2026-12-07',
      detail: ['3', '3'],
    });
    const admin = await listAs(x.adminA);
    expect(admin.items.find((i) => i.kind === 'no-daily-code')).toMatchObject({
      person: null,
      workDate: '2026-12-10',
      detail: ['08:00'],
    });

    // El push va a quien le toca, sin nombres.
    expect(pushesTo('rh').map((p) => p.payload.title)).toEqual(
      expect.arrayContaining(['Faltas seguidas', 'Faltan aceptaciones']),
    );
    expect(pushesTo('rh').map((p) => p.payload.title)).not.toContain('Sin código del día');
    expect(pushesTo('admin').map((p) => p.payload.title)).toEqual(['Sin código del día']);
    expect(pushesTo('lider')).toHaveLength(0);
    expect(JSON.stringify(pushesTo('rh'))).not.toMatch(/Ana/);
  });

  it('cada rol ve solo sus avisos; el líder sigue con los del día a día', async () => {
    const leader = await kindsAs(x.leaderA1);
    expect(leader.has('absence-streak')).toBe(false);
    expect(leader.has('no-daily-code')).toBe(false);
    const hr = await kindsAs(rh);
    expect(hr.has('no-daily-code')).toBe(false);
    const admin = await listAs(x.adminA);
    expect(admin.items.map((i) => i.kind)).not.toContain('absence-streak');
    expect(admin.open).toBe(admin.items.length);
  });

  it('nadie da por atendido un aviso que no le toca', async () => {
    const streak = (await listAs(rh)).items.find((i) => i.kind === 'absence-streak')!;
    const res = await as(t, x.adminA).post(path(`/notices/${streak.id}/read`));
    expect(res.status).toBe(404);
    await as(t, rh)
      .post(path(`/notices/${streak.id}/read`))
      .expect(200);
  });
});

describe('Resumen del día y ajustes a mano', () => {
  it('una hora después del cierre, el administrador recibe el resumen con las faltas', async () => {
    setNow('2026-12-11T00:30:00Z');
    t.pushes.length = 0;
    await sweep.sweepCompany(x.companyA.id);
    await t.pushIdle();
    const summary = (await listAs(x.adminA)).items.find((i) => i.kind === 'daily-summary');
    expect(summary).toMatchObject({ workDate: '2026-12-10', detail: ['3', '0'] });
    expect(pushesTo('admin').map((p) => p.payload.body)).toContain(
      'Guadalajara, 10 dic: 3 faltas y 0 jornadas por revisar.',
    );
  });

  it('con 5 marcajes manuales en la semana, avisa al administrador', async () => {
    setNow('2026-12-11T16:00:00Z');
    const manual = (verb: 'check-in' | 'check-out', u: TestUser, at: string) =>
      as(t, x.leaderA1)
        .post(path(`/attendance/manual/${verb}`), { userId: u.userId, comment: 'No traía teléfono', at })
        .expect(verb === 'check-in' ? 201 : 200);
    await manual('check-in', ana, '2026-12-10T14:00:00Z');
    await manual('check-out', ana, '2026-12-10T23:00:00Z');
    await manual('check-in', x.workerA1, '2026-12-10T14:05:00Z');
    await manual('check-out', x.workerA1, '2026-12-10T23:00:00Z');
    await sweep.sweepCompany(x.companyA.id);
    expect((await kindsAs(x.adminA)).has('unusual-corrections')).toBe(false);
    await manual('check-in', ana, '2026-12-11T14:10:00Z');
    await sweep.sweepCompany(x.companyA.id);
    const n = (await listAs(x.adminA)).items.find((i) => i.kind === 'unusual-corrections');
    expect(n).toMatchObject({ workDate: '2026-12-07', detail: ['5', '0'] });
  });
});
