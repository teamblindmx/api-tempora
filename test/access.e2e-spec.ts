import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  as,
  createTenants,
  createUser,
  FRONTEND,
  startApp,
  type Tenants,
  type TestApp,
  waitFor,
} from './helpers.js';

let t: TestApp;
let x: Tenants;

beforeAll(async () => {
  t = await startApp();
  x = await createTenants(t);
});
afterAll(async () => {
  await t?.close();
});

/** Cada prueba usa su propia IP: Better Auth limita registros, inicios de sesión y recuperaciones por IP. */
let ipCounter = 0;
const nextIp = () => `10.20.${Math.floor(++ipCounter / 250)}.${(ipCounter % 250) + 1}`;

async function requestReset(email: string, ip: string) {
  return request(t.server)
    .post('/api/auth/request-password-reset')
    .set('Origin', FRONTEND)
    .set('X-Forwarded-For', ip)
    .send({ email, redirectTo: `${FRONTEND}/restablecer` });
}

describe('Registro con correo', () => {
  it('pide contraseña de 12 a 128 caracteres', async () => {
    const r = await request(t.server)
      .post('/api/auth/sign-up/email')
      .set('Origin', FRONTEND)
      .set('X-Forwarded-For', nextIp())
      .send({ email: `corta.${Date.now()}@example.com`, password: 'corta-123', name: 'Corta' });
    expect(r.status).toBe(400);
  });

  it('no deja entrar hasta confirmar el correo, y el enlace del correo lo confirma', async () => {
    const email = `sinverificar.${Date.now()}@example.com`;
    const password = 'contraseña-de-prueba-123';
    const ip = nextIp();
    const up = await request(t.server)
      .post('/api/auth/sign-up/email')
      .set('Origin', FRONTEND)
      .set('X-Forwarded-For', ip)
      .send({ email, password, name: 'Sin Verificar' });
    expect(up.status).toBe(200);
    // La cuenta existe, pero sin sesión: no se entra sin confirmar.
    expect(up.headers['set-cookie']).toBeUndefined();

    const early = await request(t.server)
      .post('/api/auth/sign-in/email')
      .set('Origin', FRONTEND)
      .set('X-Forwarded-For', ip)
      .send({ email, password });
    expect(early.status).toBe(403);
    expect(early.body.code).toBe('EMAIL_NOT_VERIFIED');

    const link = new URL(await waitFor(t.outbox, email));
    await request(t.server).get(link.pathname + link.search);
    const ok = await request(t.server)
      .post('/api/auth/sign-in/email')
      .set('Origin', FRONTEND)
      .set('X-Forwarded-For', ip)
      .send({ email, password });
    expect(ok.status).toBe(200);
  });

  it('quien se registra solo no tiene permisos en ninguna compañía', async () => {
    const lone = await createUser(t, 'sinrol', { ip: nextIp() });
    const me = await as(t, lone).get('/api/auth/axeda/me').expect(200);
    expect(me.body.assignments).toEqual([]);
    expect(me.body.globalPermissions).toEqual([]);
    await as(t, lone).get(`/api/v1/companies/${x.companyA.id}/sites`).expect(403);
    await as(t, lone).get(`/api/v1/sites/${x.siteA1.id}/attendance/me`).expect(403);
  });
});

