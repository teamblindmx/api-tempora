import { HttpException, HttpStatus, Inject, Injectable } from '@nestjs/common';
import { APIError } from 'better-auth/api';
import { type Actor, type AssignmentScope, isAxedaError } from '@teamblind/axeda-core';
import { ClsService } from 'nestjs-cls';
import {
  AUTH,
  type AuthService,
  businessDetailsRule,
  planRulesForGrant,
  platformRules,
  siteBusinessRule,
} from '../../auth/auth.js';
import { mayGrant } from '../../auth/may-grant.js';
import type { RoleKey } from '../../auth/permissions.js';
import { Clock } from '../../common/clock.js';
import { APP_CONFIG, type AppConfig } from '../../config/config.js';
import { TenantDb } from '../../database/tenant-db.service.js';
import type { RequestContext } from '../../tenancy/request-context.js';
import { AuditService } from '../audit/audit.service.js';
import { StaffDirectory, type StaffScope } from '../employees/staff.directory.js';
import { type NewBusinessInput, type NewSiteInput, STRUCTURE_ERRORS } from './structure.schemas.js';

function fail(status: HttpStatus, code: string, message: string, details?: unknown): never {
  throw new HttpException({ statusCode: status, code, message, ...(details ? { details } : {}) }, status);
}

/**
 * Las reglas de las rutas de Axeda (src/auth/auth.ts) lanzan el APIError de Better Auth; aquí se responden
 * con el mismo estado y el mismo `code`, como cualquier ruta de Tempora.
 */
async function asHttp<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof APIError) {
      const body: { code?: unknown; message?: unknown; details?: unknown } = e.body ?? {};
      if (typeof body.code === 'string') {
        throw new HttpException(
          {
            statusCode: e.statusCode,
            code: body.code,
            message: typeof body.message === 'string' ? body.message : '',
            ...(body.details === undefined ? {} : { details: body.details }),
          },
          e.statusCode,
        );
      }
    }
    throw e;
  }
}

/** El identificador (`slug`) a partir del nombre: minúsculas, sin acentos y con guiones; Axeda acepta hasta 63. */
export function slugify(name: string): string {
  const slug = name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63)
    .replace(/-+$/g, '');
  return slug || 'lugar';
}

interface Person {
  userId: string;
  name: string;
}

/**
 * La estructura de la compañía (ADR 0033): un negocio nace con su administrador y una sede con su líder,
 * en un solo paso, y solo un nivel más alto los cambia (el propietario al administrador y a RH; el
 * administrador del negocio, o el propietario, al líder). Se otorga con Axeda a nombre de quien lo pide, así
 * que Axeda también comprueba que cubra los permisos del rol.
 */
@Injectable()
export class StructureService {
  constructor(
    @Inject(AUTH) private readonly auth: AuthService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly cls: ClsService<RequestContext>,
    private readonly db: TenantDb,
    private readonly audit: AuditService,
    private readonly directory: StaffDirectory,
    private readonly clock: Clock,
  ) {}

  private actor(): Actor {
    const actor = this.cls.get('actor');
    if (!actor) throw new Error('La estructura necesita una sesión');
    return actor;
  }

  private place(key: 'companyId' | 'businessId' | 'siteId'): string {
    const id = this.cls.get(key);
    if (!id) throw new Error(`La ruta necesita ${key}`);
    return id;
  }

  private async roleId(key: RoleKey): Promise<string> {
    const { rows } = await this.auth.pool.query<{ id: string }>(
      `SELECT id FROM "axedaRole" WHERE key = $1 AND status = 'active'`,
      [key],
    );
    if (!rows[0]) throw new Error(`El rol ${key} no está en Axeda`);
    return rows[0].id;
  }

  private async mustGrant(scope: AssignmentScope, roles: RoleKey[]) {
    if (!(await mayGrant(this.auth.axeda, this.actor().userId, scope, roles))) {
      fail(HttpStatus.FORBIDDEN, STRUCTURE_ERRORS.forbidden, 'No puedes nombrar ese rol aquí.');
    }
  }

