import { strFromU8, unzipSync } from 'fflate';
import type request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RoleKey } from '../src/auth/permissions.js';
import { Clock } from '../src/common/clock.js';
import {
  as,
  createTenants,
  createUser,
  startedOn,
  startApp,
  type Tenants,
  type TestApp,
  type TestUser,
} from './helpers.js';

/**
 * ADR 0032: archivos de incidencias para CONTPAQi Nóminas y Aspel NOI. Sede A1 (Guadalajara), 08:00 a
 * 17:00 en CDMX, 10 minutos de tolerancia. Ana entró el lunes 7 de diciembre de 2026: ese día llegó a las
 * 08:20 y salió a las 19:00 (2 horas extra); el martes, miércoles y jueves no vino. Hoy es viernes 11.
 */

let t: TestApp;
let x: Tenants;
let clock: Clock;
let ana: TestUser;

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
const company = (p: string) => `/api/v1/companies/${x.companyA.id}${p}`;

const binary = (r: request.Test) =>
  r.buffer(true).parse((res, cb) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
  });
function xlsxText(body: Buffer): string {
  const files = unzipSync(new Uint8Array(body));
  return Object.entries(files)
    .filter(([name]) => name.startsWith('xl/') && name.endsWith('.xml'))
    .map(([, data]) => strFromU8(data))
    .join('\n');
}
const payroll = (u: TestUser, system: string, path = `/api/v1/sites/${site()}/attendance/export/payroll`) =>
  binary(as(t, u).get(`${path}?system=${system}&from=2026-12-07&to=2026-12-11`));

beforeAll(async () => {
  t = await startApp();
  x = await createTenants(t);
  clock = t.app.get(Clock);
  const assign = (u: TestUser, key: RoleKey) =>
    t.auth.axeda.assignments.assign(x.owner.actor, {
      userId: u.userId,
      roleId: x.roleId(key),
      scope: { type: 'site', id: site() },
    });
  ana = await createUser(t, 'Ana', { ip: '10.32.0.1' });
  await assign(ana, 'worker');
  await startedOn(ana, '2026-12-07T06:00:00Z');
  // Los demás de la sede empiezan hoy: no tienen faltas en el periodo.
  await startedOn(x.workerA1, '2026-12-11T06:00:00Z');
  await startedOn(x.leaderA1, '2026-12-11T06:00:00Z');
  await as(t, x.adminA).put(`/api/v1/sites/${site()}`, A1).expect(200);

  setNow('2026-12-08T15:00:00Z');
  const manual = (verb: 'check-in' | 'check-out', at: string) =>
    as(t, x.leaderA1)
      .post(`/api/v1/sites/${site()}/attendance/manual/${verb}`, {
        userId: ana.userId,
        comment: 'Olvidó el teléfono',
        at,
      })
      .expect(verb === 'check-in' ? 201 : 200);
  await manual('check-in', '2026-12-07T14:20:00Z');
  await manual('check-out', '2026-12-08T01:00:00Z');
  setNow('2026-12-11T18:00:00Z');
});
afterAll(async () => {
  await t?.close();
});

describe('Número de empleado y claves de nómina', () => {
  it('se captura en la ficha y es único en la compañía', async () => {
    const r = await as(t, x.adminA)
      .put(company(`/employees/${ana.userId}`), { payrollCode: 'E-001' })
      .expect(200);
    expect(r.body.profile.payrollCode).toBe('E-001');
    const taken = await as(t, x.adminA).put(company(`/employees/${x.workerA1.userId}`), {
      payrollCode: 'E-001',
    });
    expect(taken.status).toBe(409);
    expect(taken.body.code).toBe('TEMPORA_PAYROLL_CODE_TAKEN');
    await as(t, x.adminA)
      .put(company(`/employees/${x.workerA1.userId}`), { payrollCode: 'no válido' })
      .expect(400);
  });

  it('las claves de la compañía: se cambian las que se mandan y las demás quedan', async () => {
    const before = await as(t, x.adminA).get(company('/settings')).expect(200);
    expect(before.body.payrollCodes).toMatchObject({ absence: 'FINJ', overtimeDouble: 'HE2' });
    const r = await as(t, x.adminA)
      .put(company('/settings'), { payrollCodes: { absence: 'F01' } })
      .expect(200);
    expect(r.body.payrollCodes).toMatchObject({ absence: 'F01', late: 'RET', overtimeDouble: 'HE2' });
    expect(r.body.payrollWeekStart).toBe(1);
    await as(t, x.adminA)
      .put(company('/settings'), { payrollCodes: { otra: 'X' } })
      .expect(400);
  });
});

