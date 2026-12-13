import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Actor, AssignmentScope, Company, Site } from '@teamblind/axeda-core';
import pg from 'pg';
import request from 'supertest';
import { inject } from 'vitest';
import { createApp } from '../src/app.factory.js';
import type { AuthService } from '../src/auth/auth.js';
import { phoneText } from '../src/auth/messaging.js';
import type { RoleKey } from '../src/auth/permissions.js';
import { type AppConfig, loadConfig } from '../src/config/config.js';
import type { PushPayload } from '../src/modules/push/push.rules.js';
import type { PushOptions } from '../src/modules/push/push.sender.js';
import { PushDispatcher } from '../src/modules/push/push.service.js';

export const FRONTEND = 'http://localhost:5173';

/** Configuración de las pruebas; `overrides` cambia variables para una app en particular. */
export function testConfig(overrides: Record<string, string> = {}): AppConfig {
  return loadConfig({ ...inject('env'), ...overrides });
}

/** Consulta directa con un rol de la base (para revisar el catálogo y los permisos). */
export async function query<T extends pg.QueryResultRow = pg.QueryResultRow>(
  role: 'owner' | 'app' | 'auth',
  sql: string,
  params: unknown[] = [],
) {
  const env = inject('env');
  const url = { owner: env['DATABASE_URL_OWNER'], app: env['DATABASE_URL'], auth: env['DATABASE_URL_AUTH'] }[
    role
  ];
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return (await c.query<T>(sql, params)).rows;
  } finally {
    await c.end();
  }
}

/** Corre algo como dueño dentro de una transacción que siempre se revierte. */
export async function ownerRollback<T>(fn: (c: pg.Client) => Promise<T[]>): Promise<T[]> {
  const c = new pg.Client({ connectionString: inject('env')['DATABASE_URL_OWNER'] });
  await c.connect();
  try {
    await c.query('BEGIN');
    return await fn(c);
  } finally {
    await c.query('ROLLBACK').catch(() => undefined);
    await c.end();
  }
}

export interface TestApp {
  app: NestExpressApplication;
  server: ReturnType<NestExpressApplication['getHttpServer']>;
  auth: AuthService;
  openapi: Record<string, unknown>;
  /** Último correo (verificación o invitación) por destinatario: el enlace. */
  outbox: Map<string, string>;
  /** Destinatarios (correo o teléfono) a los que el envío falla, como si el proveedor lo rechazara. */
  failTo: Set<string>;
  /** Último mensaje al teléfono por número, como texto. */
  sms: Map<string, string>;
  /** Canal que se pidió para el último mensaje de cada número (`?channel=`), si se pidió. */
  smsChannel: Map<string, string | undefined>;
  /** Notificaciones push enviadas (ADR 0021), en orden. */
  pushes: { endpoint: string; payload: PushPayload; options: PushOptions }[];
  /** Respuesta del servicio de push falso por endpoint (por omisión, "sent"). */
  pushReply: Map<string, 'sent' | 'gone' | 'error'>;
  /** Espera a que salgan los push pendientes. */
  pushIdle(): Promise<void>;
  close(): Promise<void>;
}

export async function startApp(overrides: Record<string, string> = {}): Promise<TestApp> {
  // Los límites de Better Auth se guardan en la base (ADR 0020) y la base es la misma para todos los
  // archivos: cada archivo empieza sin intentos contados, como empezaba con la cuenta en memoria.
  const owner = new pg.Client({ connectionString: inject('env')['DATABASE_URL_OWNER'] });
  await owner.connect();
  await owner.query('DELETE FROM auth."rateLimit"').finally(() => owner.end());
  const outbox = new Map<string, string>();
  const failTo = new Set<string>();
  const sms = new Map<string, string>();
  const smsChannel = new Map<string, string | undefined>();
  const pushes: TestApp['pushes'] = [];
  const pushReply: TestApp['pushReply'] = new Map();
  const { app, auth, openapi } = await createApp(testConfig(overrides), {
    mailer: {
      async sendVerificationEmail(to, url) {
        outbox.set(to, url);
      },
      async sendInvitationEmail(to, url) {
        if (failTo.has(to)) throw new Error('proveedor de correo caído');
        outbox.set(to, url);
      },
      async sendPasswordResetEmail(to, url) {
        outbox.set(to, url);
      },
      async sendEmailChangeApproval(to, url) {
        outbox.set(to, url);
      },
    },
    phone: {
      async send(to, message, prefer) {
        if (failTo.has(to)) throw new Error('proveedor de mensajes caído');
        sms.set(to, phoneText(message));
        smsChannel.set(to, prefer);
      },
    },
    push: {
      async send(target, payload, options) {
        const reply = pushReply.get(target.endpoint) ?? 'sent';
        if (reply === 'error') throw new Error('servicio de push caído');
        if (reply === 'sent')
          pushes.push({ endpoint: target.endpoint, payload: JSON.parse(payload), options });
        return reply;
      },
    },
  });
  return {
    app,
    server: app.getHttpServer(),
    auth,
    openapi: openapi as never,
    outbox,
    failTo,
    sms,
    smsChannel,
    pushes,
    pushReply,
    pushIdle: () => app.get(PushDispatcher).idle(),
    close: () => app.close(),
  };
}

