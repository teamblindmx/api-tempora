import { Inject, Injectable } from '@nestjs/common';
import { AUTH, type AuthService } from '../../auth/auth.js';

/** Dónde se consulta a las personas: una compañía, un negocio o una sede de Axeda. */
export interface StaffScope {
  type: 'company' | 'business' | 'site';
  id: string;
}

export interface StaffUser {
  id: string;
  name: string;
  email: string;
  phoneNumber: string | null;
  banned: boolean;
  emailVerified: boolean;
  phoneNumberVerified: boolean;
}

export interface StaffAssignment {
  assignmentId: string;
  userId: string;
  scopeType: 'company' | 'business' | 'site';
  scopeId: string;
  scopeName: string | null;
  roleKey: string;
  roleName: string;
  expiresAt: Date | null;
}

export type StaffSort = 'name' | '-name' | 'recent';

export interface StaffQuery {
  q?: string | undefined;
  siteId?: string | undefined;
  /** Clave del rol (worker, leader…). */
  role?: string | undefined;
  status?: 'active' | 'banned' | 'unverified' | undefined;
  /**
   * `incomplete`: solo quienes NO están en `completeProfileUserIds` (los ids con todos sus datos laborales,
   * que salen de la base de Tempora: aquí solo se leen las cuentas).
   */
  profile?: 'incomplete' | undefined;
  completeProfileUserIds?: readonly string[] | undefined;
  sort?: StaffSort | undefined;
  limit: number;
  offset: number;
}

/**
 * Qué asignaciones caen "dentro" de cada lugar. Una compañía incluye a quien tiene un rol en ella, en
 * uno de sus negocios o en una de sus sedes; un negocio, a quien tiene un rol en él o en sus sedes; una
 * sede, solo a quien tiene un rol en esa sede. Las sedes y negocios dados de baja no cuentan.
 */
const SCOPE_PREDICATE: Record<StaffScope['type'], string> = {
  company: `(a."scopeType" = 'company' AND a."scopeId" = $1)
    OR (a."scopeType" = 'business' AND a."scopeId" IN
        (SELECT id FROM "axedaBusiness" WHERE "companyId" = $1 AND "deletedAt" IS NULL))
    OR (a."scopeType" = 'site' AND a."scopeId" IN
        (SELECT id FROM "axedaSite" WHERE "companyId" = $1 AND "deletedAt" IS NULL))`,
  business: `(a."scopeType" = 'business' AND a."scopeId" = $1)
    OR (a."scopeType" = 'site' AND a."scopeId" IN
        (SELECT id FROM "axedaSite" WHERE "businessId" = $1 AND "deletedAt" IS NULL))`,
  site: `a."scopeType" = 'site' AND a."scopeId" = $1`,
};

/**
 * Cuenta que puede entrar pero con un contacto sin verificar: un correo real (no el de relleno de quien entra
 * solo con teléfono) o un celular que aún no confirmó. Las bloqueadas no cuentan: ya no pueden entrar.
 */
const UNVERIFIED = `(COALESCE(u.banned, false) = false AND (
    (u.email NOT LIKE '%@phone.invalid' AND NOT u."emailVerified")
    OR (u."phoneNumber" IS NOT NULL AND NOT COALESCE(u."phoneNumberVerified", false))))`;

/** Asignaciones vigentes (con rol activo) de un lugar. $1 = id del lugar, $2 = ahora. */
const scopedAssignments = (type: StaffScope['type']) => `WITH scoped AS (
  SELECT a.id AS "assignmentId", a."userId", a."scopeType", a."scopeId", a."expiresAt",
         r.key AS "roleKey", r.name AS "roleName",
         COALESCE(s.name, b.name, c.name) AS "scopeName"
    FROM "axedaAssignment" a
    JOIN "axedaRole" r ON r.id = a."roleId"
    LEFT JOIN "axedaSite" s ON a."scopeType" = 'site' AND s.id = a."scopeId"
    LEFT JOIN "axedaBusiness" b ON a."scopeType" = 'business' AND b.id = a."scopeId"
    LEFT JOIN "axedaCompany" c ON a."scopeType" = 'company' AND c.id = a."scopeId"
   WHERE (a."expiresAt" IS NULL OR a."expiresAt" > $2)
     AND r.status = 'active'
     AND (${SCOPE_PREDICATE[type]})
)`;

