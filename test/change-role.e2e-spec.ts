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
/** Un negocio de la compañía A: el administrador de negocio y RH viven en un negocio (ADR 0033). */
let businessA: string;

type Assignment = { id: string; roleKey: string; scope: { type: string; id: string } };
const changeRole = (by: TestUser, userId: string, body: object) =>
  as(t, by).post(`/api/v1/companies/${x.companyA.id}/employees/${userId}/change-role`, body);
const assign = (u: TestUser, roleId: string, scope: { type: 'company' | 'business' | 'site'; id: string }) =>
  t.auth.axeda.assignments.assign(x.owner.actor, { userId: u.userId, roleId, scope });
const assignmentsOf = async (userId: string) => {
  const r = await as(t, x.adminA).get(`/api/v1/companies/${x.companyA.id}/employees/${userId}`).expect(200);
  return r.body.assignments as Assignment[];
};
const newUser = (name: string, n: number) => createUser(t, name, { ip: `10.61.0.${n}` });

beforeAll(async () => {
  t = await startApp();
  x = await createTenants(t);
  businessA = (
    await t.auth.axeda.businesses.create(x.owner.actor, x.companyA.id, { slug: 'roles', name: 'Roles' })
  ).id;
});
afterAll(async () => {
  await t?.close();
});