  /**
   * La persona elegida: quien lo pide, o alguien que ya tiene un rol vigente dentro de `within` (la compañía
   * al nombrar administrador o RH; el negocio al nombrar líder). Bloqueada o ajena, 422 sin decir más.
   */
  private async mustBePerson(userId: string, within: StaffScope): Promise<Person> {
    const user = (await this.directory.users([userId])).get(userId);
    const here =
      userId === this.actor().userId ||
      (await this.directory.assignments(within, this.clock.now(), [userId])).length > 0;
    if (!user || user.banned || !here) {
      fail(
        HttpStatus.UNPROCESSABLE_ENTITY,
        STRUCTURE_ERRORS.personNotHere,
        'Elige a una persona de aquí con acceso activo.',
      );
    }
    return { userId, name: user.name };
  }

  /** El límite de personas que marcan del plan (los responsables también marcan su jornada). */
  private planAllows(companyId: string, userId: string, role: RoleKey) {
    return asHttp(() =>
      planRulesForGrant(
        this.auth.pool,
        '/axeda/assignment/create',
        { userId },
        { roleKeys: [role] },
        companyId,
      ),
    );
  }

  /** Personas con un rol vigente en un lugar, por nombre. */
  private async holders(scope: { type: 'business' | 'site'; id: string }, role: RoleKey) {
    const { rows } = await this.auth.pool.query<Person & { assignmentId: string }>(
      `SELECT a.id AS "assignmentId", u.id AS "userId", u.name
         FROM "axedaAssignment" a
         JOIN "axedaRole" r ON r.id = a."roleId"
         JOIN "user" u ON u.id = a."userId"
        WHERE a."scopeType" = $1 AND a."scopeId" = $2 AND r.key = $3
          AND (a."expiresAt" IS NULL OR a."expiresAt" > now())
        ORDER BY lower(u.name), u.id`,
      [scope.type, scope.id, role],
    );
    return rows;
  }

  private toPeople = (rows: (Person & { assignmentId: string })[]): Person[] =>
    rows.map(({ userId, name }) => ({ userId, name }));

  async businessHeads() {
    const id = this.place('businessId');
    const [admins, hr] = await Promise.all([
      this.holders({ type: 'business', id }, 'business-admin'),
      this.holders({ type: 'business', id }, 'hr'),
    ]);
    return { admins: this.toPeople(admins), hr: this.toPeople(hr) };
  }

  async siteHeads() {
    const leaders = await this.holders({ type: 'site', id: this.place('siteId') }, 'leader');
    return { leaders: this.toPeople(leaders) };
  }

  private async assign(userId: string, role: RoleKey, scope: AssignmentScope) {
    try {
      return await this.auth.axeda.assignments.assign(this.actor(), {
        userId,
        roleId: await this.roleId(role),
        scope,
      });
    } catch (e) {
      if (isAxedaError(e, 'AXEDA_FORBIDDEN')) {
        fail(HttpStatus.FORBIDDEN, STRUCTURE_ERRORS.forbidden, 'No puedes nombrar ese rol aquí.');
      }
      throw e;
    }
  }

  // Alta ---------------------------------------------------------------------------------------------

