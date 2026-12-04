import type pg from 'pg';
import { PERMISSIONS } from '../auth/permissions.js';
import type { Access } from './entitlements.js';

/**
 * Consultas de uso sobre Axeda (esquema auth) con el pool de Better Auth: cuántas personas marcan y
 * cuántas sedes tiene una compañía. Las usan el gancho de Better Auth (límites del plan) y las
 * métricas del contrato. Solo leen.
 */

/** Alcances de una compañía en Axeda: ella, sus negocios y sus sedes (sin borrados). */
const COMPANY_SCOPES = `
  SELECT 'company'::text AS t, $1::text AS id
  UNION ALL SELECT 'business', id FROM "axedaBusiness" WHERE "companyId" = $1 AND "deletedAt" IS NULL
  UNION ALL SELECT 'site', id FROM "axedaSite" WHERE "companyId" = $1 AND "deletedAt" IS NULL`;

/** Roles activos que marcan asistencia ($2 = el permiso). */
const MARKING_ROLES = `SELECT id FROM "axedaRole" WHERE status = 'active' AND permissions ? $2`;

/**
 * Personas que registran jornada en la compañía (límite `trabajadores_activos`): con una asignación
 * vigente de un rol que marca asistencia en la compañía, uno de sus negocios o una de sus sedes, sin
 * bloquear. Más las invitaciones pendientes con uno de esos roles, que ya apartan su lugar.
 */
export async function countActiveWorkers(
  pool: pg.Pool,
  companyId: string,
  at: Date,
): Promise<{ assigned: number; invited: number; total: number; userIds: Set<string> }> {
  const { rows: users } = await pool.query<{ userId: string }>(
    `WITH scopes AS (${COMPANY_SCOPES}), marking AS (${MARKING_ROLES})
     SELECT DISTINCT a."userId"
       FROM "axedaAssignment" a
       JOIN scopes s ON s.t = a."scopeType" AND s.id = a."scopeId"
       JOIN "user" u ON u.id = a."userId"
      WHERE a."roleId" IN (SELECT id FROM marking)
        AND (a."expiresAt" IS NULL OR a."expiresAt" > $3)
        AND u.banned IS NOT TRUE`,
    [companyId, PERMISSIONS.attendanceMark, at],
  );
  const { rows: inv } = await pool.query<{ n: number }>(
    `WITH scopes AS (${COMPANY_SCOPES}), marking AS (${MARKING_ROLES})
     SELECT count(*)::int AS n
       FROM "axedaInvitation" i
       JOIN scopes s ON s.t = i."scopeType" AND s.id = i."scopeId"
      WHERE i."acceptedAt" IS NULL AND i."revokedAt" IS NULL AND i."expiresAt" > $3
        AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(i."roleIds") r(id) WHERE r.id IN (SELECT id FROM marking))`,
    [companyId, PERMISSIONS.attendanceMark, at],
  );
  const userIds = new Set(users.map((u) => u.userId));
  const invited = inv[0]?.n ?? 0;
  return { assigned: userIds.size, invited, total: userIds.size + invited, userIds };
}

/** Sedes de Axeda de la compañía que no están borradas (límite `sedes_activas`). */
export async function countActiveSites(pool: pg.Pool, companyId: string): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM "axedaSite" WHERE "companyId" = $1 AND "deletedAt" IS NULL`,
    [companyId],
  );
  return rows[0]?.n ?? 0;
}

/** ¿Alguno de estos roles marca asistencia? */
export async function anyMarkingRole(pool: pg.Pool, roleIds: readonly string[]): Promise<boolean> {
  if (roleIds.length === 0) return false;
  const { rows } = await pool.query<{ ok: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM "axedaRole" WHERE id = ANY($1) AND permissions ? $2) AS ok`,
    [roleIds, PERMISSIONS.attendanceMark],
  );
  return rows[0]?.ok ?? false;
}

/**
 * La foto de la compañía, leída por el pool de Better Auth (tempora_auth solo tiene SELECT sobre
 * platform.instance). null = la compañía no está en la plataforma (acceso completo, sin límites).
 */
export async function companyEntitlements(
  pool: pg.Pool,
  companyId: string,
): Promise<{ access: Access; limits: Record<string, number | null> } | null> {
  const { rows } = await pool.query<{ access: Access; limits: Record<string, number | null> }>(
    `SELECT access, limits FROM platform.instance WHERE company_id = $1`,
    [companyId],
  );
  return rows[0] ?? null;
}
