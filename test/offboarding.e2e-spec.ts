import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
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
let customRoleId: string;

type Assignment = { id: string; roleKey: string; scope: { type: string; id: string } };
const offboard = (by: TestUser, companyId: string, userId: string, body: object = {}) =>
  as(t, by).post(`/api/v1/companies/${companyId}/employees/${userId}/offboard`, body);
const assignmentsOf = async (companyId: string, userId: string) => {
  const r = await as(t, x.adminA).get(`/api/v1/companies/${companyId}/employees/${userId}`);
  return r.status === 200 ? (r.body.assignments as Assignment[]) : null;
};
const assign = (u: TestUser, roleId: string, scope: { type: 'company' | 'business' | 'site'; id: string }) =>
  t.auth.axeda.assignments.assign(x.owner.actor, { userId: u.userId, roleId, scope });
const newUser = (name: string, n: number) => createUser(t, name, { ip: `10.60.0.${n}` });

beforeAll(async () => {
  t = await startApp();
  x = await createTenants(t);
  const { axeda } = t.auth;
  const business = await axeda.businesses.create(x.owner.actor, x.companyA.id, {
    slug: `baja-${Date.now()}`,
    name: 'Negocio Baja',
  });
  businessId = business.id;
  const site = await axeda.sites.create(x.owner.actor, x.companyA.id, {
    slug: `baja-planta-${Date.now()}`,
    name: 'Planta Baja',
    businessId,
  });
  businessSiteId = site.id;
  bizAdmin = await newUser('bajabiz', 1);
  await assign(bizAdmin, x.roleId('business-admin'), { type: 'business', id: businessId });
  const custom = await axeda.roles.create(x.owner.actor, {
    key: `custom-baja-${Date.now()}`,
    name: 'Rol a la medida',
    permissions: ['attendance:read'],
  });
  customRoleId = custom.id;
});
afterAll(async () => {
  await t?.close();
});