/** Espera hasta 2 s a que llegue un mensaje (Better Auth y Axeda pueden enviarlo en segundo plano). */
export async function waitFor(box: Map<string, string>, key: string): Promise<string> {
  for (let i = 0; i < 40; i++) {
    const v = box.get(key);
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`No llegó el mensaje para ${key}`);
}

export interface TestUser {
  email: string;
  userId: string;
  cookie: string;
  /** Las cabeceras Set-Cookie del inicio de sesión, tal como llegaron. */
  setCookie: string[];
  actor: Actor;
}

const cookieOf = (res: request.Response) =>
  (res.headers['set-cookie'] as unknown as string[]).map((c) => c.split(';')[0]).join('; ');

/**
 * Registro, verificación de correo e inicio de sesión, por HTTP como lo haría el frontend. Better Auth
 * limita registros e inicios de sesión por IP (5 cada tanto): un archivo que necesita más usuarios
 * que los de createTenants les pone otra IP con `ip`.
 */
export async function createUser(t: TestApp, name: string, opts: { ip?: string } = {}): Promise<TestUser> {
  const fromIp = (r: request.Test) => (opts.ip ? r.set('X-Forwarded-For', opts.ip) : r);
  // Better Auth guarda el correo en minúsculas.
  const email = `${name}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}@example.com`.toLowerCase();
  const password = 'contraseña-de-prueba-123';
  t.outbox.delete(email);
  const up = await fromIp(request(t.server).post('/api/auth/sign-up/email'))
    .set('Origin', FRONTEND)
    .send({ email, password, name });
  if (up.status !== 200) throw new Error(`sign-up ${up.status}: ${up.text}`);
  const u = new URL(await waitFor(t.outbox, email));
  await request(t.server).get(u.pathname + u.search);
  const res = await fromIp(request(t.server).post('/api/auth/sign-in/email'))
    .set('Origin', FRONTEND)
    .send({ email, password });
  if (res.status !== 200) throw new Error(`sign-in ${res.status}: ${res.text}`);
  const userId = res.body.user.id as string;
  return {
    email,
    userId,
    cookie: cookieOf(res),
    setCookie: res.headers['set-cookie'] as unknown as string[],
    actor: { userId },
  };
}

/** Registro o inicio de sesión por teléfono (código por SMS). */
export async function signInByPhone(t: TestApp, phoneNumber: string): Promise<TestUser> {
  t.sms.delete(phoneNumber);
  const sent = await request(t.server)
    .post('/api/auth/phone-number/send-otp')
    .set('Origin', FRONTEND)
    .send({ phoneNumber });
  if (sent.status !== 200) throw new Error(`send-otp ${sent.status}: ${sent.text}`);
  const code = /(\d{6})/.exec(await waitFor(t.sms, phoneNumber))?.[1];
  const res = await request(t.server)
    .post('/api/auth/phone-number/verify')
    .set('Origin', FRONTEND)
    .send({ phoneNumber, code });
  if (res.status !== 200) throw new Error(`verify ${res.status}: ${res.text}`);
  const userId = res.body.user.id as string;
  return {
    email: res.body.user.email as string,
    userId,
    cookie: cookieOf(res),
    setCookie: res.headers['set-cookie'] as unknown as string[],
    actor: { userId },
  };
}

export interface Tenants {
  owner: TestUser;
  companyA: Company;
  companyB: Company;
  /** Sedes de Axeda: dos en A, una en B. */
  siteA1: Site;
  siteA2: Site;
  siteB1: Site;
  adminA: TestUser;
  adminB: TestUser;
  /** Líder de la sede A1. */
  leaderA1: TestUser;
  /** Trabajador de la sede A1. */
  workerA1: TestUser;
  roleId(key: RoleKey): string;
}

/**
 * Hace dueño de la plataforma a `owner`. La base de pruebas es una para todos los archivos y Axeda
 * solo admite un bootstrap: del segundo archivo en adelante, el primer dueño le otorga el rol.
 */
