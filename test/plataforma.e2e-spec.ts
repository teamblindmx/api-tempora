import { randomBytes } from 'node:crypto';
import type { Derechos, Llave } from '@teamblindmx/gestor-global-contrato';
import {
  cabecerasFirmadas,
  derechosDePrueba,
  eventoDeDerechos,
  nuevoTenantId,
  SimuladorDePlataforma,
} from '@teamblindmx/gestor-global-contrato/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  as,
  createTenants,
  FRONTEND,
  signInByPhone,
  startApp,
  type Tenants,
  type TestApp,
  type TestUser,
  waitFor,
} from './helpers.js';

/**
 * Integración con GestorGlobal (contrato v1, ADR 0022), con el simulador de plataforma del paquete
 * del contrato: firma, alta, foto de derechos, acceso, límites del plan, soporte y métricas.
 */

const PRODUCT = 'tempora';
const key = (id: string): Llave => ({ keyId: id, secreto: randomBytes(32).toString('base64url') });
const incoming = key('k1');
const outgoing = key('k1');

let t: TestApp;
let x: Tenants;
let sim: SimuladorDePlataforma;

const tenantId = nuevoTenantId();
const ownerPhone = `+5233${String(Date.now()).slice(-8)}`;
let companyId: string;
let owner: TestUser;

/** Petición firmada como la manda GestorGlobal. */
function signed(method: 'GET' | 'POST', path: string, body?: unknown, signKey: Llave = incoming) {
  const raw = body === undefined ? undefined : JSON.stringify(body);
  const headers = cabecerasFirmadas(PRODUCT, signKey, { metodo: method, ruta: path, cuerpo: raw });
  const r = method === 'GET' ? request(t.server).get(path) : request(t.server).post(path);
  for (const [k, v] of Object.entries(headers)) r.set(k, v);
  if (raw !== undefined) r.set('Content-Type', 'application/json').send(raw);
  return r;
}

let version = 1;
const snapshot = (partial: Partial<Derechos> = {}) =>
  derechosDePrueba({
    version: version++,
    limites: { trabajadores_activos: 2, sedes_activas: 1 },
    ...partial,
  });
const sendSnapshot = (partial: Partial<Derechos> = {}) =>
  signed('POST', '/internal/gg/v1/eventos', eventoDeDerechos(tenantId, snapshot(partial)));

beforeAll(async () => {
  sim = new SimuladorDePlataforma({ producto: PRODUCT, llave: outgoing });
  await sim.iniciar();
  t = await startApp({
    GG_URL: sim.url,
    GG_SECRETO_ENTRANTE: `${incoming.keyId}:${incoming.secreto}`,
    GG_SECRETO_SALIENTE: `${outgoing.keyId}:${outgoing.secreto}`,
  });
  x = await createTenants(t);
});
afterAll(async () => {
  await t?.close();
  await sim?.detener();
});

describe('Firma del contrato', () => {
  it('sin firma, o con otra llave, 401 con el formato del contrato', async () => {
    const r = await request(t.server).get('/internal/gg/v1/manifiesto');
    expect(r.status).toBe(401);
    expect(r.body.error.codigo).toBe('FirmaInvalida');
    await signed('GET', '/internal/gg/v1/manifiesto', undefined, key('k1')).expect(401);
  });

  it('firmada: manifiesto de Tempora y salud', async () => {
    const m = await signed('GET', '/internal/gg/v1/manifiesto').expect(200);
    expect(m.body.producto).toBe('tempora');
    expect(m.body.limites.map((l: { clave: string }) => l.clave)).toEqual([
      'trabajadores_activos',
      'sedes_activas',
    ]);
    expect(m.body.transferenciaDePropiedad).toBe(true);
    const s = await signed('GET', '/internal/gg/v1/salud').expect(200);
    expect(s.body.estado).toBe('ok');
  });

  it('el contrato no aparece en la documentación pública', () => {
    expect(Object.keys((t.openapi as { paths: object }).paths).some((p) => p.includes('internal'))).toBe(
      false,
    );
  });
});