/** El orden de la lista: una lista blanca, nunca texto del cliente dentro del SQL. */
const ORDER_BY: Record<StaffSort, string> = {
  name: 'lower(u.name), u.id',
  '-name': 'lower(u.name) DESC, u.id DESC',
  recent: 'u."createdAt" DESC, u.id',
};

/** Escapa los comodines de LIKE para que la búsqueda sea literal. */
const likePattern = (q: string) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/**
 * Lectura de las personas de Axeda (esquema auth) para el módulo de empleados. Solo lee, con el pool de
 * Better Auth (tempora_app no ve auth). El permiso sobre el lugar ya lo comprobó PermissionGuard y los
 * ids del lugar salen del contexto, nunca del cliente; todo va con parámetros.
 */
@Injectable()
export class StaffDirectory {
  constructor(@Inject(AUTH) private readonly auth: AuthService) {}

  /** Una página de personas del lugar (por nombre, salvo que se pida otro orden) y cuántas hay en total. */
  async page(scope: StaffScope, at: Date, query: StaffQuery): Promise<{ users: StaffUser[]; total: number }> {
    const params: unknown[] = [scope.id, at];
    const conds = ['u.id IN (SELECT "userId" FROM scoped)'];
    // Rol y sede se piden sobre la misma asignación: "trabajador en Monterrey", no un trabajador de otra
    // sede que además es líder en Monterrey.
    const onAssignment: string[] = [];
    if (query.siteId && scope.type !== 'site') {
      params.push(query.siteId);
      onAssignment.push(`x."scopeType" = 'site' AND x."scopeId" = $${params.length}`);
    }
    if (query.role) {
      params.push(query.role);
      onAssignment.push(`x."roleKey" = $${params.length}`);
    }
    if (onAssignment.length > 0) {
      conds.push(`EXISTS (SELECT 1 FROM scoped x WHERE x."userId" = u.id AND ${onAssignment.join(' AND ')})`);
    }
    if (query.profile === 'incomplete') {
      params.push([...(query.completeProfileUserIds ?? [])]);
      conds.push(`u.id <> ALL($${params.length}::text[])`);
    }
    if (query.status === 'unverified') conds.push(UNVERIFIED);
    else if (query.status)
      conds.push(`COALESCE(u.banned, false) = ${query.status === 'banned' ? 'true' : 'false'}`);
    if (query.q) {
      params.push(likePattern(query.q));
      const p = `$${params.length}`;
      conds.push(
        `(u.name ILIKE ${p} ESCAPE '\\' OR u.email ILIKE ${p} ESCAPE '\\' OR u."phoneNumber" ILIKE ${p} ESCAPE '\\')`,
      );
    }
    const where = conds.join(' AND ');
    const cte = scopedAssignments(scope.type);
    const [rows, count] = await Promise.all([
      this.auth.pool.query<StaffUser>(
        `${cte}
         SELECT u.id, u.name, u.email, u."phoneNumber", COALESCE(u.banned, false) AS banned,
                u."emailVerified", COALESCE(u."phoneNumberVerified", false) AS "phoneNumberVerified"
           FROM "user" u WHERE ${where}
          ORDER BY ${ORDER_BY[query.sort ?? 'name']}
          LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, query.limit, query.offset],
      ),
      this.auth.pool.query<{ total: number }>(
        `${cte} SELECT COUNT(*)::int AS total FROM "user" u WHERE ${where}`,
        params,
      ),
    ]);
    return { users: rows.rows, total: count.rows[0]?.total ?? 0 };
  }

  /** Datos de Axeda de esas personas. */
  async users(userIds: readonly string[]): Promise<Map<string, StaffUser>> {
    if (userIds.length === 0) return new Map();
    const { rows } = await this.auth.pool.query<StaffUser>(
      `SELECT id, name, email, "phoneNumber", COALESCE(banned, false) AS banned,
              "emailVerified", COALESCE("phoneNumberVerified", false) AS "phoneNumberVerified"
         FROM "user" WHERE id = ANY($1)`,
      [[...new Set(userIds)]],
    );
    return new Map(rows.map((u) => [u.id, u]));
  }

  /** Cuántas personas hay en el lugar y cuántas en cada situación, con una sola consulta. */
  async summary(scope: StaffScope, at: Date, completeProfileUserIds: readonly string[]) {
    const { rows } = await this.auth.pool.query<{
      total: number;
      active: number;
      banned: number;
      unverified: number;
      incompleteProfile: number;
    }>(
      `${scopedAssignments(scope.type)}
       SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE COALESCE(u.banned, false) = false)::int AS active,
              COUNT(*) FILTER (WHERE COALESCE(u.banned, false) = true)::int AS banned,
              COUNT(*) FILTER (WHERE ${UNVERIFIED})::int AS unverified,
              COUNT(*) FILTER (WHERE u.id <> ALL($3::text[]))::int AS "incompleteProfile"
         FROM "user" u WHERE u.id IN (SELECT "userId" FROM scoped)`,
      [scope.id, at, [...completeProfileUserIds]],
    );
    return rows[0] ?? { total: 0, active: 0, banned: 0, unverified: 0, incompleteProfile: 0 };
  }

  /** Sus asignaciones vigentes dentro del lugar. Una persona sin ninguna no es "de este lugar". */
  async assignments(scope: StaffScope, at: Date, userIds: readonly string[]): Promise<StaffAssignment[]> {
    if (userIds.length === 0) return [];
    const { rows } = await this.auth.pool.query<StaffAssignment>(
      `${scopedAssignments(scope.type)}
       SELECT * FROM scoped WHERE "userId" = ANY($3)
        ORDER BY "scopeType", "scopeName", "roleKey"`,
      [scope.id, at, [...new Set(userIds)]],
    );
    return rows;
  }

  /** ¿Es `place` (la compañía, un negocio o una sede, vigentes) parte de este lugar, o el lugar mismo? */
  async placeInScope(scope: StaffScope, place: StaffScope): Promise<boolean> {
    if (place.type === 'site') return this.siteInScope(scope, place.id);
    if (place.type === 'business') {
      if (scope.type === 'site') return false;
      const sql =
        scope.type === 'company'
          ? `SELECT 1 FROM "axedaBusiness" WHERE id = $2 AND "companyId" = $1 AND "deletedAt" IS NULL`
          : `SELECT 1 FROM "axedaBusiness" WHERE id = $2 AND id = $1 AND "deletedAt" IS NULL`;
      const { rowCount } = await this.auth.pool.query(sql, [scope.id, place.id]);
      return (rowCount ?? 0) > 0;
    }
    return scope.type === 'company' && scope.id === place.id;
  }

  /** ¿Es `siteId` una sede (no dada de baja) de este lugar? */
  async siteInScope(scope: StaffScope, siteId: string): Promise<boolean> {
    const sql = {
      company: `SELECT 1 FROM "axedaSite" WHERE id = $2 AND "companyId" = $1 AND "deletedAt" IS NULL`,
      business: `SELECT 1 FROM "axedaSite" WHERE id = $2 AND "businessId" = $1 AND "deletedAt" IS NULL`,
      site: `SELECT 1 FROM "axedaSite" WHERE id = $2 AND id = $1 AND "deletedAt" IS NULL`,
    }[scope.type];
    const { rowCount } = await this.auth.pool.query(sql, [scope.id, siteId]);
    return (rowCount ?? 0) > 0;
  }
}