async function bootstrapOwner(t: TestApp, owner: TestUser) {
  const [first] = await query<{ userId: string; roleId: string }>(
    'auth',
    `SELECT a."userId", a."roleId" FROM auth."axedaAssignment" a JOIN auth."axedaRole" r ON r.id = a."roleId"
      WHERE r.key = 'super-admin' AND a."scopeType" = 'global' ORDER BY a."createdAt" LIMIT 1`,
  );
  if (!first) {
    await t.auth.axeda.bootstrap({ userId: owner.userId });
    return;
  }
  await t.auth.axeda.assignments.assign(
    { userId: first.userId },
    { userId: owner.userId, roleId: first.roleId, scope: { type: 'global' } },
  );
}

/** Dueño de la plataforma, dos compañías con sedes y sus usuarios, creados con Axeda como lo haría el gestor. */
export async function createTenants(t: TestApp): Promise<Tenants> {
  const { axeda } = t.auth;
  const owner = await createUser(t, 'owner');
  await bootstrapOwner(t, owner);

  const suffix = Math.random().toString(36).slice(2, 8);
  const companyA = await axeda.companies.create(owner.actor, {
    slug: `acme-${suffix}`,
    name: 'Acme Industrial',
  });
  const companyB = await axeda.companies.create(owner.actor, {
    slug: `beta-${suffix}`,
    name: 'Beta Manufacturas',
  });
  const siteA1 = await axeda.sites.create(owner.actor, companyA.id, { slug: 'gdl', name: 'Guadalajara' });
  const siteA2 = await axeda.sites.create(owner.actor, companyA.id, { slug: 'mty', name: 'Monterrey' });
  const siteB1 = await axeda.sites.create(owner.actor, companyB.id, { slug: 'son', name: 'Sonora' });

  const roles = (await axeda.roles.list(owner.actor, { limit: 100 })).items;
  const roleId = (key: RoleKey) => {
    const r = roles.find((x) => x.key === key);
    if (!r) throw new Error(`Rol ${key} no sincronizado`);
    return r.id;
  };
  const assign = (u: TestUser, key: RoleKey, scope: AssignmentScope) =>
    axeda.assignments.assign(owner.actor, { userId: u.userId, roleId: roleId(key), scope });

  const adminA = await createUser(t, 'adminA');
  const adminB = await createUser(t, 'adminB');
  const leaderA1 = await createUser(t, 'leaderA1');
  const workerA1 = await createUser(t, 'workerA1');
  await assign(adminA, 'company-admin', { type: 'company', id: companyA.id });
  await assign(adminB, 'company-admin', { type: 'company', id: companyB.id });
  await assign(leaderA1, 'leader', { type: 'site', id: siteA1.id });
  await assign(workerA1, 'worker', { type: 'site', id: siteA1.id });
  return { owner, companyA, companyB, siteA1, siteA2, siteB1, adminA, adminB, leaderA1, workerA1, roleId };
}

/**
 * Las pruebas fijan el reloj (diciembre de 2026), pero las asignaciones se crean con la hora real. El calendario
 * no cuenta faltas antes de que la persona entrara a la sede ("not-started"), así que se mueven 400 días atrás
 * para que todo el mes de prueba cuente. Se conserva el orden entre ellas.
 */
export async function backdateAssignments(users: TestUser[], days = 400) {
  await query(
    'auth',
    `UPDATE "axedaAssignment" SET "createdAt" = "createdAt" - make_interval(days => $2) WHERE "userId" = ANY($1)`,
    [users.map((u) => u.userId), days],
  );
}

/** Fija el día en que la persona entró a sus sedes (todas sus asignaciones). */
export async function startedOn(user: TestUser, iso: string) {
  await query('auth', `UPDATE "axedaAssignment" SET "createdAt" = $2 WHERE "userId" = $1`, [
    user.userId,
    iso,
  ]);
}

/** Peticiones con la sesión de un usuario, desde el frontend de confianza. */
export function as(t: TestApp, user: TestUser) {
  const withAuth = (r: request.Test) => r.set('Cookie', user.cookie).set('Origin', FRONTEND);
  return {
    get: (path: string) => withAuth(request(t.server).get(path)),
    post: (path: string, body?: object) => withAuth(request(t.server).post(path)).send(body ?? {}),
    put: (path: string, body?: object) => withAuth(request(t.server).put(path)).send(body ?? {}),
    delete: (path: string) => withAuth(request(t.server).delete(path)),
  };
}

/** Versión del aviso de privacidad en las pruebas (la de .env.example). */
export const PRIVACY_VERSION = '2026-11-borrador';

/** Acepta el aviso de privacidad vigente desde una sede (es por compañía). Sin esto no se marca. */
export async function acceptPrivacy(t: TestApp, siteId: string, ...users: TestUser[]) {
  for (const u of users) {
    const res = await as(t, u).post(`/api/v1/sites/${siteId}/privacy-notice/accept`, {
      version: PRIVACY_VERSION,
    });
    if (res.status !== 200) throw new Error(`privacy-notice/accept ${res.status}: ${res.text}`);
  }
}