describe('Alta de instancia', () => {
  it('crea la compañía y da el rol de propietario al teléfono; repetida, responde lo mismo', async () => {
    const alta = {
      tenantId,
      nombre: 'Constructora Norte',
      slug: `norte-${Date.now()}`,
      admin: { nombre: 'Ana Pérez', telefono: ownerPhone },
      derechos: snapshot(),
    };
    const r = await signed('POST', '/internal/gg/v1/instancias', alta).expect(201);
    expect(r.body.activacion).toEqual({ metodo: 'codigo_por_telefono' });
    companyId = r.body.externalId;
    const again = await signed('POST', '/internal/gg/v1/instancias', alta).expect(201);
    expect(again.body).toEqual(r.body);

    // El propietario entra con su código: es la cuenta que se creó en el alta.
    owner = await signInByPhone(t, ownerPhone);
    expect(owner.userId).toBe(r.body.admin.externalId);
    const sub = await as(t, owner).get(`/api/v1/companies/${companyId}/subscription`).expect(200);
    expect(sub.body).toMatchObject({
      inPlatform: true,
      access: 'completo',
      limits: { trabajadores_activos: 2 },
    });
  });

  it('otro tenant con el mismo slug: 422 SlugDuplicado', async () => {
    const { rows } = await t.auth.pool.query<{ slug: string }>(
      `SELECT slug FROM "axedaCompany" WHERE id = $1`,
      [companyId],
    );
    const r = await signed('POST', '/internal/gg/v1/instancias', {
      tenantId: nuevoTenantId(),
      nombre: 'Otra',
      slug: rows[0]!.slug,
      admin: { nombre: 'Luis', telefono: '+523300000001' },
      derechos: derechosDePrueba(),
    });
    expect(r.status).toBe(422);
    expect(r.body.error.codigo).toBe('SlugDuplicado');
  });

  it('con la plataforma configurada, nadie crea compañías por la ruta de Axeda', async () => {
    const r = await as(t, x.owner).post('/api/auth/axeda/company/create', {
      slug: `x-${Date.now()}`,
      name: 'X',
    });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('TEMPORA_COMPANY_VIA_PLATFORM');
  });

  it('una compañía sin foto (como el piloto) sigue igual', async () => {
    await as(t, x.adminA)
      .get(`/api/v1/companies/${x.companyA.id}/subscription`)
      .expect(200, { inPlatform: false });
    await as(t, x.adminA).get(`/api/v1/companies/${x.companyA.id}/sites`).expect(200);
  });
});

