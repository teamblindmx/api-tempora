import { strFromU8, unzipSync } from 'fflate';
import type request from 'supertest';
import pg from 'pg';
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
 * Semana 9 (ADR 0018): horas extra dobles y triples por semana de nómina, aviso de tope, ajustes de
 * la compañía y comisiones (regla 11). Sede A1: 08:00 a 17:00 en CDMX (UTC-6, cierre 23:00Z),
 * tolerancia de 10 minutos. El lunes 30 de noviembre de 2026 empieza la semana de nómina por omisión.
 */

let t: TestApp;
let x: Tenants;
let clock: Clock;
let beto: TestUser;
let carla: TestUser;
let dani: TestUser;
let eva: TestUser;
let encargado: TestUser;
let workerB1: TestUser;

const NEAR = { latitude: 20.6768, longitude: -103.3474, accuracyM: 12 };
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
const leader = () => x.leaderA1;

async function checkIn(user: TestUser, iso: string) {
  setNow(iso);
  const code = (
    await as(t, leader()).post(`/api/v1/sites/${site()}/daily-code`, { ttlMinutes: 30 }).expect(201)
  ).body.code as string;
  return as(t, user)
    .post(`/api/v1/sites/${site()}/attendance/check-in`, { code, location: NEAR })
    .expect(201);
}
function checkOut(user: TestUser, iso: string, body: object = {}) {
  setNow(iso);
  return as(t, user).post(`/api/v1/sites/${site()}/attendance/check-out`, { location: NEAR, ...body });
}
/** Un día de 08:00 a 17:00 más `extraMin` minutos (en UTC: 14:00Z a 23:00Z + extra). */
async function workDay(user: TestUser, date: string, extraMin: number) {
  await checkIn(user, `${date}T14:00:00Z`);
  const out = new Date(Date.parse(`${date}T23:00:00Z`) + extraMin * 60_000).toISOString();
  await checkOut(user, out).expect(200);
}
const week = (date: string) => as(t, leader()).get(`/api/v1/sites/${site()}/overtime/week?date=${date}`);
const personIn = (body: { items: { person: { userId: string } }[] }, u: TestUser) =>
  body.items.find((i) => i.person.userId === u.userId) as unknown as Record<string, unknown> & {
    totals: Record<string, number>;
    days: Record<string, unknown>[];
  };
const notices = () => as(t, leader()).get(`/api/v1/sites/${site()}/notices?status=all`).expect(200);
const commission = (by: TestUser, body: object) =>
  as(t, by).post(`/api/v1/sites/${site()}/commissions`, body);