describe('Recuperar la contraseña', () => {
  it('manda el enlace, lleva a la pantalla del frontend con el token y cambia la contraseña', async () => {
    const ip = nextIp();
    const user = await createUser(t, 'olvidadiza', { ip });
    t.outbox.delete(user.email);
    expect((await requestReset(user.email, ip)).status).toBe(200);

    const link = new URL(await waitFor(t.outbox, user.email));
    expect(link.pathname).toContain('/api/auth/reset-password/');
    // Better Auth valida el token y redirige a `redirectTo` con ?token= (nunca a otro sitio).
    const hop = await request(t.server).get(link.pathname + link.search);
    expect(hop.status).toBe(302);
    const to = new URL(hop.headers['location'] as string);
    expect(to.origin).toBe(FRONTEND);
    expect(to.pathname).toBe('/restablecer');
    const token = to.searchParams.get('token');
    expect(token).toBeTruthy();

    const nueva = 'otra-contraseña-segura-456';
    const done = await request(t.server)
      .post('/api/auth/reset-password')
      .set('Origin', FRONTEND)
      .set('X-Forwarded-For', ip)
      .send({ newPassword: nueva, token });
    expect(done.status).toBe(200);

    // El token solo sirve una vez.
    const again = await request(t.server)
      .post('/api/auth/reset-password')
      .set('Origin', FRONTEND)
      .set('X-Forwarded-For', ip)
      .send({ newPassword: 'una-tercera-contraseña-789', token });
    expect(again.status).toBe(400);

    const withOld = await request(t.server)
      .post('/api/auth/sign-in/email')
      .set('Origin', FRONTEND)
      .set('X-Forwarded-For', ip)
      .send({ email: user.email, password: 'contraseña-de-prueba-123' });
    expect(withOld.status).toBe(401);
    const withNew = await request(t.server)
      .post('/api/auth/sign-in/email')
      .set('Origin', FRONTEND)
      .set('X-Forwarded-For', ip)
      .send({ email: user.email, password: nueva });
    expect(withNew.status).toBe(200);

    // Restablecer cierra las sesiones que había.
    await as(t, user).get('/api/auth/axeda/me').expect(401);
  });

  it('responde igual si el correo no existe y no manda nada (no revela quién tiene cuenta)', async () => {
    const ip = nextIp();
    const known = await createUser(t, 'conocida', { ip });
    t.outbox.delete(known.email);
    const a = await requestReset(known.email, ip);
    const ghost = `fantasma.${Date.now()}@example.com`;
    const b = await requestReset(ghost, ip);
    expect(b.status).toBe(a.status);
    expect(b.body).toEqual(a.body);
    await waitFor(t.outbox, known.email);
    await new Promise((r) => setTimeout(r, 200));
    expect(t.outbox.has(ghost)).toBe(false);
  });

  it('no manda el enlace a una pantalla de otro sitio', async () => {
    const ip = nextIp();
    const user = await createUser(t, 'redirige', { ip });
    t.outbox.delete(user.email);
    const r = await request(t.server)
      .post('/api/auth/request-password-reset')
      .set('Origin', FRONTEND)
      .set('X-Forwarded-For', ip)
      .send({ email: user.email, redirectTo: 'https://malo.example/robar' });
    expect(r.status).toBe(403);
    expect(t.outbox.has(user.email)).toBe(false);
  });
});

