import { createHash } from 'node:crypto';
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
 * Constancia del registro de jornada (ADR 0030): acuerdo del registro electrónico, constancia por sede,
 * negocio, compañía o persona con folio y huella, la del propio trabajador y su conformidad. Sede A1:
 * 08:00 a 17:00 en CDMX (UTC-6).
 */

let t: TestApp;
let x: Tenants;
let clock: Clock;
let ana: TestUser;
let beto: TestUser;
let hr: TestUser;
let anaRecord: string;

const SITE = { latitude: 20.676667, longitude: -103.347222 };
const NEAR = { latitude: 20.6768, longitude: -103.3474, accuracyM: 12 };
const A1 = { ...SITE, radiusM: 300, shiftStart: '08:00', shiftEnd: '17:00' };
const AGREEMENT_VERSION = '2026-12-borrador';

const setNow = (iso: string) => {
  clock.now = () => new Date(iso);
};
const site = () => x.siteA1.id;
const path = (p: string, siteId = site()) => `/api/v1/sites/${siteId}${p}`;
const company = (p: string) => `/api/v1/companies/${x.companyA.id}${p}`;
const RANGE = 'from=2026-12-01&to=2026-12-10';

const binary = (r: request.Test) =>
  r.buffer(true).parse((res, cb) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
  });
const folioOf = (res: request.Response) =>
  /tempora-constancia-(TEM-\d+)\.pdf/.exec(String(res.headers['content-disposition']))?.[1] ?? '';
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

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

beforeAll(async () => {
  t = await startApp();
  x = await createTenants(t);
  clock = t.app.get(Clock);
  const assign = (u: TestUser, key: RoleKey, scope: { type: 'site' | 'company'; id: string }) =>
    t.auth.axeda.assignments.assign(x.owner.actor, { userId: u.userId, roleId: x.roleId(key), scope });
  ana = await createUser(t, 'Ana', { ip: '10.12.0.1' });
  beto = await createUser(t, 'Beto', { ip: '10.12.0.2' });
  hr = await createUser(t, 'Recursos', { ip: '10.12.0.3' });
  for (const u of [ana, beto]) await assign(u, 'worker', { type: 'site', id: site() });
  await assign(hr, 'hr', { type: 'company', id: x.companyA.id });
  await as(t, x.adminA).put(path(''), A1).expect(200);
  await acceptPrivacy(t, site(), ana, beto);

  // Ana marca el martes 8 con código; el líder corrige su entrada. Beto: entrada y salida a mano el 9.
  setNow('2026-12-08T14:20:00Z');
  const code = (await as(t, x.leaderA1).post(path('/daily-code'), { ttlMinutes: 30 }).expect(201)).body
    .code as string;
  anaRecord = (await as(t, ana).post(path('/attendance/check-in'), { code, location: NEAR }).expect(201)).body
    .id as string;
  setNow('2026-12-08T23:05:00Z');
  await as(t, ana).post(path('/attendance/check-out'), { location: NEAR }).expect(200);
  setNow('2026-12-09T15:00:00Z');
  await as(t, x.leaderA1)
    .post(path(`/attendance/records/${anaRecord}/correct`), {
      checkInAt: '2026-12-08T08:05:00-06:00',
      comment: 'El código tardó en salir',
    })
    .expect(200);
  await as(t, x.leaderA1)
    .post(path('/attendance/manual/check-in'), {
      userId: beto.userId,
      comment: 'Se le descargó el teléfono',
      at: '2026-12-09T08:00:00-06:00',
    })
    .expect(201);
  setNow('2026-12-09T23:10:00Z');
  await as(t, x.leaderA1)
    .post(path('/attendance/manual/check-out'), { userId: beto.userId, comment: 'Sigue sin teléfono' })
    .expect(200);
});
afterAll(async () => {
  await t?.close();
});