describe('Cambio de rol', () => {
  it('el administrador de compañía cambia a un trabajador a líder en su sede', async () => {
    const u = await newUser('rolA', 1);
    const created = await assign(u, x.roleId('worker'), { type: 'site', id: x.siteA1.id });
    const r = await changeRole(x.adminA, u.userId, {
      assignmentId: created.id,
      roleId: x.roleId('leader'),
      reason: 'Ascenso por desempeño',
    }).expect(200);
    expect(r.body.assignments).toEqual([
      expect.objectContaining({ roleKey: 'leader', scope: { type: 'site', id: x.siteA1.id } }),
    ]);
    // El rol anterior ya no vale: queda uno solo.
    expect(await assignmentsOf(u.userId)).toHaveLength(1);
  });

  it('deja constancia en la bitácora, con el motivo', async () => {
    const u = await newUser('rolAudit', 2);
    const created = await assign(u, x.roleId('worker'), { type: 'site', id: x.siteA1.id });
    await changeRole(x.adminA, u.userId, {
      assignmentId: created.id,
      roleId: x.roleId('leader'),
      reason: 'Cubre la vacante',
    }).expect(200);
    const audit = await as(t, x.adminA)
      .get(`/api/v1/companies/${x.companyA.id}/audit?action=employee.role.change&targetId=${u.userId}`)
      .expect(200);
    expect(audit.body).toHaveLength(1);
    expect(audit.body[0]).toMatchObject({
      action: 'employee.role.change',
      actorUserId: x.adminA.userId,
      reason: 'Cubre la vacante',
      before: expect.objectContaining({ roleKey: 'worker' }),
      after: expect.objectContaining({ roleKey: 'leader', scopeId: x.siteA1.id }),
    });
  });

  it('no deja un rol que no tiene sentido en ese lugar (administrador de negocio en una sede)', async () => {
    const u = await newUser('rolLugar', 3);
    const created = await assign(u, x.roleId('worker'), { type: 'site', id: x.siteA1.id });
    const r = await changeRole(x.adminA, u.userId, {
      assignmentId: created.id,
      roleId: x.roleId('business-admin'),
    }).expect(422);
    expect(r.body.code).toBe('TEMPORA_EMPLOYEE_ROLE_NOT_FITTING');
    expect((await assignmentsOf(u.userId))[0]?.roleKey).toBe('worker');
  });

  it('rechaza dar el rol que ya tiene en ese lugar', async () => {
    const u = await newUser('rolRepetido', 4);
    const created = await assign(u, x.roleId('worker'), { type: 'site', id: x.siteA1.id });
    await assign(u, x.roleId('leader'), { type: 'site', id: x.siteA1.id });
    const r = await changeRole(x.adminA, u.userId, {
      assignmentId: created.id,
      roleId: x.roleId('leader'),
    }).expect(409);
    expect(r.body.code).toBe('TEMPORA_EMPLOYEE_ALREADY_HAS_ROLE');
    expect(await assignmentsOf(u.userId)).toHaveLength(2);
  });

  it('cambia un rol de nivel negocio (de recursos humanos a administrador de negocio)', async () => {
    const u = await newUser('rolCompania', 9);
    const created = await assign(u, x.roleId('hr'), { type: 'business', id: businessA });
    const r = await changeRole(x.adminA, u.userId, {
      assignmentId: created.id,
      roleId: x.roleId('business-admin'),
    }).expect(200);
    expect(r.body.assignments).toEqual([
      expect.objectContaining({ roleKey: 'business-admin', scope: { type: 'business', id: businessA } }),
    ]);
  });

  it('puede pasar a la persona a otro lugar: de trabajador en una sede a RH de un negocio', async () => {
    const u = await newUser('rolAscenso', 10);
    const created = await assign(u, x.roleId('worker'), { type: 'site', id: x.siteA1.id });
    const r = await changeRole(x.adminA, u.userId, {
      assignmentId: created.id,
      roleId: x.roleId('hr'),
      scope: { type: 'business', id: businessA },
      reason: 'Pasa a recursos humanos',
    }).expect(200);
    expect(r.body.assignments).toEqual([
      expect.objectContaining({ roleKey: 'hr', scope: { type: 'business', id: businessA } }),
    ]);
    const audit = await as(t, x.adminA)
      .get(`/api/v1/companies/${x.companyA.id}/audit?action=employee.role.change&targetId=${u.userId}`)
      .expect(200);
    expect(audit.body[0]).toMatchObject({
      before: expect.objectContaining({ roleKey: 'worker', scopeType: 'site' }),
      after: expect.objectContaining({ roleKey: 'hr', scopeType: 'business', scopeId: businessA }),
    });
  });

  it('el lugar nuevo debe ser de la compañía de la ruta y tener sentido para el rol', async () => {
    const u = await newUser('rolLugarNuevo', 11);
    const created = await assign(u, x.roleId('worker'), { type: 'site', id: x.siteA1.id });
    const foreign = await changeRole(x.adminA, u.userId, {
      assignmentId: created.id,
      roleId: x.roleId('worker'),
      scope: { type: 'site', id: x.siteB1.id },
    }).expect(422);
    expect(foreign.body.code).toBe('TEMPORA_EMPLOYEE_PLACE_NOT_IN_SCOPE');
    const otherCompany = await changeRole(x.adminA, u.userId, {
      assignmentId: created.id,
      roleId: x.roleId('hr'),
      scope: { type: 'company', id: x.companyB.id },
    }).expect(422);
    expect(otherCompany.body.code).toBe('TEMPORA_EMPLOYEE_PLACE_NOT_IN_SCOPE');
    const nonsense = await changeRole(x.adminA, u.userId, {
      assignmentId: created.id,
      roleId: x.roleId('hr'),
      scope: { type: 'site', id: x.siteA2.id },
    }).expect(422);
    expect(nonsense.body.code).toBe('TEMPORA_EMPLOYEE_ROLE_NOT_FITTING');
    // Nada cambió.
    expect((await assignmentsOf(u.userId)).map((a) => a.roleKey)).toEqual(['worker']);
  });

  it('nadie se cambia el rol a sí mismo', async () => {
    const created = await assign(x.adminA, x.roleId('worker'), { type: 'site', id: x.siteA1.id });
    const r = await changeRole(x.adminA, x.adminA.userId, {
      assignmentId: created.id,
      roleId: x.roleId('leader'),
    }).expect(422);
    expect(r.body.code).toBe('TEMPORA_EMPLOYEE_SELF_CHANGE_ROLE');
  });

  it('una asignación de otra persona o inexistente es 404', async () => {
    const u = await newUser('rolAjeno', 5);
    const other = await newUser('rolOtro', 6);
    const theirs = await assign(other, x.roleId('worker'), { type: 'site', id: x.siteA1.id });
    await assign(u, x.roleId('worker'), { type: 'site', id: x.siteA1.id });
    await changeRole(x.adminA, u.userId, { assignmentId: theirs.id, roleId: x.roleId('leader') }).expect(404);
    await changeRole(x.adminA, u.userId, { assignmentId: 'no-existe', roleId: x.roleId('leader') }).expect(
      404,
    );
  });

  it('un líder no puede subir a alguien a líder (política de roles)', async () => {
    const lead = await newUser('rolLider', 7);
    await assign(lead, x.roleId('leader'), { type: 'site', id: x.siteA1.id });
    const u = await newUser('rolSube', 8);
    const created = await assign(u, x.roleId('worker'), { type: 'site', id: x.siteA1.id });
    await changeRole(lead, u.userId, { assignmentId: created.id, roleId: x.roleId('leader') }).expect(403);
    expect((await assignmentsOf(u.userId))[0]?.roleKey).toBe('worker');
  });
});
