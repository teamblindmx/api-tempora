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
import type { RoleKey } from '../src/auth/permissions.js';

let t: TestApp;
let x: Tenants;

beforeAll(async () => {
  t = await startApp();
  x = await createTenants(t);
});
afterAll(async () => {
  await t?.close();
});

let ipCounter = 0;
const ip = () => `10.50.${Math.floor(++ipCounter / 250)}.${(ipCounter % 250) + 1}`;
const preview = (token: string) =>
  request(t.server)
    .get(`/api/auth/tempora/invitation?token=${encodeURIComponent(token)}`)
    .set('Origin', FRONTEND)
    .set('X-Forwarded-For', ip());
const signUp = (body: object) =>
  request(t.server)
    .post('/api/auth/tempora/invitation/sign-up')
    .set('Origin', FRONTEND)
    .set('X-Forwarded-For', ip())
    .send(body);
const tokenIn = (text: string) => new URL(/(http\S+)/.exec(text)![1]!).searchParams.get('token')!;

async function invite(by: TestUser, contact: object, role: RoleKey = 'worker') {
  await as(t, by)
    .post('/api/auth/axeda/invitation/create', {
      ...contact,
      scope: { type: 'site', id: x.siteA1.id },
      roleIds: [x.roleId(role)],
    })
    .expect(200);
}

const PASSWORD = 'una-contraseña-larga-1';

describe('La pantalla del enlace de la invitación (ADR 0028)', () => {
  it('por teléfono: dice quién invita y a dónde, se entra con el código y se acepta', async () => {
    const phone = '+523355550001';
    await invite(x.leaderA1, { phoneNumber: phone });
    const token = tokenIn(await waitFor(t.sms, phone));

    const seen = await preview(token).expect(200);
    expect(seen.body).toMatchObject({
      channel: 'phone',
      contact: phone,
      business: 'Acme Industrial',
      place: 'sede Guadalajara',
      roles: ['Trabajador'],
      hasAccount: false,
    });

    const worker = await signInByPhone(t, phone);
    await as(t, worker).post('/api/auth/axeda/invitation/accept', { token }).expect(200);
    // Ya aceptada, el enlace deja de servir.
    expect((await preview(token).expect(400)).body.code).toBe('AXEDA_INVITATION_INVALID');
  });

  it('por correo sin cuenta: crea la cuenta con el correo confirmado, entra y acepta', async () => {
    const email = `invitado.${Date.now()}@example.com`;
    await invite(x.adminA, { email }, 'leader');
    const token = tokenIn(await waitFor(t.outbox, email));

    const seen = await preview(token).expect(200);
    expect(seen.body).toMatchObject({
      channel: 'email',
      contact: email,
      roles: ['Líder'],
      hasAccount: false,
    });

    const short = await signUp({ token, name: 'Ana Pérez', password: 'corta' });
    expect(short.body.code).toBe('PASSWORD_TOO_SHORT');

    const up = await signUp({ token, name: 'Ana Pérez', password: PASSWORD }).expect(200);
    const cookie = (up.headers['set-cookie'] as unknown as string[]).map((c) => c.split(';')[0]).join('; ');
    const user: TestUser = {
      email,
      userId: up.body.user.id,
      cookie,
      setCookie: [],
      actor: { userId: up.body.user.id },
    };
    const accepted = await as(t, user).post('/api/auth/axeda/invitation/accept', { token }).expect(200);
    expect(accepted.body.assignments[0]).toMatchObject({ scope: { type: 'site', id: x.siteA1.id } });

    // Con la contraseña nueva entra normalmente.
    await request(t.server)
      .post('/api/auth/sign-in/email')
      .set('Origin', FRONTEND)
      .set('X-Forwarded-For', ip())
      .send({ email, password: PASSWORD })
      .expect(200);
  });

  it('por correo con cuenta: no crea otra, pide iniciar sesión', async () => {
    const email = x.workerA1.email;
    await invite(x.adminA, { email }, 'leader');
    const token = tokenIn(await waitFor(t.outbox, email));
    expect((await preview(token).expect(200)).body.hasAccount).toBe(true);
    const r = await signUp({ token, name: 'Otra', password: PASSWORD });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('TEMPORA_ACCOUNT_EXISTS');
  });

  it('un token inventado o alterado responde lo mismo', async () => {
    expect((await preview('nada.secreto').expect(400)).body.code).toBe('AXEDA_INVITATION_INVALID');
    expect((await preview('sinpunto').expect(400)).body.code).toBe('AXEDA_INVITATION_INVALID');
    const r = await signUp({ token: 'nada.secreto', name: 'X', password: PASSWORD });
    expect(r.body.code).toBe('AXEDA_INVITATION_INVALID');
  });
});