/** Un número de celular que ninguna otra prueba usa. */
const freshPhone = () => `+52155${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;

function requestPhoneReset(phoneNumber: string, ip: string, query = '') {
  return request(t.server)
    .post(`/api/auth/phone-number/request-password-reset${query}`)
    .set('Origin', FRONTEND)
    .set('X-Forwarded-For', ip)
    .send({ phoneNumber });
}

function resetWithPhone(phoneNumber: string, otp: string, newPassword: string, ip: string) {
  return request(t.server)
    .post('/api/auth/phone-number/reset-password')
    .set('Origin', FRONTEND)
    .set('X-Forwarded-For', ip)
    .send({ phoneNumber, otp, newPassword });
}

/** Cuenta solo de teléfono (registro con código), desde su propia IP. */
async function phoneUser(phoneNumber: string) {
  const ip = nextIp();
  t.sms.delete(phoneNumber);
  await request(t.server)
    .post('/api/auth/phone-number/send-otp')
    .set('Origin', FRONTEND)
    .set('X-Forwarded-For', ip)
    .send({ phoneNumber })
    .expect(200);
  const code = /(\d{6})/.exec(await waitFor(t.sms, phoneNumber))![1]!;
  await request(t.server)
    .post('/api/auth/phone-number/verify')
    .set('Origin', FRONTEND)
    .set('X-Forwarded-For', ip)
    .send({ phoneNumber, code })
    .expect(200);
}

/** El código de contraseña nueva que llegó al teléfono (el texto del SMS, no el del acceso). */
async function resetCodeFor(phoneNumber: string) {
  const text = await waitFor(t.sms, phoneNumber);
  expect(text).toMatch(/contraseña nueva/);
  return /(\d{6})/.exec(text)![1]!;
}

describe('Recuperar la contraseña con un código por WhatsApp (ADR 0024)', () => {
  it('quien registró su celular en su cuenta de correo crea una contraseña nueva con el código', async () => {
    const ip = nextIp();
    const user = await createUser(t, 'concelular', { ip });
    const phone = freshPhone();

    // Registra su celular desde su cuenta: código al número y verificación con la sesión.
    t.sms.delete(phone);
    await as(t, user).post('/api/auth/phone-number/send-otp', { phoneNumber: phone }).expect(200);
    const code = /(\d{6})/.exec(await waitFor(t.sms, phone))![1]!;
    const linked = await as(t, user)
      .post('/api/auth/phone-number/verify', { phoneNumber: phone, code, updatePhoneNumber: true })
      .expect(200);
    expect(linked.body.user).toMatchObject({ id: user.userId, phoneNumber: phone });

    t.sms.delete(phone);
    expect((await requestPhoneReset(phone, ip)).body).toEqual({ status: true });
    const otp = await resetCodeFor(phone);
    // El canal no se eligió: decide la API (WhatsApp primero).
    expect(t.smsChannel.get(phone)).toBeUndefined();

    const nueva = 'contraseña-por-whatsapp-123';
    expect((await resetWithPhone(phone, '000000', nueva, ip)).status).toBe(400);
    expect((await resetWithPhone(phone, otp, nueva, ip)).status).toBe(200);
    // El código solo sirve una vez.
    expect((await resetWithPhone(phone, otp, 'otra-contraseña-mas-456', ip)).status).toBe(400);

    const withNew = await request(t.server)
      .post('/api/auth/sign-in/email')
      .set('Origin', FRONTEND)
      .set('X-Forwarded-For', ip)
      .send({ email: user.email, password: nueva });
    expect(withNew.status).toBe(200);
    // Restablecer cierra las sesiones que había.
    await as(t, user).get('/api/auth/axeda/me').expect(401);
  });

  it('respeta las reglas de la contraseña (12 caracteres o más)', async () => {
    const ip = nextIp();
    const phone = freshPhone();
    await phoneUser(phone);
    t.sms.delete(phone);
    await requestPhoneReset(phone, ip).expect(200);
    const otp = await resetCodeFor(phone);
    expect((await resetWithPhone(phone, otp, 'corta-123', ip)).status).toBe(400);
  });

  it('"mándamelo por SMS" pone ese canal primero', async () => {
    const ip = nextIp();
    const phone = freshPhone();
    await phoneUser(phone);
    t.sms.delete(phone);
    await requestPhoneReset(phone, ip, '?channel=sms').expect(200);
    await resetCodeFor(phone);
    expect(t.smsChannel.get(phone)).toBe('sms');
  });

  it('responde igual si el número no tiene cuenta y no manda nada', async () => {
    const phone = freshPhone();
    const r = await requestPhoneReset(phone, nextIp());
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ status: true });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(t.sms.has(phone)).toBe(false);
  });

  it('pasado el tope de envíos por número deja de mandar, sin un error que revele la cuenta', async () => {
    const phone = freshPhone();
    await phoneUser(phone); // Primer envío del número en la hora.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (let i = 0; i < 4; i++) {
        t.sms.delete(phone);
        await requestPhoneReset(phone, nextIp()).expect(200);
        await resetCodeFor(phone);
      }
      // Sexto envío en la hora: el tope por número es 5.
      t.sms.delete(phone);
      const r = await requestPhoneReset(phone, nextIp());
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ status: true });
      expect(t.sms.has(phone)).toBe(false);
      expect(String(warn.mock.calls)).toMatch(/no se mandó el código de contraseña nueva/);
      expect(String(warn.mock.calls)).not.toContain(phone);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('CORS para el frontend en otro subdominio', () => {
  it('contesta el preflight al origen de confianza, con credenciales', async () => {
    const r = await request(t.server)
      .options('/api/auth/sign-in/email')
      .set('Origin', FRONTEND)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'content-type');
    expect(r.status).toBe(204);
    expect(r.headers['access-control-allow-origin']).toBe(FRONTEND);
    expect(r.headers['access-control-allow-credentials']).toBe('true');
    expect(r.headers['access-control-allow-methods']).toContain('POST');
  });

  it('también en las rutas de Tempora y con la respuesta normal', async () => {
    const pre = await request(t.server)
      .options(`/api/v1/sites/${x.siteA1.id}`)
      .set('Origin', FRONTEND)
      .set('Access-Control-Request-Method', 'PUT');
    expect(pre.status).toBe(204);
    const r = await as(t, x.adminA).get(`/api/v1/companies/${x.companyA.id}/sites`);
    expect(r.headers['access-control-allow-origin']).toBe(FRONTEND);
    expect(r.headers['access-control-allow-credentials']).toBe('true');
  });

  it('un origen ajeno no recibe permisos de CORS', async () => {
    const pre = await request(t.server)
      .options('/api/auth/sign-in/email')
      .set('Origin', 'https://malo.example')
      .set('Access-Control-Request-Method', 'POST');
    expect(pre.headers['access-control-allow-origin']).toBeUndefined();
    const r = await request(t.server).get('/health').set('Origin', 'https://malo.example');
    expect(r.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('Los administradores crean y configuran sedes', () => {
  it('el administrador de compañía crea una sede en Axeda y le pone ubicación y horario', async () => {
    const business = await t.auth.axeda.businesses.create(x.owner.actor, x.companyA.id, {
      slug: `centro-${Date.now()}`,
      name: 'Negocio Centro',
    });
    const created = await as(t, x.adminA).post('/api/auth/axeda/site/create', {
      companyId: x.companyA.id,
      businessId: business.id,
      slug: `nueva-${Date.now()}`,
      name: 'Sede Nueva',
    });
    expect(created.status).toBe(200);
    const siteId = created.body.id as string;

    const saved = await as(t, x.adminA).put(`/api/v1/sites/${siteId}`, {
      latitude: 19.4326,
      longitude: -99.1332,
      radiusM: 300,
      shiftStart: '08:00',
      shiftEnd: '17:00',
    });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ id: siteId, companyId: x.companyA.id, radiusM: 300 });

    // Una compañía no toca las sedes de otra.
    await as(t, x.adminB).put(`/api/v1/sites/${siteId}`, { latitude: 19, longitude: -99 }).expect(403);
    await as(t, x.adminB)
      .post('/api/auth/axeda/site/create', { companyId: x.companyA.id, slug: 'ajena', name: 'Ajena' })
      .expect((r) => expect([403, 404]).toContain(r.status));
  });

  it('el administrador de negocio crea sedes solo dentro de su negocio', async () => {
    const business = await t.auth.axeda.businesses.create(x.owner.actor, x.companyA.id, {
      slug: `neg-${Date.now()}`,
      name: 'Negocio Norte',
    });
    const other = await t.auth.axeda.businesses.create(x.owner.actor, x.companyA.id, {
      slug: `otro-${Date.now()}`,
      name: 'Negocio Sur',
    });
    const bizAdmin = await createUser(t, 'bizadmin', { ip: nextIp() });
    await t.auth.axeda.assignments.assign(x.owner.actor, {
      userId: bizAdmin.userId,
      roleId: x.roleId('business-admin'),
      scope: { type: 'business', id: business.id },
    });

    const own = await as(t, bizAdmin).post('/api/auth/axeda/site/create', {
      companyId: x.companyA.id,
      businessId: business.id,
      slug: `norte-${Date.now()}`,
      name: 'Planta Norte',
    });
    expect(own.status).toBe(200);
    await as(t, bizAdmin)
      .put(`/api/v1/sites/${own.body.id}`, { latitude: 25.6866, longitude: -100.3161 })
      .expect(200);

    // Ni en otro negocio ni colgando directo de la compañía.
    const foreign = await as(t, bizAdmin).post('/api/auth/axeda/site/create', {
      companyId: x.companyA.id,
      businessId: other.id,
      slug: `sur-${Date.now()}`,
      name: 'Planta Sur',
    });
    expect([403, 404]).toContain(foreign.status);
    const direct = await as(t, bizAdmin).post('/api/auth/axeda/site/create', {
      companyId: x.companyA.id,
      slug: `directa-${Date.now()}`,
      name: 'Directa',
    });
    expect([403, 404]).toContain(direct.status);
  });

  it('una sede siempre pertenece a un negocio activo de su compañía', async () => {
    const create = (who: typeof x.adminA, businessId?: string) =>
      as(t, who).post('/api/auth/axeda/site/create', {
        companyId: x.companyA.id,
        ...(businessId ? { businessId } : {}),
        slug: `regla-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        name: 'Sede de la regla',
      });

    // Sin negocio, ni siquiera el administrador de la compañía.
    const alone = await create(x.adminA);
    expect(alone.status).toBe(400);
    expect(alone.body).toMatchObject({ code: 'TEMPORA_SITE_NEEDS_BUSINESS' });

    const business = await t.auth.axeda.businesses.create(x.owner.actor, x.companyA.id, {
      slug: `pausado-${Date.now()}`,
      name: 'Negocio pausado',
    });
    const site = await create(x.adminA, business.id);
    expect(site.status).toBe(200);

    // En un negocio inactivo, no.
    const off = await t.auth.axeda.businesses.setStatus(
      x.owner.actor,
      business.id,
      business.version,
      'inactive',
    );
    const inactive = await create(x.adminA, business.id);
    expect(inactive.status).toBe(409);
    expect(inactive.body).toMatchObject({ code: 'TEMPORA_BUSINESS_INACTIVE' });

    // En uno borrado, tampoco; y una sede suya borrada no se restaura.
    await t.auth.axeda.businesses.setStatus(x.owner.actor, business.id, off.version, 'active');
    await as(t, x.adminA)
      .post('/api/auth/axeda/site/delete', { id: site.body.id, version: site.body.version })
      .expect(200);
    const live = await t.auth.axeda.businesses.get(x.owner.actor, business.id);
    await t.auth.axeda.businesses.delete(x.owner.actor, business.id, live.version);
    const gone = await create(x.adminA, business.id);
    expect(gone.status).toBe(404);
    const { rows } = await t.auth.pool.query<{ version: number }>(
      `SELECT version FROM "axedaSite" WHERE id = $1`,
      [site.body.id],
    );
    const restore = await as(t, x.adminA).post('/api/auth/axeda/site/restore', {
      id: site.body.id,
      version: rows[0]!.version,
    });
    expect(restore.status).toBe(409);
    expect(restore.body).toMatchObject({ code: 'TEMPORA_SITE_BUSINESS_GONE' });

    // A otra compañía no se le explica nada: responde Axeda.
    const foreign = await create(x.adminB);
    expect([403, 404]).toContain(foreign.status);
  });

  it('un negocio con sedes no se borra; ya sin sedes, sí', async () => {
    const business = await as(t, x.adminA).post('/api/auth/axeda/business/create', {
      companyId: x.companyA.id,
      slug: `con-sedes-${Date.now()}`,
      name: 'Negocio con sedes',
    });
    expect(business.status).toBe(200);
    const site = await as(t, x.adminA).post('/api/auth/axeda/site/create', {
      companyId: x.companyA.id,
      businessId: business.body.id,
      slug: `del-negocio-${Date.now()}`,
      name: 'Sede del negocio',
    });
    expect(site.status).toBe(200);
    const deleteBusiness = (who: typeof x.adminA, version: number) =>
      as(t, who).post('/api/auth/axeda/business/delete', { id: business.body.id, version });

    const blocked = await deleteBusiness(x.adminA, business.body.version);
    expect(blocked.status).toBe(409);
    expect(blocked.body).toMatchObject({ code: 'TEMPORA_BUSINESS_HAS_SITES' });
    // Otra compañía no se entera de si el negocio existe ni de si tiene sedes.
    expect([403, 404]).toContain((await deleteBusiness(x.adminB, business.body.version)).status);

    await as(t, x.adminA)
      .post('/api/auth/axeda/site/delete', { id: site.body.id, version: site.body.version })
      .expect(200);
    await deleteBusiness(x.adminA, business.body.version).expect(200);
  });

  it('un negocio solo guarda sus datos de Tempora, bien formados', async () => {
    const details = {
      description: 'Planta de ensamble en el Bajío',
      code: 'MFG-01',
      contact: { name: 'Laura Pérez', phone: '+523312345678', email: 'laura@empresa.mx' },
    };
    const created = await as(t, x.adminA).post('/api/auth/axeda/business/create', {
      companyId: x.companyA.id,
      slug: `con-datos-${Date.now()}`,
      name: 'Negocio con datos',
      metadata: details,
    });
    expect(created.status).toBe(200);
    expect(created.body.metadata).toEqual(details);

    const bad = await as(t, x.adminA).post('/api/auth/axeda/business/create', {
      companyId: x.companyA.id,
      slug: `datos-malos-${Date.now()}`,
      name: 'Datos malos',
      metadata: { color: 'rojo', contact: { email: 'no-es-correo' } },
    });
    expect(bad.status).toBe(400);
    expect(bad.body).toMatchObject({
      code: 'TEMPORA_BUSINESS_DETAILS_INVALID',
      details: { fields: expect.arrayContaining(['color', 'contact.email']) },
    });

    const update = (metadata: unknown) =>
      as(t, x.adminA).post('/api/auth/axeda/business/update', {
        id: created.body.id,
        version: created.body.version,
        metadata,
      });
    const badUpdate = await update({ code: 'x'.repeat(41) });
    expect(badUpdate.status).toBe(400);
    expect(badUpdate.body).toMatchObject({ details: { fields: ['code'] } });

    // Cambiarlos reemplaza todos: quitar el contacto es mandarlo sin él.
    const updated = await update({ description: 'Planta norte' });
    expect(updated.status).toBe(200);
    expect(updated.body.metadata).toEqual({ description: 'Planta norte' });
  });

  it('el líder y el trabajador no crean sedes ni cambian su ubicación', async () => {
    for (const who of [x.leaderA1, x.workerA1]) {
      const r = await as(t, who).post('/api/auth/axeda/site/create', {
        companyId: x.companyA.id,
        slug: `x-${Date.now()}`,
        name: 'No debería',
      });
      expect([403, 404]).toContain(r.status);
      await as(t, who).put(`/api/v1/sites/${x.siteA1.id}`, { latitude: 20, longitude: -103 }).expect(403);
    }
  });
});
