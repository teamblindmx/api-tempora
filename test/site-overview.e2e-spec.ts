import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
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
let businessId: string;
let businessSiteId: string;
let bizAdmin: TestUser;

const location = { latitude: 20.676667, longitude: -103.347222 };
const overviewPath = (companyId: string) => `/api/v1/companies/${companyId}/sites/overview`;
const idsOf = (items: { id: string }[]) => items.map((s) => s.id);

beforeAll(async () => {
  t = await startApp();
  x = await createTenants(t);
  const { axeda } = t.auth;
  const business = await axeda.businesses.create(x.owner.actor, x.companyA.id, {
    slug: `norte-${Date.now()}`,
    name: 'Negocio Norte',
  });
  businessId = business.id;
  const site = await axeda.sites.create(x.owner.actor, x.companyA.id, {
    slug: `planta-${Date.now()}`,
    name: 'Planta Norte',
    businessId,
  });
  businessSiteId = site.id;
  bizAdmin = await createUser(t, 'bizadmin', { ip: '10.40.0.1' });
  await axeda.assignments.assign(x.owner.actor, {
    userId: bizAdmin.userId,
    roleId: x.roleId('business-admin'),
    scope: { type: 'business', id: businessId },
  });
});
afterAll(async () => {
  await t?.close();
});

describe('Sedes del gestor', () => {
  it('lista todas las sedes de la compañía, con nombre y sin configurar', async () => {
    const r = await as(t, x.adminA).get(overviewPath(x.companyA.id)).expect(200);
    expect(idsOf(r.body.items)).toEqual(expect.arrayContaining([x.siteA1.id, x.siteA2.id, businessSiteId]));
    expect(r.body.total).toBe(r.body.items.length);
    const gdl = r.body.items.find((s: { id: string }) => s.id === x.siteA1.id);
    expect(gdl).toMatchObject({
      name: 'Guadalajara',
      slug: 'gdl',
      status: 'active',
      businessId: null,
      businessName: null,
      configured: false,
      settings: null,
    });
    const norte = r.body.items.find((s: { id: string }) => s.id === businessSiteId);
    expect(norte).toMatchObject({ name: 'Planta Norte', businessId, businessName: 'Negocio Norte' });
    // Ordenadas por nombre.
    const names = r.body.items.map((s: { name: string }) => s.name.toLowerCase());
    expect(names).toEqual(names.toSorted((a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)));
  });

  it('al configurar una sede aparece como configurada y con su horario', async () => {
    await as(t, x.adminA)
      .put(`/api/v1/sites/${x.siteA1.id}`, {
        ...location,
        radiusM: 250,
        shiftStart: '08:00',
        shiftEnd: '17:00',
      })
      .expect(200);
    const r = await as(t, x.adminA).get(overviewPath(x.companyA.id)).expect(200);
    const gdl = r.body.items.find((s: { id: string }) => s.id === x.siteA1.id);
    expect(gdl.configured).toBe(true);
    expect(gdl.settings).toMatchObject({
      latitude: 20.676667,
      longitude: -103.347222,
      radiusM: 250,
      timezone: 'America/Mexico_City',
      shiftStart: '08:00',
      shiftEnd: '17:00',
      lateToleranceMin: 10,
      restDays: [0],
    });
    const mty = r.body.items.find((s: { id: string }) => s.id === x.siteA2.id);
    expect(mty.configured).toBe(false);
  });

  it('nunca muestra sedes de otra compañía', async () => {
    const a = await as(t, x.adminA).get(overviewPath(x.companyA.id)).expect(200);
    expect(idsOf(a.body.items)).not.toContain(x.siteB1.id);
    const b = await as(t, x.adminB).get(overviewPath(x.companyB.id)).expect(200);
    expect(idsOf(b.body.items)).toEqual([x.siteB1.id]);
    await as(t, x.adminB).get(overviewPath(x.companyA.id)).expect(403);
  });

  it('el administrador de negocio ve solo las sedes de su negocio', async () => {
    const r = await as(t, bizAdmin).get(`/api/v1/businesses/${businessId}/sites/overview`).expect(200);
    expect(idsOf(r.body.items)).toEqual([businessSiteId]);
    await as(t, bizAdmin).get(overviewPath(x.companyA.id)).expect(403);
    await as(t, x.adminB).get(`/api/v1/businesses/${businessId}/sites/overview`).expect(403);
  });

  it('el líder y el trabajador no ven la lista del gestor', async () => {
    for (const who of [x.leaderA1, x.workerA1]) {
      await as(t, who).get(overviewPath(x.companyA.id)).expect(403);
    }
  });

  it('exige sesión', async () => {
    const { default: request } = await import('supertest');
    await request(t.server).get(overviewPath(x.companyA.id)).expect(401);
  });
});
