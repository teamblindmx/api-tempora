import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RoleKey } from '../src/auth/permissions.js';
import { Clock } from '../src/common/clock.js';
import {
  ownerRollback,
  acceptPrivacy,
  as,
  createTenants,
  createUser,
  startApp,
  type Tenants,
  type TestApp,
  type TestUser,
} from './helpers.js';

/**
 * Semana 10 (ADR 0019): justificaciones con disputa ante Recursos Humanos (regla 12), cambio de sede
 * con historial y aviso (regla 14) y encargado con reglas (misma sede, uno a la vez, a lo más un
 * día). Sede A1: 08:00 a 17:00 en CDMX (UTC-6). El lunes 7 de diciembre de 2026 nadie vino.
 */

let t: TestApp;
let x: Tenants;
let clock: Clock;
let ana: TestUser;
let beto: TestUser;
let carla: TestUser;
let dani: TestUser;
let eva: TestUser;
let fer: TestUser;
let mover: TestUser;
let rh: TestUser;

const SITE = { latitude: 20.676667, longitude: -103.347222 };
const NEAR = { latitude: 20.6768, longitude: -103.3474, accuracyM: 12 };
const A1 = { ...SITE, radiusM: 300, shiftStart: '08:00', shiftEnd: '17:00' };

const setNow = (iso: string) => {
  clock.now = () => new Date(iso);
};
const site = () => x.siteA1.id;
const leader = () => x.leaderA1;
const path = (p: string, siteId = site()) => `/api/v1/sites/${siteId}${p}`;
const justify = (u: TestUser, body: object) => as(t, u).post(path('/justifications'), body);
const forWorker = (by: TestUser, body: object) => as(t, by).post(path('/justifications/for-worker'), body);
const act = (u: TestUser, id: string, verb: string, body: object = {}) =>
  as(t, u).post(path(`/justifications/${id}/${verb}`), body);
/** Los avisos de la sede como los ve `viewer` (cada rol ve los suyos, ADR 0031). */
const notices = (siteId = site(), viewer = leader()) =>
  as(t, viewer).get(path('/notices?status=all', siteId)).expect(200);
const noticesOf = async (kind: string, u: TestUser, siteId = site(), viewer = leader()) =>
  (await notices(siteId, viewer)).body.items.filter(
    (i: { kind: string; person: { userId: string } }) => i.kind === kind && i.person.userId === u.userId,
  ) as { detail: string[]; justificationId: string | null; readAt: string | null }[];
const designate = (by: TestUser, body: object) => as(t, by).post(path('/acting-leaders'), body);
const can = async (u: TestUser, permission: string, siteId = site()) => {
  const target = await t.auth.axeda.resolveTarget({ type: 'site', id: siteId });
  return t.auth.axeda.can({ userId: u.userId }, permission, target!);
};

beforeAll(async () => {
  t = await startApp();
  x = await createTenants(t);
  clock = t.app.get(Clock);
  const assign = (u: TestUser, key: RoleKey, siteId: string) =>
    t.auth.axeda.assignments.assign(x.owner.actor, {
      userId: u.userId,
      roleId: x.roleId(key),
      scope: { type: 'site', id: siteId },
    });
  ana = await createUser(t, 'Ana', { ip: '10.10.0.1' });
  beto = await createUser(t, 'Beto', { ip: '10.10.0.2' });
  carla = await createUser(t, 'Carla', { ip: '10.10.0.3' });
  dani = await createUser(t, 'Dani', { ip: '10.10.0.4' });
  eva = await createUser(t, 'Eva', { ip: '10.10.0.5' });
  fer = await createUser(t, 'Fer', { ip: '10.10.0.6' });
  mover = await createUser(t, 'Mario', { ip: '10.10.0.7' });
  rh = await createUser(t, 'Rita', { ip: '10.10.0.8' });
  for (const u of [ana, beto, carla, dani, eva, fer, mover]) await assign(u, 'worker', site());
  await t.auth.axeda.assignments.assign(x.owner.actor, {
    userId: rh.userId,
    roleId: x.roleId('hr'),
    scope: { type: 'company', id: x.companyA.id },
  });
  await as(t, x.adminA).put(`/api/v1/sites/${x.siteA1.id}`, A1).expect(200);
  await as(t, x.adminA).put(`/api/v1/sites/${x.siteA2.id}`, SITE).expect(200);
  await as(t, x.adminB).put(`/api/v1/sites/${x.siteB1.id}`, A1).expect(200);
  await acceptPrivacy(t, site(), ana, beto, carla, dani, eva, fer, mover);
});
afterAll(async () => {
  await t?.close();
});