describe('Archivos para el sistema de nómina', () => {
  it('CONTPAQi: una fila por incidencia y día con el número de empleado y la captura', async () => {
    const res = await payroll(x.adminA, 'contpaqi').expect(200);
    expect(res.headers['content-type']).toContain('spreadsheetml');
    expect(res.headers['content-disposition']).toContain('tempora-contpaqi-2026-12-07-a-2026-12-11.xlsx');
    const text = xlsxText(res.body as Buffer);
    for (const s of ['Días y horas', 'Código Empleado', 'E-001', '1F01', '1RET', '2HE2', 'Revisar']) {
      expect(text).toContain(s);
    }
    // Tres faltas (martes a jueves): hoy no cuenta, el día no ha terminado. La hoja Totales las suma.
    expect(text).toMatch(/<c r="D4"[^>]*><v>3<\/v><\/c>/);
  });

  it('NOI: movimientos por concepto y faltas por día', async () => {
    const res = await payroll(x.adminA, 'noi', company('/attendance/export/payroll')).expect(200);
    const text = xlsxText(res.body as Buffer);
    for (const s of ['Movimientos', 'Faltas', 'NumTrabajador', 'E-001', 'F01', 'HE2', 'Horas extra dobles']) {
      expect(text).toContain(s);
    }
  });

  it('solo quien exporta reportes; el sistema es contpaqi o noi', async () => {
    await payroll(x.leaderA1, 'contpaqi').expect(403);
    await payroll(x.adminA, 'sap').expect(400);
  });
});

describe('Resumen del periodo antes de descargar', () => {
  const preview = (u: TestUser, path = `/api/v1/sites/${site()}/attendance/export/preview`) =>
    as(t, u).get(`${path}?from=2026-12-07&to=2026-12-11`);

  it('suma lo que llevan los archivos de nómina y dice qué falta, sin dejarlo en la auditoría', async () => {
    const exports = async () =>
      ((await as(t, x.adminA).get(company('/audit?action=attendance.export')).expect(200)).body as unknown[])
        .length;
    const before = await exports();
    const r = await preview(x.adminA, company('/attendance/export/preview')).expect(200);
    expect(r.body).toMatchObject({ from: '2026-12-07', to: '2026-12-11', records: 1 });
    expect(r.body.people).toBeGreaterThanOrEqual(1);
    expect(r.body.totals).toMatchObject({ absence: 3, late: 1, overtimeDouble: 2, overtimeTriple: 0 });
    // Ana ya tiene número de empleado: no aparece como pendiente.
    expect(r.body.warnings).not.toContainEqual(expect.objectContaining({ kind: 'no-code', name: 'Ana' }));
    expect(await exports()).toBe(before);
  });

  it('avisa de quien no tiene número de empleado', async () => {
    await as(t, x.adminA)
      .put(company(`/employees/${ana.userId}`), { payrollCode: null })
      .expect(200);
    const r = await preview(x.adminA).expect(200);
    expect(r.body.warnings).toContainEqual(
      expect.objectContaining({ kind: 'no-code', name: 'Ana', dates: [] }),
    );
    await as(t, x.adminA)
      .put(company(`/employees/${ana.userId}`), { payrollCode: 'E-001' })
      .expect(200);
  });

  it('solo quien exporta reportes; el rango tiene hasta 62 días', async () => {
    await preview(x.leaderA1).expect(403);
    await as(t, x.adminA)
      .get(company('/attendance/export/preview?from=2026-10-01&to=2026-12-11'))
      .expect(422);
  });
});

describe('Concentrado de horas', () => {
  const hours = (u: TestUser, path = company('/attendance/hours')) =>
    as(t, u).get(`${path}?from=2026-12-07&to=2026-12-11`);

  it('suma trabajadas, normales y extra por sede y por persona, con faltas y retardos', async () => {
    const r = await hours(x.adminA).expect(200);
    // Ana: de 08:20 a 19:00 son 640 minutos; 120 después de las 17:00, sin autorización, todas dobles.
    const ana_ = { workedMinutes: 640, normalMinutes: 520, extraMinutes: 120, doubleMinutes: 120 };
    expect(r.body).toMatchObject({ from: '2026-12-07', to: '2026-12-11' });
    expect(r.body.totals).toMatchObject({
      ...ana_,
      records: 1,
      tripleMinutes: 0,
      unauthorizedMinutes: 120,
      absences: 3,
      late: 1,
    });
    const a1 = r.body.sites.find((s: { siteId: string }) => s.siteId === site());
    expect(a1).toMatchObject({ ...ana_, absences: 3, late: 1, byCrew: [] });
    expect(a1.byPerson[0]).toMatchObject({ userId: ana.userId, name: 'Ana', crewId: null, ...ana_ });
  });

  it('la sede ve lo suyo; solo quien exporta reportes; hasta 62 días', async () => {
    const r = await hours(x.adminA, `/api/v1/sites/${site()}/attendance/hours`).expect(200);
    expect(r.body.sites.map((s: { siteId: string }) => s.siteId)).toEqual([site()]);
    await hours(x.leaderA1).expect(403);
    await as(t, x.adminA).get(company('/attendance/hours?from=2026-10-01&to=2026-12-11')).expect(422);
  });
});
