import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Site } from '@teamblind/axeda-core';
import { Clock } from '../src/common/clock.js';
import {
  acceptPrivacy,
  as,
  createTenants,
  createUser,
  startApp,
  type Tenants,
  type TestApp,
  type TestUser,
} from './helpers.js';

let t: TestApp;
let x: Tenants;
let clock: Clock;
let workerA2: TestUser;
let workerN1: TestUser;
let bizAdmin: TestUser;
let businessId: string;
let siteN1: Site;
let siteSinConfigurar: Site;

const SITE = { latitude: 20.676667, longitude: -103.347222 };
const NEAR = { latitude: 20.6768, longitude: -103.3474, accuracyM: 12 };
const setNow = (iso: string) => {
  clock.now = () => new Date(iso);
};
const summaryOf = (companyId: string, query = '') =>
  `/api/v1/companies/${companyId}/attendance/summary${query}`;

type Row = { site: { id: string }; date: string; summary: Record<string, number> };
const rowOf = (body: { sites: Row[] }, siteId: string) => body.sites.find((s) => s.site.id === siteId);

const selfIn = async (user: TestUser, siteId: string, by: TestUser) => {
  const code = (await as(t, by).post(`/api/v1/sites/${siteId}/daily-code`).expect(201)).body.code as string;
  await as(t, user).post(`/api/v1/sites/${siteId}/attendance/check-in`, { code, location: NEAR }).expect(201);
};

beforeAll(async () => {
  t = await startApp();
  x = await createTenants(t);
  clock = t.app.get(Clock);
  const { axeda } = t.auth;
  const assign = (
    u: TestUser,
    key: Parameters<Tenants['roleId']>[0],
    scope: { type: 'site' | 'business'; id: string },
  ) => axeda.assignments.assign(x.owner.actor, { userId: u.userId, roleId: x.roleId(key), scope });

  const business = await axeda.businesses.create(x.owner.actor, x.companyA.id, {
    slug: `res-${Date.now()}`,
    name: 'Negocio Resumen',
  });
  businessId = business.id;
  siteN1 = await axeda.sites.create(x.owner.actor, x.companyA.id, {
    slug: `res-n1-${Date.now()}`,
    name: 'Planta Resumen',
    businessId,
  });
  siteSinConfigurar = await axeda.sites.create(x.owner.actor, x.companyA.id, {
    slug: `res-nueva-${Date.now()}`,
    name: 'Sede Nueva',
  });

  workerA2 = await createUser(t, 'resA2', { ip: '10.50.0.1' });
  workerN1 = await createUser(t, 'resN1', { ip: '10.50.0.2' });
  bizAdmin = await createUser(t, 'resBiz', { ip: '10.50.0.3' });
  await assign(workerA2, 'worker', { type: 'site', id: x.siteA2.id });
  await assign(workerN1, 'worker', { type: 'site', id: siteN1.id });
  await assign(bizAdmin, 'business-admin', { type: 'business', id: businessId });

  await as(t, x.adminA)
    .put(`/api/v1/sites/${x.siteA1.id}`, { ...SITE, radiusM: 300, shiftStart: '08:00', shiftEnd: '17:00' })
    .expect(200);
  await as(t, x.adminA).put(`/api/v1/sites/${x.siteA2.id}`, SITE).expect(200);
  await as(t, x.adminA).put(`/api/v1/sites/${siteN1.id}`, SITE).expect(200);
  await as(t, x.adminB).put(`/api/v1/sites/${x.siteB1.id}`, SITE).expect(200);
  await acceptPrivacy(t, x.siteA1.id, x.workerA1, x.leaderA1);
  await acceptPrivacy(t, x.siteA2.id, workerA2);
  await acceptPrivacy(t, siteN1.id, workerN1);

  setNow('2026-12-01T14:10:00Z'); // 08:10 en Guadalajara
  await selfIn(x.workerA1, x.siteA1.id, x.leaderA1);
  await selfIn(workerA2, x.siteA2.id, x.adminA);
});
afterAll(async () => {
  await t?.close();
});
beforeEach(() => setNow('2026-12-01T15:00:00Z'));

