import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { as, createTenants, startApp, type Tenants, type TestApp } from './helpers.js';

let t: TestApp;
let x: Tenants;

type Entry = {
  id: string;
  action: string;
  targetType: string;
  targetId: string | null;
  actorName: string | null;
};
const location = { latitude: 20.676667, longitude: -103.347222 };
const audit = (companyId: string, query = '') => `/api/v1/companies/${companyId}/audit${query}`;

beforeAll(async () => {
  t = await startApp();
  x = await createTenants(t);
  // Tres entradas de dos tipos: configurar una sede (dos veces) y capturar un perfil de RR. HH.
  await as(t, x.adminA)
    .put(`/api/v1/sites/${x.siteA1.id}`, { ...location, radiusM: 300 })
    .expect(200);
  await as(t, x.adminA)
    .put(`/api/v1/sites/${x.siteA1.id}`, { ...location, radiusM: 400 })
    .expect(200);
  await as(t, x.adminA)
    .put(`/api/v1/companies/${x.companyA.id}/employees/${x.workerA1.userId}`, { department: 'Ventas' })
    .expect(200);
});
afterAll(async () => {
  await t?.close();
});

describe('Bitácora', () => {
  it('trae el nombre de quien hizo cada cambio', async () => {
    const r = await as(t, x.adminA).get(audit(x.companyA.id)).expect(200);
    expect(r.body.length).toBeGreaterThanOrEqual(3);
    const { rows } = await t.auth.pool.query<{ name: string }>(`SELECT name FROM "user" WHERE id = $1`, [
      x.adminA.userId,
    ]);
    expect(rows[0]?.name).toBeTruthy();
    expect(r.body[0].actorName).toBe(rows[0]?.name);
    // De la más reciente a la más antigua.
    const ids = r.body.map((e: Entry) => BigInt(e.id));
    expect(ids).toEqual(ids.toSorted((a: bigint, b: bigint) => (a < b ? 1 : a > b ? -1 : 0)));
  });

  it('filtra por acción exacta y por prefijo', async () => {
    const exact = await as(t, x.adminA).get(audit(x.companyA.id, '?action=site.update')).expect(200);
    expect(exact.body.length).toBeGreaterThanOrEqual(1);
    expect(exact.body.every((e: Entry) => e.action === 'site.update')).toBe(true);
    const prefix = await as(t, x.adminA).get(audit(x.companyA.id, '?action=site.')).expect(200);
    expect(prefix.body.every((e: Entry) => e.action.startsWith('site.'))).toBe(true);
    expect(prefix.body.length).toBeGreaterThan(exact.body.length);
    const employee = await as(t, x.adminA).get(audit(x.companyA.id, '?action=employee.')).expect(200);
    expect(employee.body.map((e: Entry) => e.action)).toEqual(['employee.profile.create']);
  });

  it('filtra por tipo y por objetivo', async () => {
    const byTarget = await as(t, x.adminA)
      .get(audit(x.companyA.id, `?targetType=site&targetId=${x.siteA1.id}`))
      .expect(200);
    expect(byTarget.body.length).toBeGreaterThanOrEqual(2);
    expect(byTarget.body.every((e: Entry) => e.targetId === x.siteA1.id)).toBe(true);
    const none = await as(t, x.adminA).get(audit(x.companyA.id, '?targetType=inexistente')).expect(200);
    expect(none.body).toEqual([]);
  });

  it('filtra por quién lo hizo', async () => {
    const mine = await as(t, x.adminA)
      .get(audit(x.companyA.id, `?actorUserId=${x.adminA.userId}`))
      .expect(200);
    expect(mine.body.length).toBeGreaterThanOrEqual(3);
    const other = await as(t, x.adminA)
      .get(audit(x.companyA.id, `?actorUserId=${x.workerA1.userId}`))
      .expect(200);
    expect(other.body).toEqual([]);
  });

  it('filtra por rango de fechas', async () => {
    const future = encodeURIComponent('2999-01-01T00:00:00Z');
    const past = encodeURIComponent('2000-01-01T00:00:00Z');
    const after = await as(t, x.adminA)
      .get(audit(x.companyA.id, `?from=${future}`))
      .expect(200);
    expect(after.body).toEqual([]);
    const before = await as(t, x.adminA)
      .get(audit(x.companyA.id, `?to=${past}`))
      .expect(200);
    expect(before.body).toEqual([]);
    const all = await as(t, x.adminA)
      .get(audit(x.companyA.id, `?from=${past}&to=${future}`))
      .expect(200);
    expect(all.body.length).toBeGreaterThanOrEqual(3);
  });

  it('pagina con `before` sin repetir ni saltarse entradas', async () => {
    const all = await as(t, x.adminA).get(audit(x.companyA.id, '?limit=200')).expect(200);
    const ids = all.body.map((e: Entry) => e.id);
    const first = await as(t, x.adminA).get(audit(x.companyA.id, '?limit=2')).expect(200);
    expect(first.body.map((e: Entry) => e.id)).toEqual(ids.slice(0, 2));
    const second = await as(t, x.adminA)
      .get(audit(x.companyA.id, `?limit=2&before=${first.body.at(-1).id}`))
      .expect(200);
    expect(second.body.map((e: Entry) => e.id)).toEqual(ids.slice(2, 4));
  });

  it('rechaza filtros inválidos', async () => {
    await as(t, x.adminA).get(audit(x.companyA.id, '?before=abc')).expect(400);
    await as(t, x.adminA).get(audit(x.companyA.id, '?from=no-es-fecha')).expect(400);
    await as(t, x.adminA).get(audit(x.companyA.id, '?limit=0')).expect(400);
    await as(t, x.adminA).get(audit(x.companyA.id, '?limit=201')).expect(400);
  });

  it('un filtro nunca deja ver entradas de otra compañía', async () => {
    const r = await as(t, x.adminB)
      .get(audit(x.companyB.id, `?targetId=${x.siteA1.id}`))
      .expect(200);
    expect(r.body).toEqual([]);
    const b = await as(t, x.adminB).get(audit(x.companyB.id, '?limit=200')).expect(200);
    expect(b.body.every((e: Entry) => e.targetId !== x.siteA1.id)).toBe(true);
    await as(t, x.adminB).get(audit(x.companyA.id, '?action=site.')).expect(403);
  });

  it('solo quien tiene permiso de auditoría la ve', async () => {
    await as(t, x.leaderA1).get(audit(x.companyA.id)).expect(403);
    await as(t, x.workerA1).get(audit(x.companyA.id)).expect(403);
  });
});