describe('Justificaciones con disputa (regla 12)', () => {
  let anaId: string;

  it('rechazada por el líder, el trabajador la lleva a RH y RH recibe aviso', async () => {
    setNow('2026-12-08T15:00:00Z');
    anaId = (
      await justify(ana, { workDate: '2026-12-07', kind: 'absence', reason: 'Cita en el IMSS' }).expect(201)
    ).body.id;
    setNow('2026-12-08T16:00:00Z');
    const rejected = await act(leader(), anaId, 'reject', { comment: 'No trajo comprobante' }).expect(200);
    expect(rejected.body).toMatchObject({ status: 'rejected', author: 'worker', disputable: true });

    // Solo la trabajadora la disputa.
    expect((await act(beto, anaId, 'dispute', { comment: 'Yo la defiendo' })).status).toBe(403);
    setNow('2026-12-09T15:00:00Z');
    const disputed = await act(ana, anaId, 'dispute', { comment: 'Sí llevé el comprobante, lo tiene RH' });
    expect(disputed.status).toBe(200);
    expect(disputed.body).toMatchObject({
      status: 'disputed',
      disputedBy: ana.userId,
      disputedAt: '2026-12-09T15:00:00.000Z',
      disputeComment: 'Sí llevé el comprobante, lo tiene RH',
      disputable: false,
    });
    const n = await noticesOf('justification-dispute', ana, site(), rh);
    expect(n).toHaveLength(1);
    // La disputa es de RH (ADR 0031): el líder ya no la ve en sus avisos.
    expect(await noticesOf('justification-dispute', ana)).toHaveLength(0);
    expect(n[0]).toMatchObject({ justificationId: anaId, readAt: null });
    // Dos veces no.
    expect((await act(ana, anaId, 'dispute', { comment: 'Otra vez la disputo' })).status).toBe(409);
  });

  it('RH ve la bandeja de la compañía y decide; es final', async () => {
    // Ni el líder ni la trabajadora deciden; otra compañía tampoco ve la bandeja.
    await act(leader(), anaId, 'arbitrate', { decision: 'approved', comment: 'Me equivoqué' }).expect(403);
    await as(t, leader()).get(`/api/v1/companies/${x.companyA.id}/justifications/disputed`).expect(403);
    await as(t, x.adminB).get(`/api/v1/companies/${x.companyA.id}/justifications/disputed`).expect(403);

    const inbox = await as(t, rh)
      .get(`/api/v1/companies/${x.companyA.id}/justifications/disputed`)
      .expect(200);
    expect(inbox.body.items).toHaveLength(1);
    expect(inbox.body.items[0]).toMatchObject({
      id: anaId,
      siteName: 'Guadalajara',
      person: { userId: ana.userId, name: 'Ana' },
    });

    setNow('2026-12-10T15:00:00Z');
    const done = await act(rh, anaId, 'arbitrate', {
      decision: 'approved',
      comment: 'El comprobante del IMSS está en el expediente',
    }).expect(200);
    expect(done.body).toMatchObject({
      status: 'approved',
      arbitratedBy: rh.userId,
      arbitratedAt: '2026-12-10T15:00:00.000Z',
      arbitrationComment: 'El comprobante del IMSS está en el expediente',
      resolvedBy: leader().userId,
    });
    expect(
      (await act(rh, anaId, 'arbitrate', { decision: 'rejected', comment: 'Lo pensé mejor' })).status,
    ).toBe(409);
    expect((await act(ana, anaId, 'dispute', { comment: 'Ya la ganamos' })).status).toBe(409);
    expect((await noticesOf('justification-dispute', ana, site(), rh))[0]!.readAt).not.toBeNull();
    const after = await as(t, rh)
      .get(`/api/v1/companies/${x.companyA.id}/justifications/disputed`)
      .expect(200);
    expect(after.body.items).toHaveLength(0);
  });

  it('el líder escribe por el trabajador; el trabajador la confirma y queda aprobada', async () => {
    setNow('2026-12-08T15:00:00Z');
    await forWorker(leader(), {
      userId: leader().userId,
      workDate: '2026-12-07',
      kind: 'absence',
      reason: 'Yo mismo',
    }).expect(403);
    await forWorker(leader(), {
      userId: x.workerA1.userId,
      workDate: '2026-12-07',
      kind: 'absence',
      reason: 'Sí está',
    }).expect(201);
    const j = await forWorker(leader(), {
      userId: beto.userId,
      workDate: '2026-12-07',
      kind: 'absence',
      reason: 'Lo mandé a la otra bodega',
    }).expect(201);
    expect(j.body).toMatchObject({
      status: 'pending',
      author: 'leader',
      submittedBy: leader().userId,
      userId: beto.userId,
      disputable: true,
    });
    // Nadie más la resuelve: ni quien la escribió ni el administrador.
    expect((await act(leader(), j.body.id, 'approve', { comment: 'Aprobada' })).status).toBe(403);
    const admin = await act(x.adminA, j.body.id, 'approve', { comment: 'Aprobada' });
    expect(admin.status).toBe(409);
    expect(admin.body.code).toBe('TEMPORA_JUSTIFICATION_WRONG_PARTY');
    expect((await act(ana, j.body.id, 'confirm')).status).toBe(409);

    const ok = await act(beto, j.body.id, 'confirm').expect(200);
    expect(ok.body).toMatchObject({ status: 'approved', resolvedBy: beto.userId, disputable: false });
    expect((await act(beto, j.body.id, 'confirm')).status).toBe(409);
  });

  it('o la disputa, y RH la rechaza', async () => {
    setNow('2026-12-08T15:00:00Z');
    const j = await forWorker(leader(), {
      userId: carla.userId,
      workDate: '2026-12-07',
      kind: 'absence',
      reason: 'Faltó sin avisar',
    }).expect(201);
    await act(carla, j.body.id, 'dispute', { comment: 'Sí avisé por WhatsApp' }).expect(200);
    // El líder es parte: tampoco decide como RH aunque tuviera el permiso (el administrador sí puede).
    const done = await act(x.adminA, j.body.id, 'arbitrate', {
      decision: 'rejected',
      comment: 'No hay mensaje en el registro',
    }).expect(200);
    expect(done.body).toMatchObject({ status: 'rejected', arbitratedBy: x.adminA.userId, resolvedBy: null });
  });

  it('se disputa a lo más 7 días después del rechazo, y solo un rechazo', async () => {
    setNow('2026-12-08T15:00:00Z');
    const j = await justify(dani, { workDate: '2026-12-07', kind: 'absence', reason: 'Me enfermé' }).expect(
      201,
    );
    const pending = await act(dani, j.body.id, 'dispute', { comment: 'Todavía no la ven' });
    expect(pending.status).toBe(409);
    expect(pending.body.code).toBe('TEMPORA_JUSTIFICATION_NOT_DISPUTABLE');
    await act(leader(), j.body.id, 'reject', { comment: 'Sin receta médica' }).expect(200);
    setNow('2026-12-15T15:00:01Z');
    const late = await act(dani, j.body.id, 'dispute', { comment: 'Ya tengo la receta' });
    expect(late.status).toBe(409);
    expect(late.body.message).toMatch(/7 días/);
  });

  it('el calendario y la lista muestran el estado "disputed"', async () => {
    setNow('2026-12-08T15:00:00Z');
    const j = await justify(eva, {
      workDate: '2026-12-07',
      kind: 'absence',
      reason: 'Trámite en el banco',
    }).expect(201);
    await act(leader(), j.body.id, 'reject', { comment: 'No es motivo válido' }).expect(200);
    await act(eva, j.body.id, 'dispute', { comment: 'Era trámite de la empresa' }).expect(200);
    const list = await as(t, leader()).get(path('/justifications?status=disputed')).expect(200);
    expect(list.body.items.map((i: { id: string }) => i.id)).toContain(j.body.id);
  });
});

