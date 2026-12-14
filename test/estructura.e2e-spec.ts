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

/*
 * Jerarquía de roles (ADR 0033): compañía → propietario; negocio → administrador (obligatorio) y RH
 * (opcional); sede → líder (obligatorio). Solo un nivel más alto nombra o cambia al de abajo.
 */

let t: TestApp;
let x: Tenants;
let n = 0;
const newUser = (name: string) => createUser(t, name, { ip: `10.77.0.${++n}` });
/** Alguien de la compañía A (trabajador en Guadalajara), elegible como administrador o RH. */
const memberOfA = async (name: string) => {
  const u = await newUser(name);
  await t.auth.axeda.assignments.assign(x.owner.actor, {
    userId: u.userId,
    roleId: x.roleId('worker'),
    scope: { type: 'site', id: x.siteA1.id },
  });
  return u;
};
const heads = async (path: string) => (await as(t, x.adminA).get(path).expect(200)).body;

beforeAll(async () => {
  t = await startApp();
  x = await createTenants(t);
});
afterAll(async () => {
  await t?.close();
});

describe('Negocio con su administrador', () => {
  let businessId: string;
  let admin: TestUser;
  let admin2: TestUser;
  let hr: TestUser;
  let siteId: string;
  let worker: TestUser;

  it('el propietario crea el negocio con su administrador y RH en un paso', async () => {
    admin = await memberOfA('AdminUno');
    hr = await memberOfA('RitaRH');
    const r = await as(t, x.adminA).post(`/api/v1/companies/${x.companyA.id}/businesses`, {
      name: 'Construcción Norte',
      adminUserId: admin.userId,
      hrUserId: hr.userId,
    });
    expect(r.status, r.text).toBe(201);
    businessId = r.body.id;
    expect(r.body).toMatchObject({
      name: 'Construcción Norte',
      admins: [{ userId: admin.userId, name: 'AdminUno' }],
      hr: [{ userId: hr.userId }],
    });
    expect(await heads(`/api/v1/businesses/${businessId}/heads`)).toMatchObject({
      admins: [{ userId: admin.userId }],
      hr: [{ userId: hr.userId }],
    });
    const audit = await as(t, x.adminA)
      .get(`/api/v1/companies/${x.companyA.id}/audit?action=business.create&targetId=${businessId}`)
      .expect(200);
    expect(audit.body[0].after).toMatchObject({ adminUserId: admin.userId, hrUserId: hr.userId });
  });

  it('el administrador es obligatorio y debe ser de la compañía (o quien crea el negocio)', async () => {
    const path = `/api/v1/companies/${x.companyA.id}/businesses`;
    const missing = await as(t, x.adminA).post(path, { name: 'Sin admin' });
    expect(missing.status).toBe(400);
    const stranger = await newUser('Ajeno');
    const foreign = await as(t, x.adminA).post(path, { name: 'Con ajeno', adminUserId: stranger.userId });
    expect(foreign.status).toBe(422);
    expect(foreign.body.code).toBe('TEMPORA_PERSON_NOT_HERE');
    // Nada quedó a medias.
    const { rows } = await t.auth.pool.query(`SELECT 1 FROM "axedaBusiness" WHERE name = 'Con ajeno'`);
    expect(rows).toHaveLength(0);
    const self = await as(t, x.adminA).post(path, { name: 'Lo administro yo', adminUserId: x.adminA.userId });
    expect(self.status).toBe(201);
  });

  it('el administrador ve solo su negocio y no crea negocios ni se nombra a otro igual', async () => {
    await as(t, admin).get(`/api/v1/businesses/${businessId}/employees`).expect(200);
    await as(t, admin).get(`/api/v1/companies/${x.companyA.id}/employees`).expect(403);
    const create = await as(t, admin).post(`/api/v1/companies/${x.companyA.id}/businesses`, {
      name: 'Otro',
      adminUserId: admin.userId,
    });
    expect(create.status).toBe(403);
    const other = await memberOfA('OtroAdmin');
    const change = await as(t, admin).put(`/api/v1/businesses/${businessId}/admin`, { userId: other.userId });
    expect(change.status).toBe(403);
    const setHr = await as(t, admin).put(`/api/v1/businesses/${businessId}/hr`, { userId: other.userId });
    expect(setHr.status).toBe(403);
  });

  it('el administrador crea sedes con su líder obligatorio', async () => {
    const path = `/api/v1/businesses/${businessId}/sites`;
    expect((await as(t, admin).post(path, { name: 'Obra 1' })).status).toBe(400);
    const r = await as(t, admin).post(path, { name: 'Obra 1', leaderUserId: admin.userId });
    expect(r.status, r.text).toBe(201);
    siteId = r.body.id;
    expect(r.body.leaders).toEqual([{ userId: admin.userId, name: 'AdminUno' }]);
  });

  it('el administrador cambia al líder; el líder no se cambia a sí mismo ni a otro', async () => {
    worker = await newUser('WendyObra');
    await as(t, admin)
      .post('/api/auth/axeda/assignment/create', {
        userId: worker.userId,
        roleId: x.roleId('worker'),
        scope: { type: 'site', id: siteId },
      })
      .expect(200);
    const r = await as(t, admin).put(`/api/v1/sites/${siteId}/leader`, {
      userId: worker.userId,
      reason: 'Encabeza la obra',
    });
    expect(r.status, r.text).toBe(200);
    expect(r.body.leaders).toEqual([{ userId: worker.userId, name: 'WendyObra' }]);
    // El administrador ya veía la sede desde el negocio: no se queda como trabajador.
    const { rows } = await t.auth.pool.query(
      `SELECT 1 FROM "axedaAssignment" WHERE "userId" = $1 AND "scopeType" = 'site' AND "scopeId" = $2`,
      [admin.userId, siteId],
    );
    expect(rows).toHaveLength(0);

    const other = await memberOfA('OtroLider');
    await as(t, worker).put(`/api/v1/sites/${siteId}/leader`, { userId: other.userId }).expect(403);
    // El líder ve su sede, no el negocio.
    await as(t, worker).get(`/api/v1/sites/${siteId}/heads`).expect(200);
    await as(t, worker).get(`/api/v1/businesses/${businessId}/heads`).expect(403);
  });

  it('el líder que se reemplaza sigue en la sede como trabajador', async () => {
    const next = await newUser('NuevoLider');
    await as(t, x.adminA)
      .post('/api/auth/axeda/assignment/create', {
        userId: next.userId,
        roleId: x.roleId('worker'),
        scope: { type: 'site', id: siteId },
      })
      .expect(200);
    await as(t, x.adminA).put(`/api/v1/sites/${siteId}/leader`, { userId: next.userId }).expect(200);
    const person = await as(t, admin).get(`/api/v1/sites/${siteId}/employees/${worker.userId}`).expect(200);
    expect(person.body.assignments.map((a: { roleKey: string }) => a.roleKey).toSorted()).toEqual(['worker']);
    // Y vuelve a ser líder para lo que sigue.
    await as(t, admin).put(`/api/v1/sites/${siteId}/leader`, { userId: worker.userId }).expect(200);
  });

  it('una sede no se queda sin líder ni un negocio sin administrador', async () => {
    const leaderAssignment = (
      await t.auth.pool.query<{ id: string }>(
        `SELECT a.id FROM "axedaAssignment" a JOIN "axedaRole" r ON r.id = a."roleId"
          WHERE r.key = 'leader' AND a."scopeType" = 'site' AND a."scopeId" = $1`,
        [siteId],
      )
    ).rows[0]!.id;
    const revoke = await as(t, admin).post('/api/auth/axeda/assignment/revoke', { id: leaderAssignment });
    expect(revoke.status).toBe(409);
    expect(revoke.body).toMatchObject({
      code: 'TEMPORA_PLACE_NEEDS_HEAD',
      details: { type: 'site', id: siteId },
    });

    const offboard = await as(t, admin).post(
      `/api/v1/businesses/${businessId}/employees/${worker.userId}/offboard`,
      {
        reason: 'Se va',
      },
    );
    expect(offboard.status).toBe(409);
    expect(offboard.body.code).toBe('TEMPORA_PLACE_NEEDS_HEAD');

    const offboardAdmin = await as(t, x.adminA).post(
      `/api/v1/companies/${x.companyA.id}/employees/${admin.userId}/offboard`,
      { reason: 'Se va' },
    );
    expect(offboardAdmin.status).toBe(409);
    expect(offboardAdmin.body.details).toEqual({ type: 'business', id: businessId });
  });

  it('el propietario cambia al administrador y a RH (opcional)', async () => {
    admin2 = await memberOfA('AdminDos');
    const r = await as(t, x.adminA).put(`/api/v1/businesses/${businessId}/admin`, {
      userId: admin2.userId,
      reason: 'Relevo',
    });
    expect(r.status, r.text).toBe(200);
    expect(r.body.admins).toEqual([{ userId: admin2.userId, name: 'AdminDos' }]);
    await as(t, admin).get(`/api/v1/businesses/${businessId}/employees`).expect(403);
    await as(t, admin2).get(`/api/v1/businesses/${businessId}/employees`).expect(200);

    const noHr = await as(t, x.adminA).put(`/api/v1/businesses/${businessId}/hr`, { userId: null });
    expect(noHr.body.hr).toEqual([]);
    const audit = await as(t, x.adminA)
      .get(`/api/v1/companies/${x.companyA.id}/audit?action=business.admin.change&targetId=${businessId}`)
      .expect(200);
    expect(audit.body[0]).toMatchObject({
      before: { adminUserIds: [admin.userId] },
      after: { adminUserId: admin2.userId },
      reason: 'Relevo',
    });
  });
});
