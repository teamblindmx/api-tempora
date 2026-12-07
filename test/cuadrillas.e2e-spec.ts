import { writeFileSync } from 'node:fs';
import pg from 'pg';
import type request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { RoleKey } from '../src/auth/permissions.js';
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

/**
 * Semana 11 (ADR 0020): cuadrillas con sus días de descanso (regla 16), exportación a PDF y los
 * contadores de intentos en la base. Sede A1: 08:00 a 17:00 en CDMX (UTC-6), descansa en domingo.
 * El sábado 5 de diciembre de 2026 descansa la cuadrilla "Turno A"; el domingo 6, la sede.
 */

let t: TestApp;
let x: Tenants;
let clock: Clock;
let ana: TestUser;
let beto: TestUser;
let carla: TestUser;
let encargado: TestUser;
let workerB1: TestUser;
let turnoA: string;

const SITE = { latitude: 20.676667, longitude: -103.347222 };
const NEAR = { latitude: 20.6768, longitude: -103.3474, accuracyM: 12 };
const A1 = { ...SITE, radiusM: 300, shiftStart: '08:00', shiftEnd: '17:00' };

const setNow = (iso: string) => {
  clock.now = () => new Date(iso);
};
const site = () => x.siteA1.id;
const leader = () => x.leaderA1;
const path = (p: string, siteId = site()) => `/api/v1/sites/${siteId}${p}`;
const crews = () => as(t, leader()).get(path('/crews')).expect(200);
const statusOf = (body: { entries: { person: { userId: string }; status: string }[] }, u: TestUser) =>
  body.entries.find((e) => e.person.userId === u.userId)?.status;

const tryCode = (i: number) =>
  as(t, beto).post(path('/attendance/check-in'), { code: String(200000 + i), location: NEAR });

