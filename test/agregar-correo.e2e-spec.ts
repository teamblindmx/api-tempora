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

    // Ya con correo, la regla no deja cambiarlo por aquí.
    const again = await changeEmail(phone, { newEmail: uniqueEmail('otro') });
    expect(again.status).toBe(403);
    expect(again.body.code).toBe('TEMPORA_EMAIL_ALREADY_SET');
  });

  it('no cambia el correo de quien ya tiene uno', async () => {
    const res = await changeEmail(x.workerA1, { newEmail: uniqueEmail('nuevo') });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('TEMPORA_EMAIL_ALREADY_SET');
    expect((await userRow(x.workerA1.userId)).email).toBe(x.workerA1.email);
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