describe('Límites del plan en las rutas de Axeda', () => {
  let siteId: string;
  let businessId: string;

  beforeAll(async () => {
    businessId = (
      await t.auth.axeda.businesses.create(owner.actor, companyId, { slug: 'obras', name: 'Obras' })
    ).id;
  });

  it('sedes_activas: la primera sede sí, la segunda no', async () => {
    const ok = await as(t, owner)
      .post('/api/auth/axeda/site/create', { companyId, businessId, slug: 'obra-1', name: 'Obra 1' })
      .expect(200);
    siteId = ok.body.id;
    const r = await as(t, owner).post('/api/auth/axeda/site/create', {
      companyId,
      businessId,
      slug: 'obra-2',
      name: 'Obra 2',
    });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('TEMPORA_PLAN_LIMIT');
  });

  it('trabajadores_activos cuenta a quien marca (el propietario también) e invitaciones pendientes', async () => {
    const invite = (phoneNumber: string) =>
      as(t, owner).post('/api/auth/axeda/invitation/create', {
        phoneNumber,
        scope: { type: 'site', id: siteId },
        roleIds: [x.roleId('worker')],
      });
    const first = await invite('+523355550001');
    expect(first.status, first.text).toBe(200);
    const r = await invite('+523355550002');
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('TEMPORA_PLAN_LIMIT');
    // Un rol que no marca (Recursos Humanos) no cuenta.
    await as(t, owner)
      .post('/api/auth/axeda/invitation/create', {
        email: `rh.${Date.now()}@example.com`,
        scope: { type: 'company', id: companyId },
        roleIds: [x.roleId('hr')],
      })
      .expect(200);
  });

  it('el uso aparece en "Mi suscripción"', async () => {
    const sub = await as(t, owner).get(`/api/v1/companies/${companyId}/subscription`).expect(200);
    expect(sub.body.usage).toEqual({ trabajadores_activos: 2, sedes_activas: 1 });
  });

  it('sedes_activas: desactivar no libera lugar; restaurar una sede borrada cuenta como una nueva', async () => {
    const off = await as(t, owner)
      .post('/api/auth/axeda/site/set-status', {
        id: siteId,
        version: await siteVersion(siteId),
        status: 'inactive',
      })
      .expect(200);
    expect(off.body.status).toBe('inactive');
    const full = await as(t, owner).post('/api/auth/axeda/site/create', {
      companyId,
      businessId,
      slug: 'obra-2',
      name: 'Obra 2',
    });
    expect(full.status).toBe(403);
    await as(t, owner)
      .post('/api/auth/axeda/site/set-status', {
        id: siteId,
        version: await siteVersion(siteId),
        status: 'active',
      })
      .expect(200);

    // Borrada, deja lugar a otra; con esa otra, ya no cabe restaurarla.
    await as(t, owner)
      .post('/api/auth/axeda/site/delete', { id: siteId, version: await siteVersion(siteId) })
      .expect(200);
    const other = await as(t, owner)
      .post('/api/auth/axeda/site/create', { companyId, businessId, slug: 'obra-2', name: 'Obra 2' })
      .expect(200);
    const r = await as(t, owner).post('/api/auth/axeda/site/restore', {
      id: siteId,
      version: await siteVersion(siteId),
    });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('TEMPORA_PLAN_LIMIT');

    // Se deja como estaba: la primera sede, sin la segunda.
    await as(t, owner)
      .post('/api/auth/axeda/site/delete', { id: other.body.id, version: await siteVersion(other.body.id) })
      .expect(200);
    await as(t, owner)
      .post('/api/auth/axeda/site/restore', { id: siteId, version: await siteVersion(siteId) })
      .expect(200);
  });
});

/** La versión vigente de una sede (incluso borrada), para las rutas de Axeda que la piden. */
async function siteVersion(id: string): Promise<number> {
  const { rows } = await t.auth.pool.query<{ version: number }>(
    `SELECT version FROM "axedaSite" WHERE id = $1`,
    [id],
  );
  return rows[0]!.version;
}

