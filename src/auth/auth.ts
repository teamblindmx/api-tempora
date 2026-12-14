import pg from 'pg';
import { betterAuth } from 'better-auth';
import { APIError, createAuthMiddleware, getSessionFromCtx } from 'better-auth/api';
import { getMigrations } from 'better-auth/db/migration';
import { phoneNumber } from 'better-auth/plugins';
import {
  axeda,
  secureAuthOptions,
  securePhoneNumberOptions,
  sessionPrincipal,
} from '@teamblind/axeda-better-auth';
import type { Axeda, AssignmentScope } from '@teamblind/axeda-core';
import { CLIENT_IP_HEADER } from '../common/client-ip.js';
import { type AppConfig, appUrl } from '../config/config.js';
import { businessDetailsProblems } from './business-details.js';
import { confirmEmailOnLink, newEmailLink } from './email-change.js';
import { nameRule } from './profile-name.js';
import { invitationPlace } from './invitation-place.js';
import { invitationPlugin } from './invitation-plugin.js';
import { myAccessPlugin } from './my-access-plugin.js';
import { passwordPlugin } from './password-plugin.js';
import { canGrant, grantorLevel } from './grant-policy.js';
import { mailerFromConfig } from './mail/from-config.js';
import type { Mailer, PhoneChannel, PhoneSender } from './messaging.js';
import { phoneFromConfig } from './sms/from-config.js';
import type { PushSender } from '../modules/push/push.sender.js';
import { PERMISSION_CATALOG, ROLE_PLACES, ROLES } from './permissions.js';
import { HEADLESS_CODE, headlessMessage, placeLeftWithoutHead } from './place-heads.js';
import { verificationLink } from './verification-link.js';
import { decideAccess, fitsLimit, LIMITS, limitOf } from '../platform/entitlements.js';
import {
  anyMarkingRole,
  companyEntitlements,
  countActiveSites,
  countActiveWorkers,
} from '../platform/usage.js';

export type { Mailer, PhoneSender } from './messaging.js';

export interface Messaging {
  mailer?: Mailer;
  phone?: PhoneSender;
  /** Notificaciones push (ADR 0021); las pruebas ponen uno falso. */
  push?: PushSender;
}

/**
 * Canal que pide el cliente para el código (`POST /api/auth/phone-number/send-otp?channel=sms`): el
 * frontend ofrece "mándamelo por SMS" si no llegó por WhatsApp (ADR 0021). Cualquier otro valor se ignora.
 */
export function requestedChannel(ctx: unknown): PhoneChannel | undefined {
  if (typeof ctx !== 'object' || ctx === null) return undefined;
  const c = ctx as { query?: Record<string, unknown>; request?: Request };
  let value = c.query?.['channel'];
  if (value === undefined && c.request?.url) value = new URL(c.request.url).searchParams.get('channel');
  return value === 'sms' || value === 'whatsapp' ? value : undefined;
}

/**
 * El envío del código para crear una contraseña nueva. Cuenta en el mismo tope por número que el código
 * de acceso (el de `securePhoneNumberOptions`) y nunca falla hacia el cliente: Better Auth solo lo llama
 * si la cuenta existe, así que un 429 o un 500 aquí revelaría quién tiene cuenta. Lo que falla se
 * registra, sin el código ni el número.
 */
