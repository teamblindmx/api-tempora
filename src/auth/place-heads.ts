import type pg from 'pg';
import { PLACE_HEAD } from './permissions.js';

/** El negocio o la sede que se quedaría sin su responsable. */
export interface HeadlessPlace {
  type: 'business' | 'site';
  id: string;
}

/**
 * Todo negocio tiene un administrador y toda sede un líder (ADR 0033). Devuelve el primer lugar que se
 * quedaría sin el suyo si se quitan estas asignaciones; null si ninguno. Un negocio o una sede ya
 * eliminados no cuentan, ni las asignaciones vencidas. Lee el esquema auth con el pool de Better Auth.
 */
export async function placeLeftWithoutHead(
  pool: pg.Pool,
  revokedAssignmentIds: readonly string[],
): Promise<HeadlessPlace | null> {
  if (revokedAssignmentIds.length === 0) return null;
  const { rows } = await pool.query<HeadlessPlace>(
    `SELECT a."scopeType" AS type, a."scopeId" AS id
       FROM "axedaAssignment" a
       JOIN "axedaRole" r ON r.id = a."roleId"
      WHERE a.id = ANY($1)
        AND ((a."scopeType" = 'business' AND r.key = $2
              AND EXISTS (SELECT 1 FROM "axedaBusiness" b WHERE b.id = a."scopeId" AND b."deletedAt" IS NULL))
          OR (a."scopeType" = 'site' AND r.key = $3
              AND EXISTS (SELECT 1 FROM "axedaSite" s WHERE s.id = a."scopeId" AND s."deletedAt" IS NULL)))
        AND NOT EXISTS (
          SELECT 1 FROM "axedaAssignment" o
           WHERE o."roleId" = a."roleId" AND o."scopeType" = a."scopeType" AND o."scopeId" = a."scopeId"
             AND o.id <> ALL($1)
             AND (o."expiresAt" IS NULL OR o."expiresAt" > now()))
      LIMIT 1`,
    [[...revokedAssignmentIds], PLACE_HEAD.business, PLACE_HEAD.site],
  );
  return rows[0] ?? null;
}

export const HEADLESS_CODE = 'TEMPORA_PLACE_NEEDS_HEAD';

export const headlessMessage = (place: HeadlessPlace) =>
  place.type === 'business'
    ? 'El negocio necesita un administrador. Nombra a otro antes de quitar a esta persona.'
    : 'La sede necesita un líder. Nombra a otro antes de quitar a esta persona.';
