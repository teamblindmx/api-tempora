import { Controller, Get, Inject, Injectable, Module, Param } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { ClsService } from 'nestjs-cls';
import { createZodDto, ZodResponse } from 'nestjs-zod';
import { z } from 'zod';
import { AUTH, type AuthService } from '../../auth/auth.js';
import { canGrant, grantorLevel } from '../../auth/grant-policy.js';
import {
  GRANT_POLICY,
  type GrantLevel,
  PERMISSIONS,
  ROLE_PLACES,
  ROLES,
  type RoleKey,
} from '../../auth/permissions.js';
import { RequirePermission } from '../../auth/require-permission.decorator.js';
import type { RequestContext } from '../../tenancy/request-context.js';

const AssignableRolesSchema = z.object({
  items: z.array(
    z.object({
      /** Id del rol en Axeda: es el que lleva `invitation/create` y `assignment/create`. */
      id: z.string(),
      key: z.string(),
      name: z.string(),
      /** Nivel mínimo de quien lo otorga (ADR 0010). */
      grantLevel: z.enum(['site', 'business', 'company', 'global']),
    }),
  ),
});
class AssignableRolesDto extends createZodDto(AssignableRolesSchema) {}

/** De menos a más autoridad: es el orden en que se ofrecen los roles. */
const ORDER: readonly GrantLevel[] = ['site', 'business', 'company', 'global'];
/**
 * Roles que se otorgan por invitación o asignación. Quedan fuera `acting-leader` (se designa en
 * /sites/:siteId/acting-leaders, ADR 0019) y `owner` (solo la plataforma, ADR 0022).
 */
const KEYS = (['worker', 'leader', 'hr', 'business-admin'] as const satisfies readonly RoleKey[]).toSorted(
  (a, b) => ORDER.indexOf(GRANT_POLICY[a]) - ORDER.indexOf(GRANT_POLICY[b]),
);

/**
 * Qué roles puede otorgar quien consulta en un lugar. Es el mismo criterio que aplica el servidor al
 * invitar o asignar (ADR 0010: nivel de quien otorga, y Axeda además exige que cubra los permisos del
 * rol), para que el formulario de invitaciones no ofrezca lo que luego daría 403.
 */
@Injectable()
class AssignableRolesService {
  constructor(
    @Inject(AUTH) private readonly auth: AuthService,
    private readonly cls: ClsService<RequestContext>,
  ) {}

  async list(type: 'company' | 'business' | 'site') {
    const id = this.cls.get(type === 'company' ? 'companyId' : type === 'business' ? 'businessId' : 'siteId');
    const userId = this.cls.get('actor')?.userId;
    if (!id || !userId) throw new Error('Los roles asignables necesitan una ruta y una sesión');
    const { axeda, pool } = this.auth;
    const target = await axeda.resolveTarget({ type, id });
    if (!target) return { items: [] };

    const principal = { userId };
    const scopes = await axeda.scopesFor(principal, 'axeda:assignment:manage');
    const level = grantorLevel(scopes, target);
    // Solo los roles de este nivel (ADR 0033): en un negocio, administrador y RH; en una sede, líder y trabajador.
    const candidates = KEYS.filter((key) => ROLE_PLACES[key].includes(type) && canGrant(level, [key]));
    // Axeda deja otorgar un rol solo a quien cubre todos sus permisos en ese lugar.
    const covered: RoleKey[] = [];
    for (const key of candidates) {
      const checks = await Promise.all(ROLES[key].permissions.map((p) => axeda.can(principal, p, target)));
      if (checks.every(Boolean)) covered.push(key);
    }
    if (covered.length === 0) return { items: [] };

    const { rows } = await pool.query<{ id: string; key: string; name: string }>(
      `SELECT id, key, name FROM "axedaRole" WHERE key = ANY($1) AND status = 'active'`,
      [covered],
    );
    const byKey = new Map(rows.map((r) => [r.key, r]));
    return {
      items: covered.flatMap((key) => {
        const r = byKey.get(key);
        return r ? [{ id: r.id, key, name: r.name, grantLevel: GRANT_POLICY[key] }] : [];
      }),
    };
  }
}

/**
 * Roles que se pueden ofrecer al invitar o asignar en un lugar. Se pide con `employee:read` (lo tienen
 * quienes administran personas); quien no puede otorgar ningún rol recibe la lista vacía.
 */
@ApiTags('roles')
@Controller()
class RolesController {
  constructor(private readonly roles: AssignableRolesService) {}

  @Get('companies/:companyId/assignable-roles')
  @RequirePermission(PERMISSIONS.employeeRead, { company: 'companyId' })
  @ZodResponse({ type: AssignableRolesDto })
  forCompany(@Param('companyId') _companyId: string) {
    return this.roles.list('company');
  }

  @Get('businesses/:businessId/assignable-roles')
  @RequirePermission(PERMISSIONS.employeeRead, { business: 'businessId' })
  @ZodResponse({ type: AssignableRolesDto })
  forBusiness(@Param('businessId') _businessId: string) {
    return this.roles.list('business');
  }

  @Get('sites/:siteId/assignable-roles')
  @RequirePermission(PERMISSIONS.employeeRead, { site: 'siteId' })
  @ZodResponse({ type: AssignableRolesDto })
  forSite(@Param('siteId') _siteId: string) {
    return this.roles.list('site');
  }
}

@Module({ controllers: [RolesController], providers: [AssignableRolesService] })
export class RolesModule {}