  /** Da de alta un negocio con su administrador (y RH, si se elige). Si algo falla, no queda nada a medias. */
  async createBusiness(input: NewBusinessInput) {
    const companyId = this.place('companyId');
    const actor = this.actor();
    const { axeda, pool } = this.auth;
    if (!(await axeda.can(actor, 'axeda:business:manage', { type: 'company', companyId }))) {
      fail(HttpStatus.FORBIDDEN, STRUCTURE_ERRORS.forbidden, 'No puedes crear negocios en esta compañía.');
    }
    const company: AssignmentScope = { type: 'company', id: companyId };
    await this.mustGrant(company, input.hrUserId ? ['business-admin', 'hr'] : ['business-admin']);
    await asHttp(() => platformRules(pool, this.config, '/axeda/business/create', { companyId }));
    if (input.metadata) await asHttp(() => businessDetailsRule({ metadata: input.metadata }));
    const admin = await this.mustBePerson(input.adminUserId, company);
    const hr = input.hrUserId ? await this.mustBePerson(input.hrUserId, company) : null;
    await this.planAllows(companyId, admin.userId, 'business-admin');

    let business;
    try {
      business = await axeda.businesses.create(actor, companyId, {
        slug: input.slug ?? slugify(input.name),
        name: input.name,
        ...(input.metadata ? { metadata: input.metadata } : {}),
      });
    } catch (e) {
      if (isAxedaError(e, 'AXEDA_SLUG_TAKEN')) {
        fail(HttpStatus.CONFLICT, STRUCTURE_ERRORS.slugTaken, 'Ya hay un negocio con ese nombre.');
      }
      throw e;
    }
    const scope: AssignmentScope = { type: 'business', id: business.id };
    const granted: string[] = [];
    try {
      granted.push((await this.assign(admin.userId, 'business-admin', scope)).id);
      if (hr) granted.push((await this.assign(hr.userId, 'hr', scope)).id);
    } catch (e) {
      for (const id of granted) await axeda.assignments.revoke(actor, id).catch(() => undefined);
      await axeda.businesses
        .delete(actor, business.id, business.version, { immediate: true })
        .catch(() => axeda.businesses.delete(actor, business.id, business.version))
        .catch(() => undefined);
      throw e;
    }

    await this.db.run((tx, id) =>
      this.audit.record(tx, id, {
        action: 'business.create',
        targetType: 'business',
        targetId: business.id,
        after: { name: business.name, adminUserId: admin.userId, hrUserId: hr?.userId ?? null },
      }),
    );
    return {
      id: business.id,
      name: business.name,
      status: business.status,
      admins: [admin],
      hr: hr ? [hr] : [],
    };
  }

  /** Da de alta una sede del negocio con su líder. Su ubicación y horario se guardan después (PUT sites/:id). */
  async createSite(input: NewSiteInput) {
    const companyId = this.place('companyId');
    const businessId = this.place('businessId');
    const actor = this.actor();
    const { axeda, pool } = this.auth;
    if (!(await axeda.can(actor, 'axeda:site:manage', { type: 'business', companyId, businessId }))) {
      fail(HttpStatus.FORBIDDEN, STRUCTURE_ERRORS.forbidden, 'No puedes crear sedes en este negocio.');
    }
    const business: AssignmentScope = { type: 'business', id: businessId };
    await this.mustGrant(business, ['leader']);
    const request = { companyId, businessId };
    await asHttp(() => platformRules(pool, this.config, '/axeda/site/create', request));
    await asHttp(() => siteBusinessRule(pool, axeda, actor.userId, '/axeda/site/create', request));
    const leader = await this.mustBePerson(input.leaderUserId, business);
    await this.planAllows(companyId, leader.userId, 'leader');

    let site;
    try {
      site = await axeda.sites.create(actor, companyId, {
        businessId,
        slug: input.slug ?? slugify(input.name),
        name: input.name,
      });
    } catch (e) {
      if (isAxedaError(e, 'AXEDA_SLUG_TAKEN')) {
        fail(HttpStatus.CONFLICT, STRUCTURE_ERRORS.slugTaken, 'Ya hay una sede con ese nombre.');
      }
      throw e;
    }
    try {
      await this.assign(leader.userId, 'leader', { type: 'site', id: site.id });
    } catch (e) {
      await axeda.sites
        .delete(actor, site.id, site.version, { immediate: true })
        .catch(() => axeda.sites.delete(actor, site.id, site.version))
        .catch(() => undefined);
      throw e;
    }

    await this.db.run((tx, id) =>
      this.audit.record(tx, id, {
        action: 'site.create',
        targetType: 'site',
        targetId: site.id,
        after: { name: site.name, businessId, leaderUserId: leader.userId },
      }),
    );
    return { id: site.id, name: site.name, businessId, leaders: [leader] };
  }

  // Cambio de responsable ----------------------------------------------------------------------------

  /**
   * Deja a `userId` como único titular de `role` en el lugar: se le otorga (si no lo tenía) y se les quita a
   * los demás. Devuelve a quiénes se les quitó.
   */
  private async replaceHolder(
    scope: { type: 'business' | 'site'; id: string },
    role: RoleKey,
    userId: string,
  ) {
    const current = await this.holders(scope, role);
    if (!current.some((h) => h.userId === userId)) await this.assign(userId, role, scope);
    const previous = current.filter((h) => h.userId !== userId);
    for (const p of previous) await this.auth.axeda.assignments.revoke(this.actor(), p.assignmentId);
    return previous;
  }