describe('Cambio de sede (regla 14)', () => {
  it('solo quien administra empleados en las dos sedes; el líder no', async () => {
    setNow('2026-12-09T15:00:00Z');
    await as(t, leader())
      .post(path(`/employees/${mover.userId}/transfer`), {
        toSiteId: x.siteA2.id,
        reason: 'Falta gente allá',
      })
      .expect(403);
    for (const [toSiteId, code] of [
      [site(), 'TEMPORA_TRANSFER_INVALID'],
      [x.siteB1.id, 'TEMPORA_TRANSFER_INVALID'],
      ['no-existe', 'TEMPORA_TRANSFER_INVALID'],
    ] as const) {
      const r = await as(t, x.adminA).post(path(`/employees/${mover.userId}/transfer`), {
        toSiteId,
        reason: 'Falta gente allá',
      });
      expect(r.status, toSiteId).toBe(422);
      expect(r.body.code).toBe(code);
    }
    const nobody = await as(t, x.adminA).post(path(`/employees/${rh.userId}/transfer`), {
      toSiteId: x.siteA2.id,
      reason: 'Falta gente allá',
    });
    expect(nobody.body.code).toBe('TEMPORA_NOT_SITE_EMPLOYEE');
  });

  it('mueve sus roles, deja historial, auditoría y aviso en las dos sedes', async () => {
    setNow('2026-12-09T15:00:00Z');
    const r = await as(t, x.adminA)
      .post(path(`/employees/${mover.userId}/transfer`), {
        toSiteId: x.siteA2.id,
        reason: 'Se abre turno en Monterrey',
      })
      .expect(201);
    expect(r.body).toMatchObject({
      userId: mover.userId,
      fromSiteId: site(),
      toSiteId: x.siteA2.id,
      roleKeys: ['worker'],
      movedBy: x.adminA.userId,
      movedAt: '2026-12-09T15:00:00.000Z',
    });
    expect(await can(mover, 'attendance:mark', site())).toBe(false);
    expect(await can(mover, 'attendance:mark', x.siteA2.id)).toBe(true);

    const history = await as(t, leader()).get(path('/transfers')).expect(200);
    expect(history.body.items[0]).toMatchObject({
      id: r.body.id,
      person: { userId: mover.userId, name: 'Mario' },
      fromSiteName: 'Guadalajara',
      toSiteName: 'Monterrey',
      reason: 'Se abre turno en Monterrey',
    });
    expect((await noticesOf('site-change', mover))[0]!.detail).toEqual(['out', site(), x.siteA2.id]);
    // Monterrey no tiene líder: el aviso queda en la sede (y su administrador recibe "sede sin líder").
    const inA2 = await ownerRollback<{ detail: string[] }>(async (c) => {
      await c.query(`SELECT set_config('app.company_id', $1, true)`, [x.companyA.id]);
      return (
        await c.query(
          `SELECT detail FROM app.notice WHERE site_id = $1 AND kind = 'site-change' AND user_id = $2`,
          [x.siteA2.id, mover.userId],
        )
      ).rows;
    });
    expect(inA2[0]!.detail).toEqual(['in', site(), x.siteA2.id]);
    // El historial se filtra por persona, y la ficha lo ve desde la compañía.
    const only = await as(t, leader())
      .get(path(`/transfers?userId=${mover.userId}`))
      .expect(200);
    expect(only.body.items.map((i: { id: string }) => i.id)).toEqual([r.body.id]);
    const nobodyElse = await as(t, leader()).get(path('/transfers?userId=nadie')).expect(200);
    expect(nobodyElse.body.items).toEqual([]);
    const ofPerson = await as(t, x.adminA)
      .get(`/api/v1/companies/${x.companyA.id}/employees/${mover.userId}/transfers`)
      .expect(200);
    expect(ofPerson.body.items).toHaveLength(1);
    expect(ofPerson.body.items[0]).toMatchObject({ id: r.body.id, toSiteName: 'Monterrey' });
    await as(t, x.adminB)
      .get(`/api/v1/companies/${x.companyA.id}/employees/${mover.userId}/transfers`)
      .expect(403);
    // Ya no está en la sede de origen.
    const again = await as(t, x.adminA).post(path(`/employees/${mover.userId}/transfer`), {
      toSiteId: x.siteA2.id,
      reason: 'Otra vez a Monterrey',
    });
    expect(again.body.code).toBe('TEMPORA_NOT_SITE_EMPLOYEE');
  });

  it('quien solo tiene la sede como base (sin rol en ella) también se cambia: se mueve su sede base', async () => {
    setNow('2026-12-09T15:00:00Z');
    const boss = await createUser(t, 'Jefa', { ip: '10.10.0.9' });
    await t.auth.axeda.assignments.assign(x.owner.actor, {
      userId: boss.userId,
      roleId: x.roleId('company-admin'),
      scope: { type: 'company', id: x.companyA.id },
    });
    const profile = `/api/v1/companies/${x.companyA.id}/employees/${boss.userId}`;
    await as(t, x.adminA).put(profile, { siteId: site() }).expect(200);

    const r = await as(t, x.adminA)
      .post(path(`/employees/${boss.userId}/transfer`), {
        toSiteId: x.siteA2.id,
        reason: 'Pasa a la oficina de Monterrey',
      })
      .expect(201);
    expect(r.body).toMatchObject({
      userId: boss.userId,
      fromSiteId: site(),
      toSiteId: x.siteA2.id,
      roleKeys: [],
    });
    const moved = await as(t, x.adminA).get(profile).expect(200);
    expect(moved.body.profile.siteId).toBe(x.siteA2.id);
    // Su rol de compañía sigue igual.
    expect(moved.body.assignments).toEqual([expect.objectContaining({ roleKey: 'company-admin' })]);
  });

  it('con una jornada abierta no se mueve: primero se registra su salida', async () => {
    setNow('2026-12-09T14:00:00Z');
    const code = (await as(t, leader()).post(path('/daily-code'), { ttlMinutes: 30 }).expect(201)).body.code;
    await as(t, fer).post(path('/attendance/check-in'), { code, location: NEAR }).expect(201);
    setNow('2026-12-09T16:00:00Z');
    const r = await as(t, x.adminA).post(path(`/employees/${fer.userId}/transfer`), {
      toSiteId: x.siteA2.id,
      reason: 'Se abre turno en Monterrey',
    });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('TEMPORA_TRANSFER_OPEN_JOURNEY');
    expect(await can(fer, 'attendance:mark', site())).toBe(true);
  });
});

