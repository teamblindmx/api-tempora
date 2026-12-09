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

let t: TestApp;
let x: Tenants;

beforeAll(async () => {
  t = await startApp();
  x = await createTenants(t);
});
afterAll(async () => {
  await t?.close();
});

/** Cada petición con su IP: Better Auth limita por IP crear contraseña, agregar correo y entrar. */
let ipCounter = 0;
const ip = () => `10.40.${Math.floor(++ipCounter / 250)}.${(ipCounter % 250) + 1}`;
const post = (user: TestUser, path: string, body: object) =>
  as(t, user).post(path, body).set('X-Forwarded-For', ip());
const status = async (user: TestUser) =>
  (await as(t, user).get('/api/auth/tempora/password-status').expect(200)).body as { hasPassword: boolean };

const PASSWORD = 'una-contraseña-larga-1';

describe('Crear la contraseña desde Mi cuenta (ADR 0026)', () => {
  it('quien entró por teléfono la crea, agrega su correo y ya entra con los dos', async () => {
    const phone = await signInByPhone(t, '+5213311120001');
    expect(await status(phone)).toEqual({ hasPassword: false });

    const short = await post(phone, '/api/auth/tempora/password', { newPassword: 'corta' });
    expect(short.status).toBe(400);
    expect(short.body.code).toBe('PASSWORD_TOO_SHORT');

    await post(phone, '/api/auth/tempora/password', { newPassword: PASSWORD }).expect(200);
    expect(await status(phone)).toEqual({ hasPassword: true });

    // Ya tiene una: para cambiarla se pide la actual.
    const again = await post(phone, '/api/auth/tempora/password', { newPassword: 'otra-contraseña-larga-2' });
    expect(again.status).toBe(400);
    expect(again.body.code).toBe('PASSWORD_ALREADY_SET');

    const email = `tel.${Date.now()}@example.com`;
    await post(phone, '/api/auth/change-email', { newEmail: email, callbackURL: '/cuenta' }).expect(200);
    const link = new URL(await waitFor(t.outbox, email));
    await request(t.server)
      .get(link.pathname + link.search)
      .expect(302);

    const signIn = await request(t.server)
      .post('/api/auth/sign-in/email')
      .set('Origin', FRONTEND)
      .set('X-Forwarded-For', ip())
      .send({ email, password: PASSWORD });
    expect(signIn.status).toBe(200);
    expect(signIn.body.user.id).toBe(phone.userId);
  });

  it('quien ya tiene contraseña la cambia con la actual', async () => {
    const user = x.leaderA1;
    expect(await status(user)).toEqual({ hasPassword: true });
    const wrong = await post(user, '/api/auth/change-password', {
      currentPassword: 'no-es-la-actual-123',
      newPassword: 'nueva-contraseña-larga-3',
    });
    expect(wrong.status).toBe(400);
    expect(wrong.body.code).toBe('INVALID_PASSWORD');
    await post(user, '/api/auth/change-password', {
      currentPassword: 'contraseña-de-prueba-123',
      newPassword: 'nueva-contraseña-larga-3',
    }).expect(200);
  });

  it('pide sesión', async () => {
    await request(t.server).get('/api/auth/tempora/password-status').set('Origin', FRONTEND).expect(401);
    await request(t.server)
      .post('/api/auth/tempora/password')
      .set('Origin', FRONTEND)
      .set('X-Forwarded-For', ip())
      .send({ newPassword: PASSWORD })
      .expect(401);
  });
});