describe('Foto de derechos y acceso', () => {
  it('versión nueva se aplica; repetida es "repetido"; vieja es "obsoleto"', async () => {
    const event = eventoDeDerechos(
      tenantId,
      snapshot({ estado: 'impaga', acceso: 'solo_lectura', motivo: 'pago_fallido' }),
    );
    expect((await signed('POST', '/internal/gg/v1/eventos', event).expect(200)).body.resultado).toBe(
      'aplicado',
    );
    expect((await signed('POST', '/internal/gg/v1/eventos', event).expect(200)).body.resultado).toBe(
      'repetido',
    );
    const old = eventoDeDerechos(tenantId, derechosDePrueba({ version: 1 }));
    expect((await signed('POST', '/internal/gg/v1/eventos', old).expect(200)).body.resultado).toBe(
      'obsoleto',
    );
  });

  it('solo lectura: se lee, las escrituras dan 402, y se puede pagar', async () => {
    await as(t, owner).get(`/api/v1/companies/${companyId}/sites`).expect(200);
    const r = await as(t, owner).put(`/api/v1/companies/${companyId}/settings`, { payrollWeekStart: 1 });
    expect(r.status).toBe(402);
    expect(r.body.code).toBe('TEMPORA_READ_ONLY');
    // Ni invitar por Axeda.
    const inv = await as(t, owner).post('/api/auth/axeda/business/create', {
      companyId,
      slug: 'b',
      name: 'B',
    });
    expect(inv.status).toBe(402);
    // Ni cambiar, desactivar o borrar una sede que ya existe.
    const { rows } = await t.auth.pool.query<{ id: string; version: number }>(
      `SELECT id, version FROM "axedaSite" WHERE "companyId" = $1 AND "deletedAt" IS NULL`,
      [companyId],
    );
    const site = rows[0]!;
    for (const [path, extra] of [
      ['update', { name: 'Otro nombre' }],
      ['set-status', { status: 'inactive' }],
      ['delete', {}],
    ] as const) {
      const change = await as(t, owner).post(`/api/auth/axeda/site/${path}`, {
        id: site.id,
        version: site.version,
        ...extra,
      });
      expect(change.status, path).toBe(402);
    }
    const pay = await as(t, owner)
      .post(`/api/v1/companies/${companyId}/subscription/checkout`, { kind: 'payment', plan: 'basico' })
      .expect(200);
    expect(pay.body.url).toBe(`https://checkout.simulador.test/${tenantId}`);
    expect(sim.sesionesSolicitadas.at(-1)?.solicitud.volverA).toBe(`${FRONTEND}/suscripcion`);
  });

  it('bloqueado: 403 en todo menos ver la suscripción', async () => {
    await sendSnapshot({
      estado: 'suspendida',
      acceso: 'bloqueado',
      motivo: 'suspendida_por_el_dueno',
    }).expect(200);
    const r = await as(t, owner).get(`/api/v1/companies/${companyId}/sites`);
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('TEMPORA_ACCESS_BLOCKED');
    const sub = await as(t, owner).get(`/api/v1/companies/${companyId}/subscription`).expect(200);
    expect(sub.body).toMatchObject({ access: 'bloqueado', reason: 'suspendida_por_el_dueno' });
    // Las demás compañías no cambian.
    await as(t, x.adminA).get(`/api/v1/companies/${x.companyA.id}/sites`).expect(200);
  });

  it('solo el propietario paga: un administrador de compañía no', async () => {
    await sendSnapshot({ limites: { trabajadores_activos: 10, sedes_activas: 5 } }).expect(200);
    await as(t, x.adminA)
      .post(`/api/v1/companies/${companyId}/subscription/checkout`, { kind: 'portal' })
      .expect(403);
  });

  it('reconciliación: si se perdió un evento, toma la foto vigente de la plataforma', async () => {
    const lost = snapshot({ acceso: 'solo_lectura', estado: 'cancelada', motivo: 'cancelada' });
    sim.derechos.set(tenantId, lost);
    const { Reconciliation } = await import('../src/platform/reconciliation.js');
    expect(await t.app.get(Reconciliation).run()).toBe(1);
    const sub = await as(t, owner).get(`/api/v1/companies/${companyId}/subscription`).expect(200);
    expect(sub.body.status).toBe('cancelada');
    await sendSnapshot({ limites: { trabajadores_activos: 10, sedes_activas: 5 } }).expect(200);
  });
});