/** Acciones de auditoría de comisiones de una compañía (con RLS, como la API). */
async function auditOf(companyId: string) {
  const c = new pg.Client({ connectionString: inject('env')['DATABASE_URL'] });
  await c.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SELECT set_config('app.company_id', $1, true)`, [companyId]);
    return (
      await c.query<{ action: string }>(`SELECT action FROM app.audit_log WHERE action LIKE 'commission.%'`)
    ).rows;
  } finally {
    await c.query('ROLLBACK');
    await c.end();
  }
}

const binary = (r: request.Test) =>
  r.buffer(true).parse((res, cb) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
  });
const xlsxText = (body: Buffer) =>
  Object.entries(unzipSync(new Uint8Array(body)))
    .filter(([name]) => name.startsWith('xl/') && name.endsWith('.xml'))
    .map(([, data]) => strFromU8(data))
    .join('\n');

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
  beto = await createUser(t, 'Beto', { ip: '10.9.0.1' });
  carla = await createUser(t, 'Carla', { ip: '10.9.0.2' });
  dani = await createUser(t, 'Dani', { ip: '10.9.0.3' });
  eva = await createUser(t, 'Eva', { ip: '10.9.0.4' });
  encargado = await createUser(t, 'encargado', { ip: '10.9.0.5' });
  workerB1 = await createUser(t, 'workerB1', { ip: '10.9.0.6' });
  for (const u of [beto, carla, dani, eva]) await assign(u, 'worker', site());
  await assign(encargado, 'acting-leader', site());
  await assign(workerB1, 'worker', x.siteB1.id);
  await as(t, x.adminA).put(`/api/v1/sites/${site()}`, A1).expect(200);
  await acceptPrivacy(t, site(), beto, carla, dani, eva);
});
afterAll(async () => {
  await t?.close();
});

describe('Horas extra dobles y triples (regla 15)', () => {
  it('suma la semana de nómina: 2 + 3 + 3 horas son dobles y el aviso dice "near"', async () => {
    await workDay(beto, '2026-11-30', 120);
    await workDay(beto, '2026-12-01', 180);
    await workDay(beto, '2026-12-02', 180);

    const res = await week('2026-12-02').expect(200);
    expect(res.body).toMatchObject({
      weekStart: '2026-11-30',
      weekEnd: '2026-12-06',
      payrollWeekStart: 1,
      limits: { doublePerDayMinutes: 180, doublePerWeekMinutes: 540, nearLimitMinutes: 60 },
    });
    const b = personIn(res.body, beto);
    expect(b.totals).toEqual({
      extraMinutes: 480,
      authorizedMinutes: 0,
      unauthorizedMinutes: 480,
      doubleMinutes: 480,
      tripleMinutes: 0,
    });
    expect(b).toMatchObject({ doubleRemainingMinutes: 60, limit: 'near' });

    const n = (await notices()).body.items.filter(
      (i: { kind: string; person: { userId: string } }) =>
        i.kind === 'overtime-limit' && i.person.userId === beto.userId,
    );
    expect(n).toHaveLength(1);
    expect(n[0]).toMatchObject({ workDate: '2026-11-30', detail: ['near'], readAt: null });
  });

  it('al pasar de 9 horas en la semana, lo demás es triple y el mismo aviso sube a "reached"', async () => {
    await workDay(beto, '2026-12-03', 120);
    const b = personIn((await week('2026-12-03').expect(200)).body, beto);
    expect(b.days.at(-1)).toMatchObject({ date: '2026-12-03', doubleMinutes: 60, tripleMinutes: 60 });
    expect(b.totals).toMatchObject({ doubleMinutes: 540, tripleMinutes: 60 });
    expect(b).toMatchObject({ doubleRemainingMinutes: 0, limit: 'reached' });
    const n = (await notices()).body.items.filter(
      (i: { kind: string; person: { userId: string } }) =>
        i.kind === 'overtime-limit' && i.person.userId === beto.userId,
    );
    expect(n).toHaveLength(1);
    expect(n[0].detail).toEqual(['reached']);
  });

  it('más de 3 horas en un día ya son triples, aunque la semana tenga dobles de sobra', async () => {
    await workDay(eva, '2026-12-01', 240);
    const e = personIn((await week('2026-12-01').expect(200)).body, eva);
    expect(e.totals).toMatchObject({ doubleMinutes: 180, tripleMinutes: 60 });
    expect(e.limit).toBe('reached');
  });

  it('la salida que registra el líder a mano también avisa', async () => {
    setNow('2026-12-02T16:00:00Z');
    const manual = { userId: dani.userId, comment: 'Olvidó marcar ayer' };
    await as(t, leader())
      .post(`/api/v1/sites/${site()}/attendance/manual/check-in`, { ...manual, at: '2026-12-01T14:00:00Z' })
      .expect(201);
    await as(t, leader())
      .post(`/api/v1/sites/${site()}/attendance/manual/check-out`, {
        ...manual,
        workDate: '2026-12-01',
        at: '2026-12-02T03:30:00Z',
      })
      .expect(200);
    const n = (await notices()).body.items.filter(
      (i: { kind: string; person: { userId: string } }) =>
        i.kind === 'overtime-limit' && i.person.userId === dani.userId,
    );
    expect(n).toMatchObject([{ workDate: '2026-11-30', detail: ['reached'] }]);
  });

  it('la semana de nómina se configura por compañía (solo el administrador) y cambia el corte', async () => {
    const get = await as(t, x.adminA).get(`/api/v1/companies/${x.companyA.id}/settings`).expect(200);
    expect(get.body).toMatchObject({ companyId: x.companyA.id, payrollWeekStart: 1, updatedAt: null });
    await as(t, leader())
      .put(`/api/v1/companies/${x.companyA.id}/settings`, { payrollWeekStart: 3 })
      .expect(403);
    await as(t, x.adminA)
      .put(`/api/v1/companies/${x.companyA.id}/settings`, { payrollWeekStart: 7 })
      .expect(400);
    const put = await as(t, x.adminA)
      .put(`/api/v1/companies/${x.companyA.id}/settings`, { payrollWeekStart: 3 })
      .expect(200);
    expect(put.body).toMatchObject({ payrollWeekStart: 3, updatedBy: x.adminA.userId });

    // Semana de miércoles a martes: el jueves 3 solo suma el miércoles 2 (3 h) y el jueves (2 h).
    const res = await week('2026-12-03').expect(200);
    expect(res.body).toMatchObject({ weekStart: '2026-12-02', weekEnd: '2026-12-08', payrollWeekStart: 3 });
    const b = personIn(res.body, beto);
    expect(b.totals).toMatchObject({ extraMinutes: 300, doubleMinutes: 300, tripleMinutes: 0 });
    expect(b.limit).toBe('ok');

    await as(t, x.adminA)
      .put(`/api/v1/companies/${x.companyA.id}/settings`, { payrollWeekStart: 1 })
      .expect(200);
  });

  it('el trabajador y el encargado no ven la semana de otros; la otra compañía tampoco', async () => {
    await as(t, beto).get(`/api/v1/sites/${site()}/overtime/week`).expect(403);
    await as(t, x.adminB).get(`/api/v1/sites/${site()}/overtime/week`).expect(403);
    await as(t, encargado).get(`/api/v1/sites/${site()}/overtime/week`).expect(200);
  });
});

describe('Comisiones (regla 11)', () => {
  it('el líder marca una comisión; el trabajador llega tarde y no cuenta como retardo', async () => {
    setNow('2026-12-07T13:00:00Z');
    const c = await commission(leader(), {
      userId: carla.userId,
      startsAt: '2026-12-07T08:00:00-06:00',
      endsAt: '2026-12-07T11:00:00-06:00',
      reason: 'Entrega de material con el cliente',
    }).expect(201);
    expect(c.body).toMatchObject({
      userId: carla.userId,
      workDate: '2026-12-07',
      startsAt: '2026-12-07T14:00:00.000Z',
      endsAt: '2026-12-07T17:00:00.000Z',
      assignedBy: leader().userId,
      cancelledAt: null,
    });

    const r = await checkIn(carla, '2026-12-07T17:30:00Z');
    expect(r.body).toMatchObject({ late: false, lateExcused: true, lateMinutes: 210 });
    expect(r.body.commission).toMatchObject({ id: c.body.id });

    const panel = await as(t, leader())
      .get(`/api/v1/sites/${site()}/attendance/day?date=2026-12-07`)
      .expect(200);
    expect(panel.body.summary.late).toBe(0);
  });

  it('una comisión de la tarde no excusa llegar tarde en la mañana', async () => {
    setNow('2026-12-08T13:00:00Z');
    await commission(leader(), {
      userId: eva.userId,
      startsAt: '2026-12-08T19:00:00Z',
      reason: 'Visita a proveedor por la tarde',
    }).expect(201);
    const r = await checkIn(eva, '2026-12-08T15:00:00Z');
    expect(r.body).toMatchObject({ late: true, lateExcused: false });

    // Estando en comisión hasta el cierre, sale antes sin motivo y no va a revisión por horario.
    const out = await checkOut(eva, '2026-12-08T19:30:00Z').expect(200);
    expect(out.body.checkOutKind).toBe('early');
    expect(out.body.checkOutReason).toBe('En comisión: Visita a proveedor por la tarde');
    expect(out.body.reviewReasons).not.toContain('exit:off-schedule');
  });

  it('sin jornada, el día en comisión no es falta: panel y calendario lo muestran como comisión', async () => {
    setNow('2026-12-09T13:00:00Z');
    await commission(leader(), {
      userId: dani.userId,
      startsAt: '2026-12-09T08:00:00-06:00',
      reason: 'Capacitación en la oficina central',
    }).expect(201);
    setNow('2026-12-09T18:00:00Z');
    const panel = await as(t, leader()).get(`/api/v1/sites/${site()}/attendance/day`).expect(200);
    const d = panel.body.entries.find((e: { person: { userId: string } }) => e.person.userId === dani.userId);
    expect(d).toMatchObject({ status: 'commission', record: null });
    expect(d.commission).toMatchObject({ reason: 'Capacitación en la oficina central', endsAt: null });
    expect(panel.body.summary).toMatchObject({ commission: 1 });

    const cal = await as(t, dani)
      .get(`/api/v1/sites/${site()}/attendance/me/calendar?month=2026-12`)
      .expect(200);
    const day = cal.body.days.find((c: { date: string }) => c.date === '2026-12-09');
    expect(day).toMatchObject({ status: 'commission', record: null });
    expect(cal.body.totals.commissionDays).toBe(1);

    const me = await as(t, dani).get(`/api/v1/sites/${site()}/attendance/me`).expect(200);
    expect(me.body.commission).toMatchObject({ workDate: '2026-12-09' });
  });

  it('una vigente por persona y día; se cancela con motivo y se puede marcar otra', async () => {
    setNow('2026-12-09T19:00:00Z');
    const body = { userId: dani.userId, startsAt: '2026-12-09T14:00:00Z', reason: 'Otra comisión' };
    const dup = await commission(leader(), body).expect(409);
    expect(dup.body.code).toBe('TEMPORA_COMMISSION_EXISTS');

    const list = await as(t, leader()).get(`/api/v1/sites/${site()}/commissions`).expect(200);
    const mine = list.body.items.find((i: { person: { userId: string } }) => i.person.userId === dani.userId);
    await as(t, leader())
      .post(`/api/v1/sites/${site()}/commissions/${mine.commission.id}/cancel`, { reason: 'x' })
      .expect(400);
    const cancelled = await as(t, leader())
      .post(`/api/v1/sites/${site()}/commissions/${mine.commission.id}/cancel`, {
        reason: 'Se marcó por error',
      })
      .expect(200);
    expect(cancelled.body).toMatchObject({
      cancelledBy: leader().userId,
      cancelReason: 'Se marcó por error',
    });
    const again = await as(t, leader())
      .post(`/api/v1/sites/${site()}/commissions/${mine.commission.id}/cancel`, {
        reason: 'Se marcó por error',
      })
      .expect(409);
    expect(again.body.code).toBe('TEMPORA_COMMISSION_CANCELLED');
    await commission(leader(), body).expect(201);

    const audit = await auditOf(x.companyA.id);
    expect(audit.map((a) => a.action)).toEqual(
      expect.arrayContaining(['commission.assign', 'commission.cancel']),
    );
  });

  it('solo el líder: ni el encargado ni el trabajador; no a sí mismo ni a alguien de otra sede', async () => {
    setNow('2026-12-10T13:00:00Z');
    const body = { userId: beto.userId, startsAt: '2026-12-10T14:00:00Z', reason: 'Visita a obra' };
    await commission(encargado, body).expect(403);
    await commission(carla, body).expect(403);
    const self = await commission(leader(), { ...body, userId: leader().userId });
    expect(self.status).toBe(403);
    const other = await commission(leader(), { ...body, userId: workerB1.userId }).expect(422);
    expect(other.body.code).toBe('TEMPORA_NOT_SITE_EMPLOYEE');
    const order = await commission(leader(), { ...body, endsAt: '2026-12-10T13:00:00Z' }).expect(422);
    expect(order.body.code).toBe('TEMPORA_COMMISSION_INVALID');
    const far = await commission(leader(), { ...body, startsAt: '2026-12-30T14:00:00Z' }).expect(422);
    expect(far.body.code).toBe('TEMPORA_COMMISSION_INVALID');
  });
});

describe('Exportación (ADR 0018)', () => {
  it('el Excel trae dobles y triples por día y en el resumen, y la hoja de comisiones', async () => {
    setNow('2026-12-10T18:00:00Z');
    const res = await binary(
      as(t, x.adminA).get(`/api/v1/sites/${site()}/attendance/export?from=2026-11-30&to=2026-12-09`),
    ).expect(200);
    const text = xlsxText(res.body as Buffer);
    for (const s of [
      'Extra dobles (horas)',
      'Extra triples (horas)',
      'Días en comisión sin jornada',
      'Horas en comisión',
      'Otra comisión',
      'Entrega de material con el cliente',
      'retardo excusado',
    ]) {
      expect(text).toContain(s);
    }
  });
});
