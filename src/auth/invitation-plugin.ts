import { createHash, timingSafeEqual } from 'node:crypto';
import type { BetterAuthPlugin } from 'better-auth';
import { APIError, createAuthEndpoint } from 'better-auth/api';
import { setSessionCookie } from 'better-auth/cookies';
import type pg from 'pg';
import { z } from 'zod';
import { invitationPlace } from './invitation-place.js';
import { ROLES } from './permissions.js';

/**
 * La pantalla del enlace de una invitación (ADR 0028). Axeda solo trae `/axeda/invitation/accept`, que pide
 * una sesión del dueño verificado del correo o del número; no hay cómo saber, antes de entrar, qué invitación
 * es ni a quién va. Estas dos rutas cubren el hueco:
 *
 * - `GET /api/auth/tempora/invitation?token=` (sin sesión): quién invita, a qué negocio y sede, con qué rol,
 *   a qué contacto va y si ese contacto ya tiene cuenta. El token es un secreto de 256 bits que solo tiene
 *   quien recibió el mensaje; cualquier token que no sirva responde lo mismo (`AXEDA_INVITATION_INVALID`).
 * - `POST /api/auth/tempora/invitation/sign-up` `{ token, name, password }`: crea la cuenta de una invitación
 *   por correo con el correo ya confirmado (el enlace llegó a ese correo) y deja la sesión abierta. Sin esto,
 *   la persona tendría que registrarse, confirmar el correo con otro mensaje y volver al enlace.
 *
 * Las invitaciones por teléfono no necesitan ruta propia: se entra con el código (que crea la cuenta si no
 * existe) y se acepta.
 */

const ROLE_NAMES = new Map<string, string>(Object.entries(ROLES).map(([key, role]) => [key, role.name]));

interface StoredInvitation {
  id: string;
  email: string;
  channel: string | null;
  scopeType: string;
  scopeId: string;
  roleIds: string[] | string;
  invitedBy: string;
  secretHash: string;
  expiresAt: Date;
  acceptedAt: Date | null;
  revokedAt: Date | null;
}

const invalid = () =>
  new APIError('BAD_REQUEST', {
    code: 'AXEDA_INVITATION_INVALID',
    message: 'La invitación no es válida o ya venció.',
  });

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/** La invitación pendiente de ese token, o error. El secreto se compara siempre, exista o no. */
async function loadPending(pool: pg.Pool, token: string): Promise<StoredInvitation> {
  const dot = token.lastIndexOf('.');
  if (dot <= 0 || dot === token.length - 1) throw invalid();
  const { rows } = await pool.query<StoredInvitation>(
    `SELECT id, email, channel, "scopeType", "scopeId", "roleIds", "invitedBy", "secretHash",
            "expiresAt", "acceptedAt", "revokedAt"
       FROM "axedaInvitation" WHERE id = $1`,
    [token.slice(0, dot)],
  );
  const stored = rows[0];
  const expected = Buffer.from(stored?.secretHash ?? '0'.repeat(64));
  const given = Buffer.from(sha256(token.slice(dot + 1)));
  const matches = expected.length === given.length && timingSafeEqual(expected, given);
  if (!stored || !matches) throw invalid();
  if (stored.acceptedAt || stored.revokedAt || new Date(stored.expiresAt) <= new Date()) throw invalid();
  return stored;
}

const isPhone = (stored: StoredInvitation) => stored.channel === 'phone';

