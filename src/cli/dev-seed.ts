// Datos de desarrollo para trabajar el frontend: una compañía con un negocio, dos sedes y una persona por
// rol, ya con contraseña (sin pasar por invitaciones por correo). Se puede repetir.
//   npm run dev:seed
// Solo para una base local: se niega a correr con NODE_ENV=production. Las cuentas y la contraseña son
// públicas a propósito (esta contraseña NO sirve en ningún otro lugar): no uses estos correos en la
// plataforma real. Usa los servicios de Nest, así que corre compilado con tsc como pilot:setup.
import 'dotenv/config';
import { isAxedaError } from '@teamblind/axeda-core';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../app.module.js';
import { createAuth } from '../auth/auth.js';
import type { RoleKey } from '../auth/permissions.js';
import { loadConfig } from '../config/config.js';
import { PilotSchema, setupPilot } from './pilot.js';

/** Contraseña de todas las cuentas de desarrollo (12 a 128 caracteres, como pide Better Auth). */
const DEV_PASSWORD = 'tempora-desarrollo-2026';
// Dominio propio de la siembra: no choca con cuentas que ya existan en tu base (p. ej. admin@tempora.test).
const DOMAIN = 'dev.tempora.test';

const config = loadConfig();
if (config.NODE_ENV === 'production') {
  console.error('dev:seed no corre en producción.');
  process.exit(1);
}

const USERS = [
  { key: 'owner', name: 'Dueña Plataforma' },
  { key: 'admin', name: 'Ana Propietaria' },
  { key: 'negocio', name: 'Nico Negocio' },
  { key: 'rh', name: 'Rita Recursos Humanos' },
  { key: 'lider', name: 'Luis Líder' },
  { key: 'lider2', name: 'Lola Líder' },
  { key: 'trabajador', name: 'Tania Trabajadora' },
  { key: 'trabajador2', name: 'Teo Trabajador' },
  { key: 'trabajador3', name: 'Dani Trabajador' },
] as const;
type UserKey = (typeof USERS)[number]['key'];
const SETTINGS = (latitude: number, longitude: number) => ({
  latitude,
  longitude,
  radiusM: 300,
  timezone: 'America/Mexico_City',
  shiftStart: '08:00',
  shiftEnd: '17:00',
  lateToleranceMin: 10,
  restDays: [0],
});
const emailOf = (key: UserKey) => `${key}@${DOMAIN}`;

const auth = await createAuth(config, {
  // Nada sale a la calle: las cuentas se verifican directamente en la base.
  mailer: {
    async sendVerificationEmail() {},
    async sendInvitationEmail() {},
    async sendPasswordResetEmail() {},
    async sendEmailChangeApproval() {},
  },
  phone: { async send() {} },
});
const ctx = await NestFactory.createApplicationContext(AppModule.forRoot(config, auth), {
  logger: ['error'],
});
try {
  const ids = new Map<UserKey, string>();
  for (const u of USERS) {
    const email = emailOf(u.key);
    let { rows } = await auth.pool.query<{ id: string }>('SELECT id FROM "user" WHERE email = $1', [email]);
    if (!rows[0]) {
      await auth.auth.api.signUpEmail({ body: { email, password: DEV_PASSWORD, name: u.name } });
      ({ rows } = await auth.pool.query<{ id: string }>('SELECT id FROM "user" WHERE email = $1', [email]));
    }
    const id = rows[0]?.id;
    if (!id) throw new Error(`No se pudo crear ${email}`);
    await auth.pool.query('UPDATE "user" SET "emailVerified" = true WHERE id = $1', [id]);
    ids.set(u.key, id);
  }
  const idOf = (key: UserKey) => ids.get(key)!;

  // Dueño de la plataforma: Axeda solo admite un bootstrap. Si la base ya tiene uno, se actúa a su
  // nombre (no se le da poder global a ninguna cuenta de desarrollo); si no, lo es `owner`.
  const { rows: supers } = await auth.pool.query<{ id: string; email: string }>(
    `SELECT u.id, u.email FROM "axedaAssignment" a
       JOIN "axedaRole" r ON r.id = a."roleId" JOIN "user" u ON u.id = a."userId"
      WHERE r.key = 'super-admin' AND a."scopeType" = 'global' ORDER BY a."createdAt" LIMIT 1`,
  );
  if (supers.length === 0) await auth.axeda.bootstrap({ userId: idOf('owner') });
  const platformOwner = supers[0] ?? { id: idOf('owner'), email: emailOf('owner') };

  const site = (slug: string, name: string, latitude: number, longitude: number) => ({
    slug,
    name,
    settings: SETTINGS(latitude, longitude),
  });
  const gdl = site('gdl', 'Guadalajara', 20.676667, -103.347222);
  const base = {
    owner: platformOwner.email,
    company: { slug: 'acme-dev', name: 'Acme Industrial (desarrollo)' },
    business: { slug: 'manufactura', name: 'Manufactura' },
    holidayYears: [2026, 2027],
  };
  const parse = (s: ReturnType<typeof site>) => PilotSchema.parse({ ...base, site: s, people: [] });
  const a = await setupPilot(ctx, auth, parse(gdl));
  const b = await setupPilot(ctx, auth, parse(site('mty', 'Monterrey', 25.686614, -100.316113)));

  const actor = { userId: platformOwner.id };
  const roles = (await auth.axeda.roles.list(actor, { limit: 100 })).items;
  const roleId = (key: RoleKey) => {
    const r = roles.find((x) => x.key === key);
    if (!r) throw new Error(`El rol ${key} no está en Axeda: ¿corriste npm run db:migrate?`);
    return r.id;
  };
  const give = async (
    user: UserKey,
    role: RoleKey,
    scope: { type: 'company' | 'business' | 'site'; id: string },
  ) => {
    try {
      await auth.axeda.assignments.assign(actor, { userId: idOf(user), roleId: roleId(role), scope });
    } catch (e) {
      if (!isAxedaError(e, 'AXEDA_ASSIGNMENT_EXISTS')) throw e;
    }
  };
  // Jerarquía (ADR 0033): propietaria de la compañía; el negocio con su administrador y RH; cada sede con su líder.
  await give('admin', 'owner', { type: 'company', id: a.companyId });
  await give('negocio', 'business-admin', { type: 'business', id: a.businessId });
  await give('rh', 'hr', { type: 'business', id: a.businessId });
  await give('lider', 'leader', { type: 'site', id: a.siteId });
  await give('lider2', 'leader', { type: 'site', id: b.siteId });
  await give('trabajador', 'worker', { type: 'site', id: a.siteId });
  await give('trabajador2', 'worker', { type: 'site', id: a.siteId });

  console.info('Datos de desarrollo listos.');
  console.info(`Compañía acme-dev (${a.companyId}) · sedes: Guadalajara ${a.siteId}, Monterrey ${b.siteId}`);
  console.info(`Cuentas (contraseña en src/cli/dev-seed.ts): ${USERS.map((u) => emailOf(u.key)).join(', ')}`);
} finally {
  // Cerrar el contexto también cierra la conexión de auth (AppModule.onApplicationShutdown).
  await ctx.close();
}
