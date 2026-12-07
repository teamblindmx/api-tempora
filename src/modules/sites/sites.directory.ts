import { Inject, Injectable } from '@nestjs/common';
import { AUTH, type AuthService } from '../../auth/auth.js';

export interface AxedaSiteRow {
  id: string;
  slug: string;
  name: string;
  status: 'active' | 'inactive';
  businessId: string | null;
  businessName: string | null;
}

/**
 * Lee las sedes de Axeda (esquema auth) con su negocio. Solo lee, con el pool de Better Auth: tempora_app
 * no ve auth. El lugar sale del contexto que llenó PermissionGuard, nunca del cliente.
 */
@Injectable()
export class SitesDirectory {
  constructor(@Inject(AUTH) private readonly auth: AuthService) {}

  /** Las sedes (no dadas de baja) de una compañía, o solo las de un negocio. */
  async list(scope: { companyId: string; businessId?: string | undefined }): Promise<AxedaSiteRow[]> {
    const { rows } = await this.auth.pool.query<AxedaSiteRow>(
      `SELECT s.id, s.slug, s.name,
              CASE WHEN s.status = 'active' THEN 'active' ELSE 'inactive' END AS status,
              s."businessId", b.name AS "businessName"
         FROM "axedaSite" s
         LEFT JOIN "axedaBusiness" b ON b.id = s."businessId"
        WHERE s."companyId" = $1 AND s."deletedAt" IS NULL
          AND ($2::text IS NULL OR s."businessId" = $2)
        ORDER BY lower(s.name), s.id`,
      [scope.companyId, scope.businessId ?? null],
    );
    return rows;
  }
}