describe('Acuerdo del registro electrónico', () => {
  it('el trabajador lo acepta una vez por versión; queda con hora, IP y en la auditoría', async () => {
    setNow('2026-12-10T15:00:00Z');
    expect((await as(t, ana).get(path('/record-agreement')).expect(200)).body).toEqual({
      version: AGREEMENT_VERSION,
      accepted: false,
      acceptedAt: null,
    });
    const old = await as(t, ana).post(path('/record-agreement/accept'), { version: 'otra' });
    expect(old.status).toBe(409);
    expect(old.body.code).toBe('TEMPORA_RECORD_AGREEMENT_VERSION_MISMATCH');
    const ok = await as(t, ana)
      .post(path('/record-agreement/accept'), { version: AGREEMENT_VERSION })
      .expect(200);
    expect(ok.body).toEqual({
      version: AGREEMENT_VERSION,
      accepted: true,
      acceptedAt: '2026-12-10T15:00:00.000Z',
    });
    setNow('2026-12-10T16:00:00Z');
    const again = await as(t, ana)
      .post(path('/record-agreement/accept'), { version: AGREEMENT_VERSION })
      .expect(200);
    expect(again.body.acceptedAt).toBe('2026-12-10T15:00:00.000Z');
    const rows = await companyQuery<{ ip: string | null }>(
      x.companyA.id,
      `SELECT ip FROM app.record_agreement WHERE user_id = '${ana.userId}'`,
    );
    expect(rows).toHaveLength(1);
    const audit = await companyQuery(
      x.companyA.id,
      `SELECT 1 FROM app.audit_log WHERE action = 'record-agreement.accept'`,
    );
    expect(audit).toHaveLength(1);
    // Otra compañía no la ve.
    await as(t, x.adminB).get(path('/record-agreement')).expect(403);
  });
});

describe('Constancia del patrón', () => {
  it('RH la baja de toda la compañía con folio; la huella del archivo queda en la base', async () => {
    setNow('2026-12-10T18:00:00Z');
    const res = await binary(as(t, hr).get(company(`/attendance/certificate?${RANGE}`))).expect(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    const pdf = res.body as Buffer;
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    const folio = folioOf(res);
    expect(folio).toMatch(/^TEM-\d{6}$/);
    // Para mirarlo a mano: TEMPORA_PDF_OUT=/ruta/constancia.pdf npm run test:e2e
    if (process.env['TEMPORA_PDF_OUT']) writeFileSync(process.env['TEMPORA_PDF_OUT'], pdf);

    const info = await as(t, hr)
      .get(company(`/record-certificates/${folio}`))
      .expect(200);
    expect(info.body).toMatchObject({
      folio,
      scopeType: 'company',
      scopeId: x.companyA.id,
      person: null,
      from: '2026-12-01',
      to: '2026-12-10',
      issuedAt: '2026-12-10T18:00:00.000Z',
      issuedBy: { userId: hr.userId, name: 'Recursos' },
      people: 2,
      records: 2,
      sha256: sha(pdf),
      bytes: pdf.length,
      conformity: null,
    });
    const audit = await companyQuery<{ after: { folio: string; sha256: string } }>(
      x.companyA.id,
      `SELECT after FROM app.audit_log WHERE action = 'attendance.certificate' ORDER BY id`,
    );
    expect(audit.at(-1)!.after).toMatchObject({ folio, sha256: sha(pdf) });
    // Las constancias no se cambian ni se borran.
    const c = new pg.Client({ connectionString: inject('env')['DATABASE_URL'] });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.company_id', $1, true)`, [x.companyA.id]);
      await expect(c.query(`UPDATE app.record_certificate SET sha256 = repeat('0', 64)`)).rejects.toThrow(
        /permission denied/,
      );
    } finally {
      await c.query('ROLLBACK');
      await c.end();
    }
  });

  it('por sede y por persona; el folio crece; otra compañía, el trabajador y el líder no', async () => {
    const one = await binary(
      as(t, x.adminA).get(path(`/attendance/certificate?${RANGE}&userId=${beto.userId}`)),
    ).expect(200);
    const two = await binary(as(t, x.adminA).get(path(`/attendance/certificate?${RANGE}`))).expect(200);
    expect(Number(folioOf(two).slice(4))).toBe(Number(folioOf(one).slice(4)) + 1);
    const info = await as(t, x.adminA)
      .get(company(`/record-certificates/${folioOf(one)}`))
      .expect(200);
    expect(info.body).toMatchObject({
      scopeType: 'site',
      person: { userId: beto.userId },
      people: 1,
      records: 1,
    });

    await as(t, x.leaderA1)
      .get(path(`/attendance/certificate?${RANGE}`))
      .expect(403);
    await as(t, ana)
      .get(path(`/attendance/certificate?${RANGE}`))
      .expect(403);
    await as(t, x.adminB)
      .get(company(`/attendance/certificate?${RANGE}`))
      .expect(403);
    await as(t, x.adminB)
      .get(`/api/v1/companies/${x.companyB.id}/record-certificates/${folioOf(one)}`)
      .expect(404);
    const bad = await as(t, x.adminA).get(path('/attendance/certificate?from=2026-12-10&to=2026-12-01'));
    expect(bad.status).toBe(422);
    const missing = await as(t, x.adminA).get(company('/record-certificates/no-es-folio'));
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('TEMPORA_CERTIFICATE_NOT_FOUND');
  });
});