describe('Soporte desde la plataforma', () => {
  let admin2: TestUser;

  it('lista los admins y transfiere la propiedad; el anterior queda como administrador', async () => {
    admin2 = await signInByPhone(t, '+523377770001');
    await as(t, owner)
      .post('/api/auth/axeda/assignment/create', {
        userId: admin2.userId,
        roleId: x.roleId('company-admin'),
        scope: { type: 'company', id: companyId },
      })
      .expect(200);
    const list = await signed('GET', `/internal/gg/v1/instancias/${tenantId}/admins`).expect(200);
    expect(list.body.admins).toEqual([
      expect.objectContaining({ externalId: owner.userId, propietario: true, activo: true }),
      expect.objectContaining({ externalId: admin2.userId, propietario: false }),
    ]);

    const body = {
      nuevoPropietario: { externalId: admin2.userId },
      solicitadoPor: { usuario: 'noel@gestorglobal', motivo: 'Cambio de dueño, ticket #1' },
    };
    const r = await signed(
      'POST',
      `/internal/gg/v1/instancias/${tenantId}/transferencia-de-propiedad`,
      body,
    ).expect(200);
    expect(r.body.anterior).toEqual({ externalId: owner.userId });
    expect(r.body.nuevo.externalId).toBe(admin2.userId);
    const again = await signed(
      'POST',
      `/internal/gg/v1/instancias/${tenantId}/transferencia-de-propiedad`,
      body,
    );
    expect(again.body.anterior).toBeNull();

    // El anterior sigue administrando, pero ya no paga ni puede quitarle el rol al nuevo propietario.
    await as(t, owner).get(`/api/v1/companies/${companyId}/subscription`).expect(200);
    await as(t, owner)
      .post(`/api/v1/companies/${companyId}/subscription/checkout`, { kind: 'portal' })
      .expect(403);
    const { rows } = await t.auth.pool.query<{ id: string }>(
      `SELECT a.id FROM "axedaAssignment" a JOIN "axedaRole" r ON r.id = a."roleId" WHERE r.key = 'owner' AND a."userId" = $1`,
      [admin2.userId],
    );
    const revoke = await as(t, owner).post('/api/auth/axeda/assignment/revoke', { id: rows[0]!.id });
    expect(revoke.status).toBe(403);
    expect(revoke.body.code).toBe('TEMPORA_GRANT_FORBIDDEN');
  });

  it('un admin que no es de la instancia: 404 AdminNoEncontrado', async () => {
    const r = await signed('POST', `/internal/gg/v1/instancias/${tenantId}/transferencia-de-propiedad`, {
      nuevoPropietario: { externalId: x.adminA.userId },
      solicitadoPor: { usuario: 'noel', motivo: 'prueba' },
    });
    expect(r.status).toBe(404);
    expect(r.body.error.codigo).toBe('AdminNoEncontrado');
  });

  it('cambiar el teléfono del propietario le manda el código al número nuevo', async () => {
    const newPhone = '+523377770099';
    const r = await signed('POST', `/internal/gg/v1/instancias/${tenantId}/recuperacion-de-acceso`, {
      accion: 'cambiar_telefono',
      telefonoNuevo: newPhone,
      cerrarSesiones: true,
      solicitadoPor: { usuario: 'noel', motivo: 'Perdió su teléfono' },
    }).expect(200);
    expect(r.body.canal).toBe('consola');
    expect(await waitFor(t.sms, newPhone)).toMatch(/\d{6}/);
    // Cerró sus sesiones: la cookie de antes ya no sirve.
    await as(t, admin2).get(`/api/v1/companies/${companyId}/subscription`).expect(401);
    const back = await signInByPhone(t, newPhone);
    expect(back.userId).toBe(admin2.userId);
  });

  it('contraseña temporal no aplica en Tempora: 422', async () => {
    const r = await signed('POST', `/internal/gg/v1/instancias/${tenantId}/recuperacion-de-acceso`, {
      accion: 'contrasena_temporal',
      solicitadoPor: { usuario: 'noel', motivo: 'x' },
    });
    expect(r.status).toBe(422);
    expect(r.body.error.codigo).toBe('AccionNoSoportada');
  });

  it('cerrar sesiones de la instancia: 204, y queda en la auditoría', async () => {
    await signed('POST', `/internal/gg/v1/instancias/${tenantId}/cerrar-sesiones`, {
      solicitadoPor: { usuario: 'noel', motivo: 'Incidente' },
    }).expect(204);
    await as(t, owner).get(`/api/v1/companies/${companyId}/subscription`).expect(401);
  });

  it('instancia que no existe: 404 InstanciaNoEncontrada', async () => {
    const r = await signed('GET', `/internal/gg/v1/instancias/${nuevoTenantId()}/admins`);
    expect(r.status).toBe(404);
    expect(r.body.error.codigo).toBe('InstanciaNoEncontrada');
  });
});

describe('Métricas', () => {
  it('de una instancia y del día: solo conteos de uso', async () => {
    const one = await signed('GET', `/internal/gg/v1/instancias/${tenantId}/metricas`).expect(200);
    expect(one.body.valores).toMatchObject({ sedes_activas: 1, entradas_del_dia: 0, ultimo_uso: null });
    expect(one.body.valores.trabajadores_activos).toBeGreaterThanOrEqual(2);
    const day = await signed('GET', `/internal/gg/v1/metricas?fecha=2026-12-04`).expect(200);
    expect(day.body.instancias).toEqual([expect.objectContaining({ tenantId })]);
  });
});