export function passwordResetSender(phone: PhoneSender, log: (msg: string) => void = (m) => console.warn(m)) {
  const throttled = securePhoneNumberOptions({
    sendOTP: ({ phoneNumber: to, code }, ctx) =>
      phone.send(to, { kind: 'password-reset', code }, requestedChannel(ctx)),
  });
  return async (
    data: { phoneNumber: string; code: string },
    ctx?: Parameters<typeof throttled.sendOTP>[1],
  ) => {
    try {
      await throttled.sendOTP(data, ctx);
    } catch (err) {
      log(
        `[mensajes] no se mandó el código de contraseña nueva: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };
}

/** Rutas de Axeda que otorgan o quitan roles: pasan antes por GRANT_POLICY. */
const GRANT_ROUTES = {
  '/axeda/assignment/create': 'axeda:assignment:manage',
  '/axeda/assignment/revoke': 'axeda:assignment:manage',
  '/axeda/invitation/create': 'axeda:invitation:manage',
} as const;
const ACTING_LEADER = 'acting-leader';

/**
 * Un negocio nace con su administrador y una sede con su líder (ADR 0033): se crean en Tempora
 * (`POST /companies/:companyId/businesses`, `POST /businesses/:businessId/sites`), que lo hace en un paso.
 */
const CREATE_IN_TEMPORA: Record<string, string> = {
  '/axeda/business/create':
    'Los negocios se crean en POST /api/v1/companies/:companyId/businesses, con su administrador.',
  '/axeda/site/create': 'Las sedes se crean en POST /api/v1/businesses/:businessId/sites, con su líder.',
};
const isGrantRoute = (path: string): path is keyof typeof GRANT_ROUTES => Object.hasOwn(GRANT_ROUTES, path);

/**
 * Configuración de Better Auth + Axeda. Se usa al arrancar y en scripts/migrate-auth.ts.
 * Better Auth y Axeda usan su propio pg.Pool, en el esquema auth (search_path en DATABASE_URL_AUTH).
 */
export function buildAuthOptions(config: AppConfig, messaging: Messaging = {}) {
  const mailer = messaging.mailer ?? mailerFromConfig(config);
  const phone = messaging.phone ?? phoneFromConfig(config);
  const pool = new pg.Pool({
    connectionString: config.DATABASE_URL_AUTH,
    max: config.AUTH_POOL_MAX,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
  });
  const axedaPlugin = axeda({
    permissions: [...PERMISSION_CATALOG],
    roles: ROLES,
    invitationDelivery: {
      // La URL base sale de la configuración, nunca de la cabecera Host.
      acceptUrl: (token) => `${appUrl(config)}/invitacion?token=${encodeURIComponent(token)}`,
      send: async (m) => {
        if (m.channel !== 'phone' || !m.phoneNumber) return mailer.sendInvitationEmail(m.email, m.link);
        // Quién invita y a dónde, para que la persona reconozca la invitación (ADR 0027).
        const { business, place } = await invitationPlace(pool, m.scope);
        return phone.send(m.phoneNumber, { kind: 'invitation', url: m.link, business, place });
      },
    },
  });
  const preset = secureAuthOptions({
    baseURL: config.BETTER_AUTH_URL,
    secret: config.BETTER_AUTH_SECRET,
    trustedOrigins: config.TRUSTED_ORIGINS,
    environment: config.NODE_ENV === 'production' ? 'production' : 'development',
    // Los límites de inicio de sesión, registro y códigos se cuentan en la base (tabla rateLimit del
    // esquema auth), no en memoria: valen igual con varias instancias de la API (ADR 0020).
    rateLimitStorage: 'database',
  });

  const instance = (): Axeda => axedaPlugin.instance();
  const options = {
    ...preset,
    // Cookie compartida entre subdominios del mismo dominio (app.tempora.mx y api.tempora.mx).
    // Sigue siendo SameSite=Lax: frontend y API deben estar en el mismo sitio (ADR 0008).
    advanced: {
      ...preset.advanced,
      // La IP la pone clientIpMiddleware con lo que resolvió Express; nunca la manda el cliente.
      ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
      ...(config.COOKIE_DOMAIN
        ? { crossSubDomainCookies: { enabled: true, domain: config.COOKIE_DOMAIN } }
        : {}),
    },
    database: pool,
    plugins: [
      axedaPlugin,
      // Acceso por teléfono (código por WhatsApp o SMS, ADR 0021). Registro e inicio de sesión en un paso.
      phoneNumber({
        ...securePhoneNumberOptions({
          sendOTP: ({ phoneNumber: to, code }, ctx) =>
            phone.send(to, { kind: 'otp', code }, requestedChannel(ctx)),
        }),
        // Crear una contraseña nueva con un código al teléfono (ADR 0024): solo para quien ya tiene su
        // número verificado (Better Auth no manda nada si no). Mismo tope por número que el acceso.
        sendPasswordResetOTP: passwordResetSender(phone),
      }),
      // Crear la contraseña desde Mi cuenta (ADR 0026).
      passwordPlugin(),
      // La pantalla del enlace de una invitación: qué es y crear la cuenta por correo (ADR 0028).
      invitationPlugin(pool),
      // Mis accesos en Mi perfil: rol, compañía, negocio y sede de cada asignación (ADR 0035).
      myAccessPlugin(pool),
    ],
    // Recuperar la contraseña: el enlace de Better Auth lleva a `redirectTo` (una pantalla del frontend
    // de confianza) con ?token=. Better Auth no revela si el correo existe y revoca las sesiones al
    // restablecer (preset de Axeda).
    emailAndPassword: {
      ...preset.emailAndPassword,
      sendResetPassword: async ({ user, url }: { user: { email: string }; url: string }) =>
        mailer.sendPasswordResetEmail(user.email, url),
    },
    // Agregar o cambiar el correo desde Mi perfil (ver email-change.ts). Con un correo confirmado, primero
    // se aprueba desde ese correo (ADR 0034).
    user: {
      changeEmail: {
        enabled: true,
        sendChangeEmailConfirmation: async ({ user, url }: { user: { email: string }; url: string }) =>
          mailer.sendEmailChangeApproval(user.email, verificationLink(url, appUrl(config))),
      },
    },
    // Cada intento manda un correo: el mismo tope que reenviar la confirmación.
    rateLimit: {
      ...preset.rateLimit,
      customRules: { ...preset.rateLimit.customRules, '/change-email': { window: 300, max: 3 } },
    },
    databaseHooks: {
      user: {
        update: {
          before: async (data: { email?: unknown; emailVerified?: unknown }, ctx: { path?: string } | null) =>
            confirmEmailOnLink(data, ctx?.path),
        },
      },
    },
    emailVerification: {
      sendOnSignUp: true,
      sendVerificationEmail: async ({ user, url }: { user: { email: string }; url: string }) =>
        mailer.sendVerificationEmail(user.email, verificationLink(newEmailLink(url), appUrl(config))),
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (Object.hasOwn(CREATE_IN_TEMPORA, ctx.path)) {
          throw new APIError('FORBIDDEN', {
            code: 'TEMPORA_CREATE_IN_TEMPORA',
            message: CREATE_IN_TEMPORA[ctx.path],
          });
        }
        await platformRules(pool, config, ctx.path, ctx.body);
        if (ctx.path === '/update-user') {
          nameRule(ctx.body);
          return;
        }
        if (ctx.path === '/axeda/site/restore') {
          const session = await getSessionFromCtx(ctx);
          if (session) await siteBusinessRule(pool, instance(), session.user.id, ctx.path, ctx.body);
          return;
        }
        if (ctx.path === '/axeda/business/delete') {
          const session = await getSessionFromCtx(ctx);
          if (session) await businessDeleteRule(pool, instance(), session.user.id, ctx.body);
          return;
        }
        if (ctx.path === '/axeda/business/update') {
          // Sin sesión responde Axeda (401).
          if (await getSessionFromCtx(ctx)) businessDetailsRule(ctx.body);
          return;
        }
        if (!isGrantRoute(ctx.path)) return;
        const permission = GRANT_ROUTES[ctx.path];
        const session = await getSessionFromCtx(ctx);
        if (!session) return; // Axeda responde 401.
        const grant = await describeGrant(pool, ctx.path, ctx.body);
        if (!grant) return; // Cuerpo inválido o asignación inexistente: Axeda responde.
        // El encargado tiene reglas propias (misma sede, uno por sede, a lo más un día): solo por Tempora.
        if (grant.roleKeys.includes(ACTING_LEADER)) {
          throw new APIError('FORBIDDEN', {
            code: 'TEMPORA_ACTING_LEADER_ROUTE',
            message: 'El encargado se designa y se revoca en /sites/:siteId/acting-leaders.',
          });
        }
        const ax = instance();
        const target = await ax.resolveTarget(grant.scope);
        if (!target) return; // Axeda responde que no existe.
        const scopes = await ax.scopesFor({ userId: session.user.id }, permission);
        if (!canGrant(grantorLevel(scopes, target), grant.roleKeys)) {
          throw new APIError('FORBIDDEN', {
            code: 'TEMPORA_GRANT_FORBIDDEN',
            message: 'No puedes otorgar ni quitar ese rol en este lugar.',
          });
        }
        const revoking = ctx.path === '/axeda/assignment/revoke';
        // Cada rol vive en su nivel: el administrador de negocio y RH en un negocio, el líder en una sede.
        if (!revoking && !rolesFitPlace(grant.roleKeys, grant.scope.type)) {
          throw new APIError('BAD_REQUEST', {
            code: 'TEMPORA_ROLE_PLACE',
            message: 'Ese rol no se da en este lugar.',
          });
        }
        const revokedId = field(ctx.body, 'id');
        if (revoking && typeof revokedId === 'string') {
          const headless = await placeLeftWithoutHead(pool, [revokedId]);
          if (headless) {
            throw new APIError('CONFLICT', {
              code: HEADLESS_CODE,
              message: headlessMessage(headless),
              details: headless,
            });
          }
        }
        if (target.type !== 'global') {
          await planRulesForGrant(pool, ctx.path, ctx.body, grant, target.companyId);
        }
      }),
    },
  };
  return { options, pool, axedaPlugin };
}

/** ¿Se puede dar cada uno de estos roles en un lugar de este tipo? (ROLE_PLACES, ADR 0033) */
export function rolesFitPlace(roleKeys: readonly string[], placeType: string): boolean {
  const places: Readonly<Record<string, readonly string[]>> = ROLE_PLACES;
  // Un rol que no declara Tempora se deja a GRANT_POLICY (exige nivel de compañía).
  return roleKeys.every((key) => !Object.hasOwn(places, key) || (places[key] ?? []).includes(placeType));
}

/** Un campo del cuerpo de una petición de Axeda (que Axeda valida después). */
const field = (body: unknown, key: string): unknown =>
  typeof body === 'object' && body !== null ? Reflect.get(body, key) : undefined;

/** Error de la plataforma desde el gancho: mismo `code` que las rutas de Tempora. */
function accessError(decision: { status: 402 | 403; code: string }): APIError {
  return decision.status === 402
    ? new APIError('PAYMENT_REQUIRED', {
        code: decision.code,
        message: 'La compañía está en solo lectura: revisa la suscripción.',
      })
    : new APIError('FORBIDDEN', {
        code: decision.code,
        message: 'El acceso de la compañía está bloqueado.',
      });
}

const planLimitError = (limit: string) =>
  new APIError('FORBIDDEN', {
    code: 'TEMPORA_PLAN_LIMIT',
    message: 'El plan de la compañía no admite más. Cambia de plan para agregar.',
    details: { limit },
  });

/** Rutas de Axeda que cambian un negocio o una sede que ya existe: la compañía sale de su `id`. */
const TENANT_CHANGE_ROUTES: Record<string, '"axedaSite"' | '"axedaBusiness"'> = {
  '/axeda/site/update': '"axedaSite"',
  '/axeda/site/set-status': '"axedaSite"',
  '/axeda/site/delete': '"axedaSite"',
  '/axeda/site/restore': '"axedaSite"',
  '/axeda/business/update': '"axedaBusiness"',
  '/axeda/business/set-status': '"axedaBusiness"',
  '/axeda/business/delete': '"axedaBusiness"',
  '/axeda/business/restore': '"axedaBusiness"',
};

/** La compañía de la que cuelga lo que la petición crea o cambia; undefined si no aplica o no existe. */
async function companyOfRequest(pool: pg.Pool, path: string, body: unknown) {
  if (path === '/axeda/site/create' || path === '/axeda/business/create') {
    const companyId = field(body, 'companyId');
    return typeof companyId === 'string' ? companyId : undefined; // Axeda valida el cuerpo.
  }
  const table = Object.hasOwn(TENANT_CHANGE_ROUTES, path) ? TENANT_CHANGE_ROUTES[path] : undefined;
  const id = field(body, 'id');
  if (!table || typeof id !== 'string') return undefined;
  // Incluye los borrados: restaurar parte de uno.
  const { rows } = await pool.query<{ companyId: string }>(`SELECT "companyId" FROM ${table} WHERE id = $1`, [
    id,
  ]);
  return rows[0]?.companyId;
}

/**
 * Reglas de GestorGlobal (ADR 0022) sobre rutas de Axeda que no pasan por los guards de Nest:
 * compañías nuevas solo por la plataforma; crear, cambiar, desactivar, borrar o restaurar negocios y
 * sedes respeta el acceso de la foto, y crear o restaurar una sede, su límite de sedes. Una compañía sin
 * foto (fuera de la plataforma) no tiene restricciones.
 */
export async function platformRules(pool: pg.Pool, config: AppConfig, path: string, body: unknown) {
  if (path === '/axeda/company/create' && config.GG_URL) {
    throw new APIError('FORBIDDEN', {
      code: 'TEMPORA_COMPANY_VIA_PLATFORM',
      message: 'Las compañías se dan de alta desde GestorGlobal.',
    });
  }
  const companyId = await companyOfRequest(pool, path, body);
  if (!companyId) return;
  const e = await companyEntitlements(pool, companyId);
  if (!e) return;
  const decision = decideAccess(e.access, { method: 'POST', permission: 'site:manage' });
  if (!decision.allowed) throw accessError(decision);
  // Una sede restaurada vuelve a contar, igual que una nueva.
  if (path === '/axeda/site/create' || path === '/axeda/site/restore') {
    const limit = limitOf(e, LIMITS.activeSites);
    if (limit !== null && !fitsLimit(limit, await countActiveSites(pool, companyId), 1)) {
      throw planLimitError(LIMITS.activeSites);
    }
  }
}

/**
 * Un negocio con sedes no se borra: Axeda no borra sus sedes, que quedarían colgando de un negocio borrado
 * y sin acceso para nadie. Solo se le dice a quien sí puede administrar los negocios de esa compañía; a
 * cualquier otro le responde Axeda (403 o 404), sin revelar si el negocio existe.
 */
async function businessDeleteRule(pool: pg.Pool, ax: Axeda, userId: string, body: unknown) {
  const id = field(body, 'id');
  if (typeof id !== 'string') return;
  const { rows } = await pool.query<{ companyId: string; sites: number }>(
    `SELECT b."companyId", count(s.id)::int AS sites
       FROM "axedaBusiness" b
       LEFT JOIN "axedaSite" s ON s."businessId" = b.id AND s."deletedAt" IS NULL
      WHERE b.id = $1
      GROUP BY b."companyId"`,
    [id],
  );
  const business = rows[0];
  if (!business || business.sites === 0) return;
  const scopes = await ax.scopesFor({ userId }, 'axeda:business:manage');
  const canManage = scopes.some(
    (s) => s.type === 'global' || (s.type === 'company' && s.id === business.companyId),
  );
  if (!canManage) return;
  throw new APIError('CONFLICT', {
    code: 'TEMPORA_BUSINESS_HAS_SITES',
    message: 'El negocio todavía tiene sedes. Elimínalas antes de eliminar el negocio.',
    details: { sites: business.sites },
  });
}

/**
 * Los datos de un negocio (descripción, clave y contacto) van en su `metadata`, que Axeda acepta libre: solo
 * se guardan los campos de Tempora, bien formados. No revela nada de la compañía, así que se dice a cualquiera
 * con sesión; quien no puede cambiar el negocio recibe después el 403 o 404 de Axeda si los datos sirven.
 */
export function businessDetailsRule(body: unknown) {
  const metadata = field(body, 'metadata');
  if (metadata === undefined) return;
  const fields = businessDetailsProblems(metadata);
  if (fields.length === 0) return;
  throw new APIError('BAD_REQUEST', {
    code: 'TEMPORA_BUSINESS_DETAILS_INVALID',
    message: 'Revisa los datos del negocio: descripción, clave y contacto.',
    details: { fields },
  });
}

/** La compañía y el negocio de la sede que se crea o se restaura; undefined si el cuerpo no sirve (Axeda responde). */
async function siteInRequest(
  pool: pg.Pool,
  path: string,
  body: unknown,
): Promise<{ companyId: string; businessId: string | null } | undefined> {
  if (path === '/axeda/site/create') {
    const companyId = field(body, 'companyId');
    const businessId = field(body, 'businessId') ?? null;
    if (typeof companyId !== 'string' || (businessId !== null && typeof businessId !== 'string')) {
      return undefined;
    }
    return { companyId, businessId };
  }
  const id = field(body, 'id');
  if (typeof id !== 'string') return undefined;
  const { rows } = await pool.query<{ companyId: string; businessId: string | null }>(
    `SELECT "companyId", "businessId" FROM "axedaSite" WHERE id = $1`,
    [id],
  );
  return rows[0];
}

/**
 * Una sede siempre pertenece a un negocio activo de su compañía, igual que pide el frontend: sin negocio
 * queda fuera de la vista y del alcance de quien administra los negocios, y Axeda no lo exige. Vale al
 * crearla y al restaurarla (un negocio borrado no recupera sedes). Como en businessDeleteRule, el motivo
 * solo se le dice a quien puede administrar sedes ahí; a cualquier otro le responde Axeda (403 o 404).
 */
export async function siteBusinessRule(
  pool: pg.Pool,
  ax: Axeda,
  userId: string,
  path: string,
  body: unknown,
) {
  const site = await siteInRequest(pool, path, body);
  if (!site) return;
  const { companyId, businessId } = site;
  const scopes = await ax.scopesFor({ userId }, 'axeda:site:manage');
  const canManage = scopes.some(
    (s) =>
      s.type === 'global' ||
      (s.type === 'company' && s.id === companyId) ||
      (s.type === 'business' && s.id === businessId),
  );
  if (!canManage) return;
  const restoring = path === '/axeda/site/restore';

  const { rows } = businessId
    ? await pool.query<{ status: string; deleted: boolean }>(
        `SELECT status, "deletedAt" IS NOT NULL AS deleted FROM "axedaBusiness" WHERE id = $1 AND "companyId" = $2`,
        [businessId, companyId],
      )
    : { rows: [] };
  const business = rows[0];
  if (!business || business.deleted) {
    if (restoring) {
      throw new APIError('CONFLICT', {
        code: 'TEMPORA_SITE_BUSINESS_GONE',
        message: 'El negocio de esta sede ya no existe, así que no se puede restaurar.',
      });
    }
    if (businessId === null) {
      throw new APIError('BAD_REQUEST', {
        code: 'TEMPORA_SITE_NEEDS_BUSINESS',
        message: 'Una sede debe pertenecer a un negocio. Elige uno.',
      });
    }
    // Uno de otra compañía o que no existe: Axeda responde 404. Uno borrado, igual.
    if (!business) return;
    throw new APIError('NOT_FOUND', {
      code: 'TEMPORA_BUSINESS_NOT_FOUND',
      message: 'El negocio no existe.',
    });
  }
  if (business.status !== 'active') {
    throw new APIError('CONFLICT', {
      code: 'TEMPORA_BUSINESS_INACTIVE',
      message: restoring
        ? 'El negocio de esta sede está inactivo. Actívalo para restaurarla.'
        : 'El negocio está inactivo. Actívalo para agregarle sedes.',
    });
  }
}

/**
 * Invitar, asignar o quitar roles en una compañía de la plataforma: bloqueada, nada; en solo lectura,
 * solo quitar (baja el uso); y una persona más que marca asistencia debe caber en
 * `trabajadores_activos`. Se revisa después de GRANT_POLICY.
 */
export async function planRulesForGrant(
  pool: pg.Pool,
  path: keyof typeof GRANT_ROUTES,
  body: unknown,
  grant: { roleKeys: string[] },
  companyId: string,
) {
  const e = await companyEntitlements(pool, companyId);
  if (!e) return;
  const revoking = path === '/axeda/assignment/revoke';
  const decision = decideAccess(e.access, {
    method: 'POST',
    permission: 'employee:manage',
    allowWhenReadOnly: revoking,
  });
  if (!decision.allowed) throw accessError(decision);
  if (revoking) return;
  const limit = limitOf(e, LIMITS.activeWorkers);
  if (limit === null) return;
  const { rows } = await pool.query<{ id: string }>(`SELECT id FROM "axedaRole" WHERE key = ANY($1)`, [
    grant.roleKeys,
  ]);
  if (
    !(await anyMarkingRole(
      pool,
      rows.map((r) => r.id),
    ))
  )
    return;
  const usage = await countActiveWorkers(pool, companyId, new Date());
  const userId = field(body, 'userId');
  // Asignar a quien ya marca en la compañía no suma a nadie.
  const adding =
    path === '/axeda/assignment/create' && typeof userId === 'string' && usage.userIds.has(userId) ? 0 : 1;
  if (!fitsLimit(limit, usage.total, adding)) throw planLimitError(LIMITS.activeWorkers);
}

function toScope(type: string, id: string): AssignmentScope | null {
  if (type === 'global') return { type: 'global' };
  if (type === 'company' || type === 'business' || type === 'site') return { type, id };
  return null;
}

/** Qué roles y en qué lugar otorga o quita una petición de Axeda. Lee la base, no confía en el cliente para la revocación. */
async function describeGrant(
  pool: pg.Pool,
  path: string,
  body: unknown,
): Promise<{ scope: AssignmentScope; roleKeys: string[] } | null> {
  const b = (body ?? {}) as { scope?: AssignmentScope; roleId?: unknown; roleIds?: unknown; id?: unknown };
  if (path === '/axeda/assignment/revoke') {
    if (typeof b.id !== 'string') return null;
    const { rows } = await pool.query<{ scopeType: string; scopeId: string; key: string }>(
      `SELECT a."scopeType", a."scopeId", r.key FROM "axedaAssignment" a JOIN "axedaRole" r ON r.id = a."roleId" WHERE a.id = $1`,
      [b.id],
    );
    const row = rows[0];
    if (!row) return null;
    const scope = toScope(row.scopeType, row.scopeId);
    if (!scope) return null;
    return { scope, roleKeys: [row.key] };
  }
  const roleIds = path === '/axeda/assignment/create' ? [b.roleId] : b.roleIds;
  if (!b.scope || !Array.isArray(roleIds) || !roleIds.every((r) => typeof r === 'string')) return null;
  const { rows } = await pool.query<{ id: string; key: string }>(
    `SELECT id, key FROM "axedaRole" WHERE id = ANY($1)`,
    [roleIds],
  );
  // Un rol que no existe se deja a Axeda (responde que no existe).
  if (rows.length !== new Set(roleIds).size) return null;
  return { scope: b.scope, roleKeys: rows.map((r) => r.key) };
}

/** Crea las tablas de Better Auth y Axeda en el esquema auth (idempotente). */
export async function migrateAuth(config: AppConfig) {
  const { options, pool } = buildAuthOptions(config);
  try {
    await (await getMigrations(options)).runMigrations();
  } finally {
    await pool.end();
  }
}

export async function createAuth(config: AppConfig, messaging?: Messaging) {
  const { options, pool, axedaPlugin } = buildAuthOptions(config, messaging);
  const auth = betterAuth(options);
  await auth.$context;
  // Verifica que la base tenga transacciones reales y sincroniza los roles: si falla, no arranca.
  await axedaPlugin.start();
  return {
    auth,
    axeda: axedaPlugin.instance(),
    principal: sessionPrincipal(auth),
    pool,
    async close() {
      await pool.end();
    },
  };
}

export type AuthService = Awaited<ReturnType<typeof createAuth>>;
export const AUTH = Symbol('AUTH');