  /** ¿Tiene la persona un rol vigente en la compañía o en el negocio (que ya incluye sus sedes)? */
  private async coversFromAbove(userId: string, companyId: string, businessId: string | null) {
    const { rows } = await this.auth.pool.query(
      `SELECT 1 FROM "axedaAssignment"
        WHERE "userId" = $1
          AND (("scopeType" = 'company' AND "scopeId" = $2) OR ("scopeType" = 'business' AND "scopeId" = $3))
          AND ("expiresAt" IS NULL OR "expiresAt" > now())
        LIMIT 1`,
      [userId, companyId, businessId],
    );
    return rows.length > 0;
  }

  /** El propietario nombra o cambia al administrador del negocio (queda uno). */
  async setBusinessAdmin(userId: string, reason: string | undefined) {
    const companyId = this.place('companyId');
    const businessId = this.place('businessId');
    await this.mustGrant({ type: 'business', id: businessId }, ['business-admin']);
    await this.mustBePerson(userId, { type: 'company', id: companyId });
    await this.planAllows(companyId, userId, 'business-admin');
    const previous = await this.replaceHolder({ type: 'business', id: businessId }, 'business-admin', userId);
    await this.db.run((tx, id) =>
      this.audit.record(tx, id, {
        action: 'business.admin.change',
        targetType: 'business',
        targetId: businessId,
        before: { adminUserIds: previous.map((p) => p.userId) },
        after: { adminUserId: userId },
        ...(reason ? { reason } : {}),
      }),
    );
    return this.businessHeads();
  }

  /** El propietario nombra, cambia o quita (null) a RH del negocio; es opcional. */
  async setBusinessHr(userId: string | null, reason: string | undefined) {
    const companyId = this.place('companyId');
    const businessId = this.place('businessId');
    const scope = { type: 'business' as const, id: businessId };
    await this.mustGrant(scope, ['hr']);
    let previous;
    if (userId === null) {
      previous = await this.holders(scope, 'hr');
      for (const p of previous) await this.auth.axeda.assignments.revoke(this.actor(), p.assignmentId);
    } else {
      await this.mustBePerson(userId, { type: 'company', id: companyId });
      previous = await this.replaceHolder(scope, 'hr', userId);
    }
    await this.db.run((tx, id) =>
      this.audit.record(tx, id, {
        action: 'business.hr.change',
        targetType: 'business',
        targetId: businessId,
        before: { hrUserIds: previous.map((p) => p.userId) },
        after: { hrUserId: userId },
        ...(reason ? { reason } : {}),
      }),
    );
    return this.businessHeads();
  }

  /**
   * El administrador del negocio (o el propietario) nombra o cambia al líder de la sede (queda uno). Quien
   * deja de ser líder sigue en la sede como trabajador, para que no pierda su registro de jornada (salvo que
   * ya la vea desde el negocio o la compañía).
   */
  async setSiteLeader(userId: string, reason: string | undefined) {
    const companyId = this.place('companyId');
    const siteId = this.place('siteId');
    const businessId = this.cls.get('businessId');
    const site = { type: 'site' as const, id: siteId };
    await this.mustGrant(site, ['leader']);
    await this.mustBePerson(
      userId,
      businessId ? { type: 'business', id: businessId } : { type: 'company', id: companyId },
    );
    await this.planAllows(companyId, userId, 'leader');
    const previous = await this.replaceHolder(site, 'leader', userId);
    for (const p of previous) {
      // Quien ya ve la sede desde arriba (administrador del negocio, propietario) no necesita quedarse ahí.
      if (await this.coversFromAbove(p.userId, companyId, businessId ?? null)) continue;
      try {
        await this.assign(p.userId, 'worker', site);
      } catch (e) {
        if (!isAxedaError(e, 'AXEDA_ASSIGNMENT_EXISTS')) throw e;
      }
    }
    await this.db.run((tx, id) =>
      this.audit.record(tx, id, {
        action: 'site.leader.change',
        targetType: 'site',
        targetId: siteId,
        before: { leaderUserIds: previous.map((p) => p.userId) },
        after: { leaderUserId: userId },
        ...(reason ? { reason } : {}),
      }),
    );
    return this.siteHeads();
  }
}