// Axeda compara el vencimiento de una asignación con el reloj real, no con el de la prueba (setNow): las
// fechas del encargado van en el futuro para que la prueba no dependa del día en que corre (2037 tiene el
// mismo calendario que 2026).
describe('Encargado (ADR 0019)', () => {
  let evaId: string;

  it('el líder designa a alguien de su sede, por omisión hasta el fin del día, y se avisa', async () => {
    setNow('2037-12-10T16:00:00Z'); // 10:00 en CDMX
    await designate(leader(), { userId: leader().userId, reason: 'Me voy a junta' }).expect(403);
    const outsider = await designate(leader(), { userId: mover.userId, reason: 'Me voy a junta' });
    expect(outsider.body.code).toBe('TEMPORA_NOT_SITE_EMPLOYEE');
    const tooLong = await designate(leader(), {
      userId: eva.userId,
      until: '2037-12-11T06:00:01Z',
      reason: 'Me voy a junta',
    });
    expect(tooLong.status).toBe(422);
    expect(tooLong.body.code).toBe('TEMPORA_ACTING_LEADER_INVALID');

    const r = await designate(leader(), { userId: eva.userId, reason: 'Me voy a junta' }).expect(201);
    expect(r.body).toMatchObject({
      userId: eva.userId,
      designatedBy: leader().userId,
      until: '2037-12-11T06:00:00.000Z',
      active: true,
    });
    evaId = r.body.id;
    expect(await can(eva, 'daily-code:show')).toBe(true);
    expect((await noticesOf('acting-leader', eva))[0]!.detail).toEqual([
      'designated',
      '2037-12-11T06:00:00.000Z',
    ]);
  });

  it('uno a la vez por sede, y el encargado no designa a otro', async () => {
    const dup = await designate(leader(), { userId: ana.userId, reason: 'Otro encargado' });
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe('TEMPORA_ACTING_LEADER_EXISTS');
    await designate(eva, { userId: ana.userId, reason: 'Te dejo a cargo' }).expect(403);
  });

  it('se revoca con motivo, pierde el permiso y queda en la lista', async () => {
    setNow('2037-12-10T18:00:00Z');
    await as(t, eva)
      .post(path(`/acting-leaders/${evaId}/revoke`), { reason: 'Ya regresé' })
      .expect(403);
    const r = await as(t, leader())
      .post(path(`/acting-leaders/${evaId}/revoke`), { reason: 'Ya regresé de la junta' })
      .expect(200);
    expect(r.body).toMatchObject({
      active: false,
      revokedBy: leader().userId,
      revokeReason: 'Ya regresé de la junta',
    });
    expect(await can(eva, 'daily-code:show')).toBe(false);
    const again = await as(t, leader()).post(path(`/acting-leaders/${evaId}/revoke`), { reason: 'Otra vez' });
    expect(again.body.code).toBe('TEMPORA_ACTING_LEADER_ENDED');
    expect(
      (await noticesOf('acting-leader', eva))
        .map((n) => n.detail[0] ?? '')
        .toSorted((a, b) => a.localeCompare(b)),
    ).toEqual(['designated', 'revoked']);
  });

  it('al vencer deja de contar y se puede designar a otro', async () => {
    setNow('2037-12-10T19:00:00Z');
    const short = await designate(leader(), {
      userId: ana.userId,
      until: '2037-12-10T20:00:00Z',
      reason: 'Una hora nada más',
    }).expect(201);
    setNow('2037-12-10T21:00:00Z');
    await designate(leader(), { userId: beto.userId, reason: 'Ahora le toca a Beto' }).expect(201);
    const list = await as(t, leader()).get(path('/acting-leaders')).expect(200);
    const items = list.body.items as { person: { userId: string }; actingLeader: { active: boolean } }[];
    expect(items.map((i) => [i.person.userId, i.actingLeader.active])).toEqual([
      [beto.userId, true],
      [ana.userId, false],
      [eva.userId, false],
    ]);
    expect(short.body.active).toBe(true);
  });
});
