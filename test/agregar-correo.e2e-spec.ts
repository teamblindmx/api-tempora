import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  as,
  createTenants,
  FRONTEND,
  query,
  signInByPhone,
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

const userRow = async (id: string) =>
  (
    await query<{ email: string; emailVerified: boolean }>(
      'auth',
      'SELECT email, "emailVerified" FROM "user" WHERE id = $1',
      [id],
    )
  )[0]!;

/** Cada prueba usa su propia IP: Better Auth limita /change-email por IP (3 cada 5 minutos). */
let ipCounter = 0;
const changeEmail = (user: Parameters<typeof as>[1], body: object) =>
  as(t, user).post('/api/auth/change-email', body).set('X-Forwarded-For', `10.30.0.${++ipCounter}`);

const uniqueEmail = (name: string) =>
  `${name}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}@example.com`;

describe('Agregar un correo a una cuenta de teléfono (Mi cuenta)', () => {
  it('lo guarda confirmado hasta que se abre el enlace que llega al correo nuevo', async () => {
    const phone = await signInByPhone(t, '+5213311110001');
    const before = await userRow(phone.userId);
    expect(before.email).toMatch(/@phone\.invalid$/);

    const email = uniqueEmail('rosa');
    const res = await changeEmail(phone, {
      newEmail: email,
      callbackURL: '/cuenta',
    });
    expect(res.status).toBe(200);
    // Mientras no abra el enlace, la cuenta sigue igual.
    expect((await userRow(phone.userId)).email).toBe(before.email);

    const link = new URL(await waitFor(t.outbox, email));
    expect(link.pathname.endsWith('/verify-email')).toBe(true);
    expect(link.searchParams.get('callbackURL')).toBe(`${FRONTEND}/cuenta`);

    const opened = await request(t.server).get(link.pathname + link.search);
    expect(opened.status).toBe(302);
    expect(opened.headers['location']).toBe(`${FRONTEND}/cuenta`);
    expect(await userRow(phone.userId)).toEqual({ email, emailVerified: true });
  });

  it('con un correo que ya es de otra cuenta responde igual, pero no manda nada ni lo cambia', async () => {
    const phone = await signInByPhone(t, '+5213311110002');
    const before = await userRow(phone.userId);
    t.outbox.delete(x.adminA.email);
    const res = await changeEmail(phone, { newEmail: x.adminA.email });
    expect(res.status).toBe(200);
    await new Promise((r) => setTimeout(r, 200));
    expect(t.outbox.has(x.adminA.email)).toBe(false);
    expect(await userRow(phone.userId)).toEqual(before);
  });

  it('pide sesión', async () => {
    const res = await request(t.server)
      .post('/api/auth/change-email')
      .set('Origin', FRONTEND)
      .set('X-Forwarded-For', '10.30.1.1')
      .send({ newEmail: uniqueEmail('anonimo') });
    expect(res.status).toBe(401);
  });
});

describe('Cambiar un correo confirmado (Mi perfil, ADR 0034)', () => {
  it('se aprueba desde el correo actual y cambia al abrir el enlace del nuevo', async () => {
    const user = x.workerA1;
    const before = await userRow(user.userId);
    expect(before.emailVerified).toBe(true);
    t.outbox.delete(user.email);

    const email = uniqueEmail('cambio');
    const res = await changeEmail(user, { newEmail: email, callbackURL: '/cuenta?correo=aprobado' });
    expect(res.status).toBe(200);
    // Nada llega al correo nuevo hasta que se aprueba desde el actual.
    const approval = new URL(await waitFor(t.outbox, user.email));
    expect(t.outbox.has(email)).toBe(false);
    expect(approval.searchParams.get('callbackURL')).toBe(`${FRONTEND}/cuenta?correo=aprobado`);

    const approved = await request(t.server).get(approval.pathname + approval.search);
    expect(approved.status).toBe(302);
    expect(approved.headers['location']).toBe(`${FRONTEND}/cuenta?correo=aprobado`);
    expect(await userRow(user.userId)).toEqual(before);

    const confirm = new URL(await waitFor(t.outbox, email));
    expect(confirm.searchParams.get('callbackURL')).toBe(`${FRONTEND}/cuenta?correo=confirmado`);
    const opened = await request(t.server).get(confirm.pathname + confirm.search);
    expect(opened.status).toBe(302);
    expect(opened.headers['location']).toBe(`${FRONTEND}/cuenta?correo=confirmado`);
    expect(await userRow(user.userId)).toEqual({ email, emailVerified: true });
  });
});

describe('Editar el nombre (Mi perfil, ADR 0034)', () => {
  const nameOf = async (id: string) =>
    (await query<{ name: string }>('auth', 'SELECT name FROM "user" WHERE id = $1', [id]))[0]!.name;

  it('cambia el nombre de la cuenta', async () => {
    const res = await as(t, x.leaderA1).post('/api/auth/update-user').send({ name: 'Rosa Martínez' });
    expect(res.status).toBe(200);
    expect(await nameOf(x.leaderA1.userId)).toBe('Rosa Martínez');
  });

  it('no deja un nombre vacío', async () => {
    const before = await nameOf(x.leaderA1.userId);
    const res = await as(t, x.leaderA1).post('/api/auth/update-user').send({ name: '   ' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('TEMPORA_INVALID_NAME');
    expect(await nameOf(x.leaderA1.userId)).toBe(before);
  });
});
