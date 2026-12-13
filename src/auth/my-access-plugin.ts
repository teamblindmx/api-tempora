import type { BetterAuthPlugin } from 'better-auth';
import { createAuthEndpoint, sessionMiddleware } from 'better-auth/api';
import type pg from 'pg';
import { ROLES } from './permissions.js';

/**
 * Mis accesos, para Mi perfil (ADR 0035): con qué rol y en qué compañía, negocio y sede está la cuenta.
 * `/axeda/me` solo trae ids, y quien trabaja en una sede no puede leer su compañía ni su negocio para
 * sacar los nombres. Esta ruta solo lee las asignaciones de la sesión: nunca las de otra persona.
 *
 * `GET /api/auth/tempora/my-access` →
 * `{ items: [{ id, role, scope, company, business, site, expiresAt, groups }] }`.
 * Solo asignaciones vigentes, con rol activo y lugar no borrado. Si es de una sede, trae su negocio (si
 * tiene) y su compañía; si es de un negocio, su compañía; si es global, ningún lugar.
 *
 * `groups` dice qué abarca el acceso: en una compañía, cada negocio con sus sedes (y, con `id: null`, las
 * sedes que no tienen negocio); en un negocio, ese negocio con sus sedes. En una sede o global va vacío.
 */

const ROLE_NAMES = new Map<string, string>([
  ...Object.entries(ROLES).map(([key, role]) => [key, role.name] as const),
  ['super-admin', 'Dueño de la plataforma'],
]);

/** Una persona tiene pocas asignaciones; el tope solo evita una respuesta sin fin. */
const MAX_ITEMS = 100;

type ScopeType = 'global' | 'company' | 'business' | 'site';

interface AccessRow {
  id: string;
  roleKey: string;
  roleName: string;
  scopeType: ScopeType;
  scopeId: string | null;
  company: string | null;
  business: string | null;
  site: string | null;
  expiresAt: Date | null;
}

interface Place {
  id: string;
  name: string;
}

/** Un negocio con sus sedes. `id: null` junta las sedes de la compañía que no tienen negocio. */
export interface AccessGroup {
  id: string | null;
  name: string | null;
  sites: Place[];
}

/** Negocios y sedes no borrados de las compañías y los negocios dados, en orden por nombre. */
async function placesUnder(pool: pg.Pool, companyIds: string[], businessIds: string[]) {
  if (companyIds.length === 0 && businessIds.length === 0) {
    return { businesses: [], sites: [] };
  }
  const [businesses, sites] = await Promise.all([
    pool.query<Place & { companyId: string }>(
      `SELECT id, name, "companyId" FROM "axedaBusiness"
        WHERE "deletedAt" IS NULL AND ("companyId" = ANY($1) OR id = ANY($2))
        ORDER BY name, id`,
      [companyIds, businessIds],
    ),
    pool.query<Place & { companyId: string; businessId: string | null }>(
      `SELECT s.id, s.name, s."companyId", s."businessId" FROM "axedaSite" s
         LEFT JOIN "axedaBusiness" b ON b.id = s."businessId"
        WHERE s."deletedAt" IS NULL AND b."deletedAt" IS NULL
          AND (s."companyId" = ANY($1) OR s."businessId" = ANY($2))
        ORDER BY s.name, s.id`,
      [companyIds, businessIds],
    ),
  ]);
  return { businesses: businesses.rows, sites: sites.rows };
}

export async function myAccess(pool: pg.Pool, userId: string, at: Date = new Date()) {
  const { rows } = await pool.query<AccessRow>(
    `SELECT a.id, r.key AS "roleKey", r.name AS "roleName", a."scopeType", a."scopeId",
            c.name AS company, b.name AS business, s.name AS site, a."expiresAt"
       FROM "axedaAssignment" a
       JOIN "axedaRole" r ON r.id = a."roleId"
       LEFT JOIN "axedaSite" s ON a."scopeType" = 'site' AND s.id = a."scopeId"
       LEFT JOIN "axedaBusiness" b
              ON b.id = CASE a."scopeType" WHEN 'business' THEN a."scopeId" WHEN 'site' THEN s."businessId" END
       LEFT JOIN "axedaCompany" c
              ON c.id = CASE a."scopeType" WHEN 'company' THEN a."scopeId"
                                            WHEN 'business' THEN b."companyId"
                                            WHEN 'site' THEN s."companyId" END
      WHERE a."userId" = $1
        AND (a."expiresAt" IS NULL OR a."expiresAt" > $2)
        AND r.status = 'active'
        AND CASE a."scopeType" WHEN 'site' THEN s.id IS NOT NULL AND s."deletedAt" IS NULL
                               WHEN 'business' THEN b.id IS NOT NULL AND b."deletedAt" IS NULL
                               WHEN 'company' THEN c.id IS NOT NULL AND c."deletedAt" IS NULL
                               ELSE a."scopeType" = 'global' END
      ORDER BY a."createdAt", a.id
      LIMIT $3`,
    [userId, at, MAX_ITEMS],
  );

  const idsOf = (scope: ScopeType) => [
    ...new Set(rows.flatMap((r) => (r.scopeType === scope && r.scopeId ? [r.scopeId] : []))),
  ];
  const { businesses, sites } = await placesUnder(pool, idsOf('company'), idsOf('business'));
  const sitesOf = (businessId: string | null, companyId?: string) =>
    sites
      .filter((s) => s.businessId === businessId && (companyId === undefined || s.companyId === companyId))
      .map(({ id, name }) => ({ id, name }));

  const groupsOf = (r: AccessRow): AccessGroup[] => {
    if (r.scopeType === 'business') {
      return [{ id: r.scopeId, name: r.business, sites: sitesOf(r.scopeId) }];
    }
    if (r.scopeType !== 'company') return [];
    const groups: AccessGroup[] = businesses
      .filter((b) => b.companyId === r.scopeId)
      .map((b) => ({ id: b.id, name: b.name, sites: sitesOf(b.id) }));
    const loose = sitesOf(null, r.scopeId ?? undefined);
    return loose.length > 0 ? [...groups, { id: null, name: null, sites: loose }] : groups;
  };

  return rows.map((r) => ({
    id: r.id,
    role: ROLE_NAMES.get(r.roleKey) ?? r.roleName,
    scope: r.scopeType,
    company: r.company,
    business: r.business,
    site: r.site,
    expiresAt: r.expiresAt ? new Date(r.expiresAt).toISOString() : null,
    groups: groupsOf(r),
  }));
}

export const myAccessPlugin = (pool: pg.Pool) =>
  ({
    id: 'tempora-my-access',
    endpoints: {
      myAccess: createAuthEndpoint(
        '/tempora/my-access',
        { method: 'GET', use: [sessionMiddleware] },
        async (ctx) => ctx.json({ items: await myAccess(pool, ctx.context.session.user.id) }),
      ),
    },
  }) satisfies BetterAuthPlugin;