describe('Mi constancia y conformidad', () => {
  let folio = '';

  it('el trabajador baja la suya (solo sus jornadas) y la ve en su lista', async () => {
    setNow('2026-12-10T19:00:00Z');
    const res = await binary(as(t, ana).get(path(`/attendance/me/certificate?${RANGE}`))).expect(200);
    folio = folioOf(res);
    const list = await as(t, ana).get(path('/attendance/me/certificates')).expect(200);
    expect(list.body.items).toHaveLength(1);
    expect(list.body.items[0]).toMatchObject({
      folio,
      scopeType: 'self',
      scopeId: site(),
      person: { userId: ana.userId },
      people: 1,
      records: 1,
      sha256: sha(res.body as Buffer),
      conformity: null,
    });
    expect((await as(t, beto).get(path('/attendance/me/certificates')).expect(200)).body.items).toEqual([]);
  });

  it('responde una vez; nadie más responde la suya; en desacuerdo avisa al líder', async () => {
    await as(t, beto)
      .post(path(`/attendance/me/certificates/${folio}/conformity`), { agrees: true })
      .expect(404);
    const noReason = await as(t, ana).post(path(`/attendance/me/certificates/${folio}/conformity`), {
      agrees: false,
    });
    expect(noReason.status).toBe(400);

    setNow('2026-12-10T19:30:00Z');
    const r = await as(t, ana)
      .post(path(`/attendance/me/certificates/${folio}/conformity`), {
        agrees: false,
        comment: 'El 8 llegué a las 08:00, no 08:05',
      })
      .expect(201);
    expect(r.body.conformity).toEqual({
      agrees: false,
      comment: 'El 8 llegué a las 08:00, no 08:05',
      respondedAt: '2026-12-10T19:30:00.000Z',
    });
    const twice = await as(t, ana).post(path(`/attendance/me/certificates/${folio}/conformity`), {
      agrees: true,
    });
    expect(twice.status).toBe(409);
    expect(twice.body.code).toBe('TEMPORA_CONFORMITY_ALREADY_GIVEN');

    const notices = await as(t, x.leaderA1).get(path('/notices?status=open')).expect(200);
    const n = notices.body.items.find((i: { kind: string }) => i.kind === 'record-disagreement');
    expect(n).toMatchObject({
      person: { userId: ana.userId },
      workDate: '2026-12-01',
      detail: [folio, '2026-12-01', '2026-12-10', 'El 8 llegué a las 08:00, no 08:05'],
    });

    // La de acuerdo no avisa.
    const other = folioOf(
      await binary(as(t, ana).get(path('/attendance/me/certificate?from=2026-12-01&to=2026-12-07'))).expect(
        200,
      ),
    );
    await as(t, ana)
      .post(path(`/attendance/me/certificates/${other}/conformity`), { agrees: true })
      .expect(201);
    const after = await as(t, x.leaderA1).get(path('/notices?status=open')).expect(200);
    expect(after.body.items.filter((i: { kind: string }) => i.kind === 'record-disagreement')).toHaveLength(
      1,
    );
  });

  it('RH ve la respuesta del trabajador al verificar su folio', async () => {
    const info = await as(t, hr)
      .get(company(`/record-certificates/${folio}`))
      .expect(200);
    expect(info.body).toMatchObject({ scopeType: 'self', conformity: { agrees: false } });
    // La constancia de la compañía sigue saliendo con la conformidad dentro.
    await binary(as(t, hr).get(company(`/attendance/certificate?${RANGE}`))).expect(200);
  });
});

describe('Constancias emitidas', () => {
  it('RH ve todas, de la más reciente a la más vieja, con la conformidad; otra compañía y el líder no', async () => {
    const res = await as(t, hr).get(company('/record-certificates')).expect(200);
    const items = res.body.items as { folio: string; scopeType: string; conformity: unknown }[];
    expect(res.body.hasMore).toBe(false);
    expect(items.length).toBeGreaterThanOrEqual(4);
    const numbers = items.map((i) => Number(i.folio.slice(4)));
    expect(numbers).toEqual([...numbers].sort((a, b) => b - a));
    expect(items.map((i) => i.scopeType)).toEqual(expect.arrayContaining(['company', 'site', 'self']));
    const answers = items.filter((i) => i.scopeType === 'self' && i.conformity).map((i) => i.conformity);
    expect(answers).toEqual(expect.arrayContaining([expect.objectContaining({ agrees: false })]));

    await as(t, x.leaderA1).get(company('/record-certificates')).expect(403);
    const other = await as(t, x.adminB)
      .get(`/api/v1/companies/${x.companyB.id}/record-certificates`)
      .expect(200);
    expect(other.body.items).toEqual([]);
  });
});