/** Lo que guardó la API para una compañía (con RLS, como la API). */
async function companyQuery<T extends pg.QueryResultRow>(companyId: string, sql: string) {
  const c = new pg.Client({ connectionString: inject('env')['DATABASE_URL'] });
  await c.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SELECT set_config('app.company_id', $1, true)`, [companyId]);
    return (await c.query<T>(sql)).rows;
  } finally {
    await c.query('ROLLBACK');
    await c.end();
  }
}

/** Con el dueño de la base, para el esquema auth. */
async function ownerQuery<T extends pg.QueryResultRow>(sql: string) {
  const c = new pg.Client({ connectionString: inject('env')['DATABASE_URL_OWNER'] });
  await c.connect();
  try {
    return (await c.query<T>(sql)).rows;
  } finally {
    await c.end();
  }
}

const binary = (r: request.Test) =>
  r.buffer(true).parse((res, cb) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
  });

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
  ana = await createUser(t, 'Ana', { ip: '10.11.0.1' });
  beto = await createUser(t, 'Beto', { ip: '10.11.0.2' });
  carla = await createUser(t, 'Carla', { ip: '10.11.0.3' });
  encargado = await createUser(t, 'encargado', { ip: '10.11.0.4' });
  workerB1 = await createUser(t, 'workerB1', { ip: '10.11.0.5' });
  for (const u of [ana, beto, carla]) await assign(u, 'worker', site());
  await assign(encargado, 'acting-leader', site());
  await assign(workerB1, 'worker', x.siteB1.id);
  await as(t, x.adminA).put(path(''), A1).expect(200);
  await as(t, x.adminA).put(path('', x.siteA2.id), SITE).expect(200);
  await acceptPrivacy(t, site(), ana, beto, carla);
});
afterAll(async () => {
  await t?.close();
});

describe('Cuadrillas (regla 16)', () => {
  it('el líder crea una cuadrilla con sus descansos; el trabajador y el encargado no', async () => {
    setNow('2026-12-04T15:00:00Z');
    const r = await as(t, leader())
      .post(path('/crews'), { name: 'Turno A', restDays: [6] })
      .expect(201);
    expect(r.body).toMatchObject({
      siteId: site(),
      name: 'Turno A',
      restDays: [6],
      createdBy: leader().userId,
    });
    turnoA = r.body.id;
    const dup = await as(t, leader()).post(path('/crews'), { name: 'Turno A', restDays: [0] });
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe('TEMPORA_CREW_EXISTS');
    await as(t, leader())
      .post(path('/crews'), { name: 'Sin descanso', restDays: [0, 1, 2, 3, 4, 5, 6] })
      .expect(400);
    await as(t, ana)
      .post(path('/crews'), { name: 'Mía', restDays: [1] })
      .expect(403);
    await as(t, encargado)
      .post(path('/crews'), { name: 'Mía', restDays: [1] })
      .expect(403);
    await as(t, x.adminB).get(path('/crews')).expect(403);

    const list = (await crews()).body;
    expect(list.siteRestDays).toEqual([0]);
    expect(list.items).toHaveLength(1);
    expect(list.withoutCrew.map((p: { userId: string }) => p.userId)).toEqual(
      expect.arrayContaining([ana.userId, beto.userId, carla.userId]),
    );
  });

  it('pone, mueve y quita gente; solo de la sede, nunca a uno mismo; se borra vacía', async () => {
    const put = (crewId: string, u: { userId: string }, by: TestUser = leader()) =>
      as(t, by).put(path(`/crews/${crewId}/members/${u.userId}`));
    const added = await put(turnoA, ana).expect(200);
    expect(added.body).toMatchObject({ crewId: turnoA, userId: ana.userId, movedFrom: null });
    await put(turnoA, leader()).expect(403);
    expect((await put(turnoA, workerB1)).body.code).toBe('TEMPORA_NOT_SITE_EMPLOYEE');

    const b = (
      await as(t, leader())
        .post(path('/crews'), { name: 'Turno B', restDays: [3] })
        .expect(201)
    ).body.id as string;
    const moved = await put(b, ana).expect(200);
    expect(moved.body.movedFrom).toBe(turnoA);
    const full = await as(t, leader()).delete(path(`/crews/${b}`));
    expect(full.status).toBe(409);
    expect(full.body.code).toBe('TEMPORA_CREW_NOT_EMPTY');
    await as(t, leader())
      .delete(path(`/crews/${b}/members/${ana.userId}`))
      .expect(204);
    await as(t, leader())
      .delete(path(`/crews/${b}/members/${ana.userId}`))
      .expect(404);
    await as(t, leader())
      .delete(path(`/crews/${b}`))
      .expect(204);

    await put(turnoA, ana).expect(200);
    await put(turnoA, carla).expect(200);
    const list = (await crews()).body;
    expect(list.items).toHaveLength(1);
    expect(list.items[0].members.map((p: { name: string }) => p.name)).toEqual(['Ana', 'Carla']);
    expect(list.withoutCrew.map((p: { userId: string }) => p.userId)).not.toContain(ana.userId);
  });

  it('en el panel, quien descansa no falta: el sábado Ana, el domingo Beto', async () => {
    setNow('2026-12-06T20:00:00Z');
    const sat = (await as(t, leader()).get(path('/attendance/day?date=2026-12-05')).expect(200)).body;
    expect(statusOf(sat, ana)).toBe('day-off');
    expect(statusOf(sat, beto)).toBe('missing');
    expect(sat.summary.dayOff).toBeGreaterThanOrEqual(1);
    const sun = (await as(t, leader()).get(path('/attendance/day?date=2026-12-06')).expect(200)).body;
    expect(statusOf(sun, ana)).toBe('missing');
    expect(statusOf(sun, beto)).toBe('day-off');
  });

  it('las faltas y el calendario siguen los descansos de su cuadrilla', async () => {
    setNow('2026-12-07T15:00:00Z');
    const justify = (u: TestUser, workDate: string) =>
      as(t, u).post(path('/justifications'), { workDate, kind: 'absence', reason: 'Cita médica' });
    const rest = await justify(ana, '2026-12-05');
    expect(rest.status).toBe(422);
    expect(rest.body.code).toBe('TEMPORA_JUSTIFICATION_INVALID');
    await justify(ana, '2026-12-06').expect(201);
    await justify(beto, '2026-12-05').expect(201);

    // El líder registra que Ana sí vino en su sábado de descanso.
    await as(t, leader())
      .post(path('/attendance/manual/check-in'), {
        userId: ana.userId,
        comment: 'Vino a cubrir inventario',
        at: '2026-12-05T08:00:00-06:00',
      })
      .expect(201);
    const cal = (
      await as(t, leader())
        .get(path(`/attendance/users/${ana.userId}/calendar?month=2026-12`))
        .expect(200)
    ).body;
    const day = (d: string) => cal.days.find((c: { date: string }) => c.date === d);
    expect(day('2026-12-05')).toMatchObject({ dayType: 'rest', workday: false });
    expect(day('2026-12-06')).toMatchObject({ dayType: 'sunday', workday: true });
    expect(cal.totals.restDaysWorked).toBe(1);
  });

  it('al cambiar de sede sale de su cuadrilla', async () => {
    setNow('2026-12-07T15:00:00Z');
    await as(t, x.adminA)
      .post(path(`/employees/${carla.userId}/transfer`), {
        toSiteId: x.siteA2.id,
        reason: 'Se abre turno allá',
      })
      .expect(201);
    const list = (await crews()).body;
    expect(list.items[0].members.map((p: { userId: string }) => p.userId)).toEqual([ana.userId]);
  });

  it('todo queda en la auditoría', async () => {
    const rows = await companyQuery<{ action: string }>(
      x.companyA.id,
      `SELECT action FROM app.audit_log WHERE action LIKE 'crew.%' ORDER BY id`,
    );
    expect(rows.map((r) => r.action)).toEqual([
      'crew.create',
      'crew.member.add',
      'crew.create',
      'crew.member.move',
      'crew.member.remove',
      'crew.delete',
      'crew.member.add',
      'crew.member.add',
    ]);
  });
});

describe('Exportación a PDF', () => {
  it('quien exporta baja el PDF de la sede; el líder no; queda en la auditoría', async () => {
    setNow('2026-12-07T23:30:00Z');
    const res = await binary(
      as(t, x.adminA).get(path('/attendance/export/pdf?from=2026-12-01&to=2026-12-07')),
    ).expect(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-disposition']).toBe(
      'attachment; filename="tempora-asistencia-2026-12-01-a-2026-12-07.pdf"',
    );
    const pdf = res.body as Buffer;
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.length).toBeGreaterThan(2000);
    // Para mirarlo a mano: TEMPORA_PDF_OUT=/ruta/archivo.pdf npm run test:e2e
    if (process.env['TEMPORA_PDF_OUT']) writeFileSync(process.env['TEMPORA_PDF_OUT'], pdf);

    await as(t, leader()).get(path('/attendance/export/pdf?from=2026-12-01&to=2026-12-07')).expect(403);
    await as(t, ana).get(path('/attendance/export/pdf?from=2026-12-01&to=2026-12-07')).expect(403);
    const bad = await as(t, x.adminA).get(path('/attendance/export/pdf?from=2026-12-07&to=2026-12-01'));
    expect(bad.status).toBe(422);
    const audit = await companyQuery<{ after: { format: string } }>(
      x.companyA.id,
      `SELECT after FROM app.audit_log WHERE action = 'attendance.export' ORDER BY id`,
    );
    expect(audit.at(-1)!.after.format).toBe('pdf');
  });

  it('el administrador lo baja de toda la compañía; otra compañía no', async () => {
    const res = await binary(
      as(t, x.adminA).get(
        `/api/v1/companies/${x.companyA.id}/attendance/export/pdf?from=2026-12-01&to=2026-12-07`,
      ),
    ).expect(200);
    expect((res.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
    await as(t, x.adminB)
      .get(`/api/v1/companies/${x.companyA.id}/attendance/export/pdf?from=2026-12-01&to=2026-12-07`)
      .expect(403);
  });
});

describe('Contadores de intentos en la base', () => {
  it('el tope de entrada se cuenta en la base y se reinicia al pasar el minuto', async () => {
    setNow('2026-12-08T14:00:00Z');
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await tryCode(i)).status);
    expect(statuses.slice(0, 10).every((s) => s !== 429)).toBe(true);
    expect(statuses[10]).toBe(429);
    // La llave es un hash (ruta y persona) que arma @nestjs/throttler; en esta compañía solo Beto intentó.
    const rows = await companyQuery<{ count: number }>(
      x.companyA.id,
      `SELECT count FROM app.attempt_counter`,
    );
    expect(rows).toEqual([{ count: 11 }]);

    setNow('2026-12-08T14:01:01Z');
    expect((await tryCode(99)).status).not.toBe(429);
  });

  it('los límites de Better Auth también quedan en la base', async () => {
    const rows = await ownerQuery<{ key: string }>(`SELECT key FROM auth."rateLimit"`);
    expect(rows.some((r) => r.key.includes('/sign-in/email'))).toBe(true);
  });
});
