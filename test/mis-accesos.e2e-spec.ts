import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { as, createTenants, createUser, query, startApp, type Tenants, type TestApp } from './helpers.js';

let t: TestApp;
let x: Tenants;

beforeAll(async () => {
  t = await startApp();
  x = await createTenants(t);
});
afterAll(async () => {
  await t?.close();
});

const myAccess = (user: Parameters<typeof as>[1]) => as(t, user).get('/api/auth/tempora/my-access');

describe('Mis accesos en Mi perfil', () => {
  it('muestra el rol y la sede con su compañía a quien trabaja en una sede', async () => {
    const res = await myAccess(x.leaderA1).expect(200);
    expect(res.body.items).toEqual([
      {
        id: expect.any(String),
        role: 'Líder',
        scope: 'site',
        company: 'Acme Industrial',
        business: null,
        site: 'Guadalajara',
        expiresAt: null,
        // Una sede no abarca nada más.
        groups: [],
      },
    ]);
  });

  it('muestra la compañía con sus sedes a quien la administra', async () => {
    const res = await myAccess(x.adminA).expect(200);
    expect(res.body.items).toMatchObject([
      { role: 'Administrador de compañía', scope: 'company', company: 'Acme Industrial', site: null },
    ]);
    // Las sedes sin negocio van juntas, en un grupo sin nombre. Nada de la compañía B.
    const loose = res.body.items[0].groups.find((g: { id: string | null }) => g.id === null);
    expect(loose.sites.map((s: { name: string }) => s.name)).toEqual(['Guadalajara', 'Monterrey']);
    expect(JSON.stringify(res.body)).not.toContain('Sonora');
  });

  it('pone el negocio de la sede y no muestra lo vencido ni lo de otra persona', async () => {
    const { axeda } = t.auth;
    const business = await axeda.businesses.create(x.owner.actor, x.companyA.id, {
      slug: `accesos-${Date.now()}`,
      name: 'Negocio Norte',
    });
    const site = await axeda.sites.create(x.owner.actor, x.companyA.id, {
      slug: `accesos-${Date.now()}`,
      name: 'Planta Norte',
      businessId: business.id,
    });
    const rosa = await createUser(t, 'rosaAccesos', { ip: '10.40.0.1' });
    const assign = (
      key: Parameters<Tenants['roleId']>[0],
      scope: { type: 'site' | 'business'; id: string },
    ) => axeda.assignments.assign(x.owner.actor, { userId: rosa.userId, roleId: x.roleId(key), scope });
    await assign('worker', { type: 'site', id: site.id });
    await assign('business-admin', { type: 'business', id: business.id });
    const expired = await assign('acting-leader', { type: 'site', id: x.siteA1.id });
    await query(
      'auth',
      `UPDATE "axedaAssignment" SET "expiresAt" = now() - interval '1 hour' WHERE id = $1`,
      [expired.id],
    );

    const res = await myAccess(rosa).expect(200);
    expect(res.body.items).toMatchObject([
      {
        role: 'Trabajador',
        scope: 'site',
        company: 'Acme Industrial',
        business: 'Negocio Norte',
        site: 'Planta Norte',
      },
      {
        role: 'Administrador de negocio',
        scope: 'business',
        company: 'Acme Industrial',
        business: 'Negocio Norte',
        site: null,
      },
    ]);
    expect(res.body.items[1].groups).toEqual([
      { id: business.id, name: 'Negocio Norte', sites: [{ id: site.id, name: 'Planta Norte' }] },
    ]);
    // Quien administra la compañía ve el negocio nuevo con su sede.
    const admin = await myAccess(x.adminA).expect(200);
    expect(admin.body.items[0].groups).toContainEqual({
      id: business.id,
      name: 'Negocio Norte',
      sites: [{ id: site.id, name: 'Planta Norte' }],
    });
    // Nada de lo de otras personas en la misma compañía.
    expect(JSON.stringify(res.body)).not.toContain('Guadalajara');
  });

  it('pide sesión', async () => {
    await request(t.server).get('/api/auth/tempora/my-access').expect(401);
  });
});