describe('Resumen de jornada del gestor', () => {
  it('trae el resumen de cada sede configurada de la compañía y la suma', async () => {
    const r = await as(t, x.adminA).get(summaryOf(x.companyA.id)).expect(200);
    const ids = r.body.sites.map((s: Row) => s.site.id);
    expect(ids).toEqual(expect.arrayContaining([x.siteA1.id, x.siteA2.id, siteN1.id]));
    expect(ids).not.toContain(siteSinConfigurar.id);
    expect(ids).not.toContain(x.siteB1.id);
    expect(rowOf(r.body, x.siteA1.id)).toMatchObject({
      site: { name: 'Guadalajara', businessId: null },
      date: '2026-12-01',
      timezone: 'America/Mexico_City',
      shift: { start: '08:00', end: '17:00' },
      summary: { expected: 2, arrived: 1, missing: 1, open: 1 },
    });
    expect(rowOf(r.body, x.siteA2.id)?.summary).toMatchObject({ expected: 1, arrived: 1, missing: 0 });
    expect(rowOf(r.body, siteN1.id)).toMatchObject({
      site: { businessId, businessName: 'Negocio Resumen' },
      summary: { expected: 1, arrived: 0, missing: 1 },
    });
    // El total es la suma de lo que aparece en la lista.
    for (const key of ['expected', 'arrived', 'missing', 'open', 'closed', 'late'] as const) {
      const sum = (r.body.sites as Row[]).reduce((n, s) => n + (s.summary[key] ?? 0), 0);
      expect(r.body.totals[key]).toBe(sum);
    }
    expect(r.body.totals).toMatchObject({ arrived: 2, open: 2 });
  });

  it('avisa qué sedes activas aún no se configuran', async () => {
    const r = await as(t, x.adminA).get(summaryOf(x.companyA.id)).expect(200);
    expect(r.body.notConfigured).toEqual([
      { id: siteSinConfigurar.id, name: 'Sede Nueva', businessId: null, businessName: null },
    ]);
  });

  it('coincide con lo que ve el líder en el panel de su sede', async () => {
    const overview = await as(t, x.adminA).get(summaryOf(x.companyA.id)).expect(200);
    for (const siteId of [x.siteA1.id, x.siteA2.id, siteN1.id]) {
      const panel = await as(t, x.adminA).get(`/api/v1/sites/${siteId}/attendance/day`).expect(200);
      expect(rowOf(overview.body, siteId)?.summary).toEqual(panel.body.summary);
    }
  });

  it('consulta otro día con `date`; un día futuro es 422 y uno mal escrito 400', async () => {
    const past = await as(t, x.adminA).get(summaryOf(x.companyA.id, '?date=2026-11-30')).expect(200);
    expect(past.body.totals).toMatchObject({ arrived: 0, open: 0 });
    expect(rowOf(past.body, x.siteA1.id)?.date).toBe('2026-11-30');
    const future = await as(t, x.adminA).get(summaryOf(x.companyA.id, '?date=2026-12-05')).expect(422);
    expect(future.body.code).toBe('TEMPORA_DATE_IN_FUTURE');
    await as(t, x.adminA).get(summaryOf(x.companyA.id, '?date=2026-13-01')).expect(400);
  });

  it('el administrador de negocio ve solo las sedes de su negocio', async () => {
    const r = await as(t, bizAdmin).get(`/api/v1/businesses/${businessId}/attendance/summary`).expect(200);
    expect(r.body.sites.map((s: Row) => s.site.id)).toEqual([siteN1.id]);
    expect(r.body.totals).toMatchObject({ expected: 1, arrived: 0, missing: 1 });
    expect(r.body.notConfigured).toEqual([]);
    await as(t, bizAdmin).get(summaryOf(x.companyA.id)).expect(403);
  });

  it('nunca cruza compañías', async () => {
    const b = await as(t, x.adminB).get(summaryOf(x.companyB.id)).expect(200);
    expect(b.body.sites.map((s: Row) => s.site.id)).toEqual([x.siteB1.id]);
    expect(JSON.stringify(b.body)).not.toContain(x.siteA1.id);
    await as(t, x.adminB).get(summaryOf(x.companyA.id)).expect(403);
    await as(t, x.adminB).get(`/api/v1/businesses/${businessId}/attendance/summary`).expect(403);
  });

  it('el líder, el trabajador y el dueño de la plataforma no lo ven; sin sesión es 401', async () => {
    for (const who of [x.leaderA1, x.workerA1, x.owner]) {
      await as(t, who).get(summaryOf(x.companyA.id)).expect(403);
    }
    await request(t.server).get(summaryOf(x.companyA.id)).expect(401);
  });
});