/** Los ids de rol vienen como arreglo o como texto JSON, según cómo los guardó el adaptador. */
function roleIdsOf(stored: StoredInvitation): string[] {
  if (Array.isArray(stored.roleIds)) return stored.roleIds;
  try {
    const parsed: unknown = JSON.parse(stored.roleIds);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

async function roleNames(pool: pg.Pool, ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const { rows } = await pool.query<{ key: string }>(`SELECT key FROM "axedaRole" WHERE id = ANY($1)`, [ids]);
  return rows.map((r) => ROLE_NAMES.get(r.key) ?? r.key);
}

/** El nombre de quien invitó, si tiene uno de verdad (quien entra por teléfono puede tener su número). */
async function inviterName(pool: pg.Pool, userId: string): Promise<string | null> {
  const { rows } = await pool.query<{ name: string | null; phoneNumber: string | null }>(
    `SELECT name, "phoneNumber" FROM "user" WHERE id = $1`,
    [userId],
  );
  const name = rows[0]?.name?.trim();
  if (!name || name === rows[0]?.phoneNumber || /^\+?\d[\d\s]*$/.test(name)) return null;
  return name;
}

async function contactHasAccount(pool: pg.Pool, stored: StoredInvitation): Promise<boolean> {
  const { rows } = isPhone(stored)
    ? await pool.query(`SELECT 1 FROM "user" WHERE "phoneNumber" = $1 AND "phoneNumberVerified" IS TRUE`, [
        stored.email,
      ])
    : await pool.query(`SELECT 1 FROM "user" WHERE lower(email) = $1`, [stored.email.toLowerCase()]);
  return rows.length > 0;
}

export const invitationPlugin = (pool: pg.Pool) =>
  ({
    id: 'tempora-invitation',
    endpoints: {
      invitationPreview: createAuthEndpoint(
        '/tempora/invitation',
        { method: 'GET', query: z.object({ token: z.string().min(1).max(512) }) },
        async (ctx) => {
          const stored = await loadPending(pool, ctx.query.token);
          const [place, roles, inviter, hasAccount] = await Promise.all([
            invitationPlace(pool, { type: stored.scopeType, id: stored.scopeId }),
            roleNames(pool, roleIdsOf(stored)),
            inviterName(pool, stored.invitedBy),
            contactHasAccount(pool, stored),
          ]);
          return ctx.json({
            channel: isPhone(stored) ? ('phone' as const) : ('email' as const),
            contact: stored.email,
            business: place.business,
            place: place.place,
            inviter,
            roles,
            expiresAt: new Date(stored.expiresAt).toISOString(),
            hasAccount,
          });
        },
      ),
      invitationSignUp: createAuthEndpoint(
        '/tempora/invitation/sign-up',
        {
          method: 'POST',
          body: z.object({
            token: z.string().min(1).max(512),
            name: z.string().trim().min(1).max(120),
            password: z.string(),
          }),
        },
        async (ctx) => {
          const { token, name, password } = ctx.body;
          const stored = await loadPending(pool, token);
          if (isPhone(stored)) throw invalid();
          const { minPasswordLength, maxPasswordLength } = ctx.context.password.config;
          if (password.length < minPasswordLength) {
            throw new APIError('BAD_REQUEST', { code: 'PASSWORD_TOO_SHORT', message: 'Password too short' });
          }
          if (password.length > maxPasswordLength) {
            throw new APIError('BAD_REQUEST', { code: 'PASSWORD_TOO_LONG', message: 'Password too long' });
          }
          if (await contactHasAccount(pool, stored)) {
            throw new APIError('BAD_REQUEST', {
              code: 'TEMPORA_ACCOUNT_EXISTS',
              message: 'Ese correo ya tiene cuenta: inicia sesión para aceptar la invitación.',
            });
          }
          const internal = ctx.context.internalAdapter;
          // El enlace llegó a este correo: quien lo abrió es su dueño, así que queda confirmado.
          const user = await internal.createUser(
            { email: stored.email, name, emailVerified: true },
            { method: 'email-password' },
          );
          await internal.linkAccount({
            userId: user.id,
            providerId: 'credential',
            accountId: user.id,
            password: await ctx.context.password.hash(password),
          });
          const session = await internal.createSession(user.id, false);
          await setSessionCookie(ctx, { session, user });
          return ctx.json({ user: { id: user.id, name: user.name } });
        },
      ),
    },
    rateLimit: [
      { pathMatcher: (path: string) => path === '/tempora/invitation', window: 60, max: 30 },
      { pathMatcher: (path: string) => path === '/tempora/invitation/sign-up', window: 300, max: 5 },
    ],
  }) satisfies BetterAuthPlugin;
