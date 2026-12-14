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

type Item = { id: string; key: string; name: string; grantLevel: string };
const keysOf = (items: Item[]) => items.map((r) => r.key);

beforeAll(async () => {
  t = await startApp();
  x = await createTenants(t);
  const { axeda } = t.auth;
  const business = await axeda.businesses.create(x.owner.actor, x.companyA.id, {
    slug: `roles-${Date.now()}`,
    name: 'Negocio Roles',
  });
  businessId = business.id;
  const site = await axeda.sites.create(x.owner.actor, x.companyA.id, {
    slug: `roles-planta-${Date.now()}`,
    name: 'Planta Roles',
    businessId,
  });
  businessSiteId = site.id;
  bizAdmin = await createUser(t, 'rolesbiz', { ip: '10.41.0.1' });
  await axeda.assignments.assign(x.owner.actor, {
    userId: bizAdmin.userId,
    roleId: x.roleId('business-admin'),
    scope: { type: 'business', id: businessId },
  });
});
afterAll(async () => {
  await t?.close();
});

describe('Roles asignables', () => {
  it('el propietario ofrece cada rol en su nivel: en el negocio, administrador y RH; en la sede, líder y trabajador', async () => {
    const company = await as(t, x.adminA)
      .get(`/api/v1/companies/${x.companyA.id}/assignable-roles`)
      .expect(200);
    // En la compañía solo existe el propietario, y a él solo lo cambia la plataforma (ADR 0033).
    expect(company.body.items).toEqual([]);
    const business = await as(t, x.adminA)
      .get(`/api/v1/businesses/${businessId}/assignable-roles`)
      .expect(200);
    expect(keysOf(business.body.items).toSorted()).toEqual(['business-admin', 'hr']);
    const site = await as(t, x.adminA).get(`/api/v1/sites/${businessSiteId}/assignable-roles`).expect(200);
    expect(keysOf(site.body.items)).toEqual(['worker', 'leader']);
    for (const item of [...business.body.items, ...site.body.items] as Item[]) {
      expect(item.id).toBe(x.roleId(item.key as Parameters<Tenants['roleId']>[0]));
      expect(item.name).toBeTruthy();
    }
    expect(site.body.items[0]).toMatchObject({ key: 'worker', grantLevel: 'site' });
    expect(business.body.items[0]).toMatchObject({ grantLevel: 'company' });
  });

  it('el administrador de negocio no nombra a otro administrador ni a RH; en sus sedes, líder y trabajador', async () => {
    const business = await as(t, bizAdmin)
      .get(`/api/v1/businesses/${businessId}/assignable-roles`)
      .expect(200);
    expect(business.body.items).toEqual([]);
    const site = await as(t, bizAdmin).get(`/api/v1/sites/${businessSiteId}/assignable-roles`).expect(200);
    expect(keysOf(site.body.items)).toEqual(['worker', 'leader']);
    const denied = await as(t, bizAdmin).post('/api/auth/axeda/invitation/create', {
      email: 'otro.admin@example.com',
      scope: { type: 'business', id: businessId },
      roleIds: [x.roleId('business-admin')],
    });
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('TEMPORA_GRANT_FORBIDDEN');
  });

  it('un rol solo se da en su nivel: un líder no se nombra en el negocio', async () => {
    const r = await as(t, x.adminA).post('/api/auth/axeda/invitation/create', {
      email: 'lider.en.negocio@example.com',
      scope: { type: 'business', id: businessId },
      roleIds: [x.roleId('leader')],
    });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('TEMPORA_ROLE_PLACE');
  });

  it('el líder solo puede ofrecer trabajador en su sede (nunca líder ni administrador)', async () => {
    const r = await as(t, x.leaderA1).get(`/api/v1/sites/${x.siteA1.id}/assignable-roles`).expect(200);
    expect(keysOf(r.body.items)).toEqual(['worker']);
  });

  it('lo que se ofrece coincide con lo que el servidor permite al invitar', async () => {
    const offered = await as(t, x.leaderA1).get(`/api/v1/sites/${x.siteA1.id}/assignable-roles`).expect(200);
    for (const [i, role] of (offered.body.items as Item[]).entries()) {
      await as(t, x.leaderA1)
        .post('/api/auth/axeda/invitation/create', {
          email: `ofrecido${i}@example.com`,
          scope: { type: 'site', id: x.siteA1.id },
          roleIds: [role.id],
        })
        .expect(200);
    }
    // Y un rol que no se ofreció sí lo rechaza.
    const leaderRole = x.roleId('leader');
    expect(offered.body.items.map((r: Item) => r.id)).not.toContain(leaderRole);
    const denied = await as(t, x.leaderA1).post('/api/auth/axeda/invitation/create', {
      email: 'no.ofrecido@example.com',
      scope: { type: 'site', id: x.siteA1.id },
      roleIds: [leaderRole],
    });
    expect(denied.status).toBe(403);
  });

  it('en una sede ajena el líder no puede ver los roles', async () => {
    await as(t, x.leaderA1).get(`/api/v1/sites/${x.siteA2.id}/assignable-roles`).expect(403);
  });

  it('el líder no consulta roles a nivel compañía ni negocio', async () => {
    await as(t, x.leaderA1).get(`/api/v1/companies/${x.companyA.id}/assignable-roles`).expect(403);
    await as(t, x.leaderA1).get(`/api/v1/businesses/${businessId}/assignable-roles`).expect(403);
  });

  it('el trabajador no ve los roles asignables', async () => {
    await as(t, x.workerA1).get(`/api/v1/sites/${x.siteA1.id}/assignable-roles`).expect(403);
  });

  it('no cruza compañías ni negocios', async () => {
    await as(t, x.adminB).get(`/api/v1/companies/${x.companyA.id}/assignable-roles`).expect(403);
    await as(t, x.adminB).get(`/api/v1/sites/${x.siteA1.id}/assignable-roles`).expect(403);
    await as(t, bizAdmin).get(`/api/v1/companies/${x.companyA.id}/assignable-roles`).expect(403);
    await as(t, bizAdmin).get(`/api/v1/sites/${x.siteA1.id}/assignable-roles`).expect(403);
  });

  it('exige sesión', async () => {
    const { default: request } = await import('supertest');
    await request(t.server).get(`/api/v1/companies/${x.companyA.id}/assignable-roles`).expect(401);
  });
});