describe('Baja de personas', () => {
  it('el administrador de compañía quita todos los roles de la persona en la compañía', async () => {
    const u = await newUser('bajaA', 2);
    await assign(u, x.roleId('worker'), { type: 'site', id: x.siteA1.id });
    await assign(u, x.roleId('worker'), { type: 'site', id: x.siteA2.id });
    const before = await t.auth.axeda.resolveTarget({ type: 'site', id: x.siteA1.id });
    expect(await t.auth.axeda.can({ userId: u.userId }, 'attendance:mark', before!)).toBe(true);
    const r = await offboard(x.adminA, x.companyA.id, u.userId, { reason: 'Renuncia' }).expect(200);
    expect(r.body.userId).toBe(u.userId);
    expect(r.body.revoked).toHaveLength(2);
    expect(r.body.revoked.map((a: Assignment) => a.scope.id).toSorted()).toEqual(
      [x.siteA1.id, x.siteA2.id].toSorted(),
    );
    expect(r.body.skipped).toEqual([]);
    // Ya no es de la compañía: no aparece ni entra a las sedes.
    expect(await assignmentsOf(x.companyA.id, u.userId)).toBeNull();
    const target = await t.auth.axeda.resolveTarget({ type: 'site', id: x.siteA1.id });
    expect(target).not.toBeNull();
    expect(await t.auth.axeda.can({ userId: u.userId }, 'attendance:mark', target!)).toBe(false);
  });

  it('deja constancia en la bitácora, con el motivo', async () => {
    const u = await newUser('bajaAudit', 3);
    await assign(u, x.roleId('worker'), { type: 'site', id: x.siteA1.id });
    await offboard(x.adminA, x.companyA.id, u.userId, { reason: 'Fin de contrato' }).expect(200);
    const audit = await as(t, x.adminA)
      .get(`/api/v1/companies/${x.companyA.id}/audit?action=employee.offboard&targetId=${u.userId}`)
      .expect(200);
    expect(audit.body).toHaveLength(1);
    expect(audit.body[0]).toMatchObject({
      action: 'employee.offboard',
      actorUserId: x.adminA.userId,
      reason: 'Fin de contrato',
      after: { revoked: [expect.objectContaining({ roleKey: 'worker', scopeId: x.siteA1.id })], skipped: [] },
    });
  });

  it('conserva los datos de recursos humanos de la persona', async () => {
    const u = await newUser('bajaRH', 4);
    await assign(u, x.roleId('worker'), { type: 'site', id: x.siteA1.id });
    await as(t, x.adminA)
      .put(`/api/v1/companies/${x.companyA.id}/employees/${u.userId}`, { department: 'Almacén' })
      .expect(200);
    await offboard(x.adminA, x.companyA.id, u.userId).expect(200);
    const { rows } = await t.auth.pool.query(`SELECT 1 FROM "user" WHERE id = $1`, [u.userId]);
    expect(rows).toHaveLength(1);
    // Si vuelve a ser parte de la compañía, sus datos siguen ahí.
    await assign(u, x.roleId('worker'), { type: 'site', id: x.siteA1.id });
    const back = await as(t, x.adminA)
      .get(`/api/v1/companies/${x.companyA.id}/employees/${u.userId}`)
      .expect(200);
    expect(back.body.profile).toMatchObject({ department: 'Almacén' });
  });

  it('el administrador de negocio solo quita lo que es de su negocio', async () => {
    const u = await newUser('bajaBiz', 5);
    await assign(u, x.roleId('worker'), { type: 'site', id: businessSiteId });
    await assign(u, x.roleId('worker'), { type: 'site', id: x.siteA1.id });
    const r = await as(t, bizAdmin)
      .post(`/api/v1/businesses/${businessId}/employees/${u.userId}/offboard`, {})
      .expect(200);
    expect(r.body.revoked.map((a: Assignment) => a.scope.id)).toEqual([businessSiteId]);
    // Su asignación en otra sede de la compañía no se toca.
    const left = await assignmentsOf(x.companyA.id, u.userId);
    expect(left?.map((a) => a.scope.id)).toEqual([x.siteA1.id]);
  });

  it('un rol que quien da de baja no puede quitar se reporta aparte; el resto sí se quita', async () => {
    const u = await newUser('bajaMixto', 6);
    await assign(u, x.roleId('worker'), { type: 'site', id: businessSiteId });
    await assign(u, customRoleId, { type: 'business', id: businessId });
    const r = await as(t, bizAdmin)
      .post(`/api/v1/businesses/${businessId}/employees/${u.userId}/offboard`, {})
      .expect(200);
    expect(r.body.revoked.map((a: Assignment) => a.roleKey)).toEqual(['worker']);
    expect(r.body.skipped).toEqual([expect.objectContaining({ reason: 'not-allowed' })]);
    // El administrador de compañía sí puede quitarlo.
    const rest = await offboard(x.adminA, x.companyA.id, u.userId).expect(200);
    expect(rest.body.revoked).toHaveLength(1);
    expect(await assignmentsOf(x.companyA.id, u.userId)).toBeNull();
  });

  it('si no puede quitar ninguno, es 403 y no cambia nada', async () => {
    const u = await newUser('bajaSolo', 7);
    await assign(u, customRoleId, { type: 'business', id: businessId });
    const r = await as(t, bizAdmin)
      .post(`/api/v1/businesses/${businessId}/employees/${u.userId}/offboard`, {})
      .expect(403);
    expect(r.body.code).toBe('TEMPORA_GRANT_FORBIDDEN');
    expect(await assignmentsOf(x.companyA.id, u.userId)).toHaveLength(1);
  });

  it('nadie se da de baja a sí mismo', async () => {
    const r = await offboard(x.adminA, x.companyA.id, x.adminA.userId).expect(422);
    expect(r.body.code).toBe('TEMPORA_EMPLOYEE_SELF_OFFBOARD');
    expect(await assignmentsOf(x.companyA.id, x.adminA.userId)).not.toBeNull();
  });

  it('quien no es de ese lugar da 404, igual que si no existiera', async () => {
    const stranger = await newUser('bajaAjeno', 8);
    expect((await offboard(x.adminA, x.companyA.id, stranger.userId).expect(404)).body.code).toBe(
      'TEMPORA_EMPLOYEE_NOT_FOUND',
    );
    await offboard(x.adminA, x.companyA.id, 'no-existe').expect(404);
    // Una persona de la compañía A tampoco se da de baja desde el negocio si no tiene nada ahí.
    await as(t, bizAdmin)
      .post(`/api/v1/businesses/${businessId}/employees/${x.workerA1.userId}/offboard`, {})
      .expect(404);
  });

  it('no cruza compañías y exige permiso de gestión de personas', async () => {
    const u = await newUser('bajaCruce', 9);
    await assign(u, x.roleId('worker'), { type: 'site', id: x.siteA1.id });
    await offboard(x.adminB, x.companyA.id, u.userId).expect(403);
    await offboard(x.adminB, x.companyB.id, u.userId).expect(404);
    for (const who of [x.leaderA1, x.workerA1, x.owner]) {
      await offboard(who, x.companyA.id, u.userId).expect(403);
    }
    await request(t.server)
      .post(`/api/v1/companies/${x.companyA.id}/employees/${u.userId}/offboard`)
      .expect(401);
    expect(await assignmentsOf(x.companyA.id, u.userId)).toHaveLength(1);
  });

  it('el motivo es opcional, pero no puede ir vacío ni pasarse de largo', async () => {
    const u = await newUser('bajaMotivo', 10);
    await assign(u, x.roleId('worker'), { type: 'site', id: x.siteA1.id });
    await offboard(x.adminA, x.companyA.id, u.userId, { reason: '' }).expect(400);
    await offboard(x.adminA, x.companyA.id, u.userId, { reason: 'x'.repeat(501) }).expect(400);
    await offboard(x.adminA, x.companyA.id, u.userId).expect(200);
  });
});
