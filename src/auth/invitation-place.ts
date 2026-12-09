import type pg from 'pg';

/** De quién es la invitación y a qué lugar, para el mensaje al teléfono (plantilla tempora_invitacion). */
export interface InvitationPlace {
  /** Negocio que invita; si la sede no tiene negocio, la compañía. */
  business: string;
  /** "sede Guadalajara", o "todas sus sedes" si la invitación es al negocio o a la compañía. */
  place: string;
}

const ALL_SITES = 'todas sus sedes';
const FALLBACK: InvitationPlace = { business: 'Tempora', place: 'todas las sedes' };
/** Meta no acepta parámetros vacíos ni muy largos; un nombre de más de 60 se corta. */
const clip = (text: string) => (text.length > 60 ? `${text.slice(0, 59).trimEnd()}…` : text);

/**
 * Busca los nombres para la invitación. Nunca falla: si algo no se encuentra, usa textos genéricos, porque
 * un error aquí haría fallar el envío de una invitación que ya se creó.
 */
export async function invitationPlace(
  pool: pg.Pool,
  scope: { type: string; id?: string | null },
): Promise<InvitationPlace> {
  try {
    if (scope.type === 'site' && scope.id) {
      const { rows } = await pool.query<{ site: string; business: string | null; company: string }>(
        `SELECT s.name AS site, b.name AS business, c.name AS company
           FROM "axedaSite" s
           JOIN "axedaCompany" c ON c.id = s."companyId"
           LEFT JOIN "axedaBusiness" b ON b.id = s."businessId"
          WHERE s.id = $1`,
        [scope.id],
      );
      const r = rows[0];
      if (r) return { business: clip(r.business ?? r.company), place: clip(`sede ${r.site}`) };
    }
    if (scope.type === 'business' && scope.id) {
      const { rows } = await pool.query<{ name: string }>(`SELECT name FROM "axedaBusiness" WHERE id = $1`, [
        scope.id,
      ]);
      if (rows[0]) return { business: clip(rows[0].name), place: ALL_SITES };
    }
    if (scope.type === 'company' && scope.id) {
      const { rows } = await pool.query<{ name: string }>(`SELECT name FROM "axedaCompany" WHERE id = $1`, [
        scope.id,
      ]);
      if (rows[0]) return { business: clip(rows[0].name), place: ALL_SITES };
    }
  } catch (err) {
    console.warn(
      `[mensajes] no se encontraron los nombres de la invitación: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return FALLBACK;
}
