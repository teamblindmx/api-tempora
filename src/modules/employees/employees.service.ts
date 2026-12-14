import { HttpException, HttpStatus, Inject, Injectable } from '@nestjs/common';
import { Prisma } from '../../../generated/prisma/client.js';
import { isAxedaError } from '@teamblind/axeda-core';
import { ClsService } from 'nestjs-cls';
import { AUTH, type AuthService } from '../../auth/auth.js';
import { canGrant, grantorLevel } from '../../auth/grant-policy.js';
import { ROLE_PLACES } from '../../auth/permissions.js';
import { HEADLESS_CODE, headlessMessage, placeLeftWithoutHead } from '../../auth/place-heads.js';
import { Clock } from '../../common/clock.js';
import { APP_CONFIG, type AppConfig, appUrl } from '../../config/config.js';
import { TenantDb } from '../../database/tenant-db.service.js';
import type { RequestContext } from '../../tenancy/request-context.js';
import { AuditService } from '../audit/audit.service.js';
import {
  type ChangeRoleInput,
  EMPLOYEE_ERRORS,
  type EmployeeProfileInput,
  type EmployeeListQueryDto,
} from './employees.schemas.js';
import { type StaffAssignment, StaffDirectory, type StaffScope, type StaffUser } from './staff.directory.js';

/** Dónde se consulta, según la ruta: la compañía, el negocio o la sede que PermissionGuard dejó en el contexto. */
export type StaffScopeType = StaffScope['type'];

type ProfileRow = NonNullable<
  Awaited<ReturnType<Parameters<Parameters<TenantDb['run']>[0]>[0]['employeeProfile']['findFirst']>>
>;

function fail(status: HttpStatus, code: string, message: string): never {
  throw new HttpException({ statusCode: status, code, message }, status);
}

const toProfile = (p: ProfileRow | undefined) =>
  p
    ? {
        department: p.department,
        position: p.position,
        photoUrl: p.photoUrl,
        siteId: p.siteId,
        payrollCode: p.payrollCode,
        updatedAt: p.updatedAt.toISOString(),
      }
    : null;

const toAssignment = (a: StaffAssignment) => ({
  id: a.assignmentId,
  roleKey: a.roleKey,
  roleName: a.roleName,
  scope: { type: a.scopeType, id: a.scopeId },
  scopeName: a.scopeName,
  expiresAt: a.expiresAt ? a.expiresAt.toISOString() : null,
});

const snapshot = (p: ProfileRow) => ({
  department: p.department,
  position: p.position,
  photoUrl: p.photoUrl,
  siteId: p.siteId,
  payrollCode: p.payrollCode,
});

const auditSummary = (a: StaffAssignment) => ({
  id: a.assignmentId,
  roleKey: a.roleKey,
  scopeType: a.scopeType,
  scopeId: a.scopeId,
});

/**
 * En qué lugares se da cada rol (ROLE_PLACES, ADR 0033). El propietario y el encargado no se cambian por
 * aquí, ni un rol que Tempora no declara (creado a mano en Axeda).
 */
const PLACES_BY_ROLE: Record<string, readonly StaffScopeType[]> = {
  worker: ROLE_PLACES.worker,
  leader: ROLE_PLACES.leader,
  hr: ROLE_PLACES.hr,
  'business-admin': ROLE_PLACES['business-admin'],
};

/** Un negocio sin administrador o una sede sin líder no se permiten (ADR 0033). */
async function mustKeepHeads(pool: AuthService['pool'], assignmentIds: readonly string[]) {
  const headless = await placeLeftWithoutHead(pool, assignmentIds);
  if (headless) {
    throw new HttpException(
      {
        statusCode: HttpStatus.CONFLICT,
        code: HEADLESS_CODE,
        message: headlessMessage(headless),
        details: headless,
      },
      HttpStatus.CONFLICT,
    );
  }
}

/** Los campos que sí se mandaron (undefined = no tocar; null = borrar). */
const provided = (input: EmployeeProfileInput) =>
  Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) as EmployeeProfileInput;

/** Cuánto se espera para volver a mandar la confirmación a la misma persona. */
export const VERIFICATION_RESEND_COOLDOWN_MS = 60_000;

/**
 * Personas de una compañía, negocio o sede: quién es (Axeda), qué rol tiene ahí (Axeda) y sus datos de
 * recursos humanos (Tempora). Alta y baja de personas y roles se hacen con las invitaciones y
 * asignaciones de Axeda, que ya pasan por la política de roles (ADR 0010); aquí solo se leen y se
 * capturan sus datos de recursos humanos.
 */
@Injectable()
export class EmployeesService {
  constructor(
    private readonly directory: StaffDirectory,
    private readonly db: TenantDb,
    private readonly audit: AuditService,
    private readonly cls: ClsService<RequestContext>,
    private readonly clock: Clock,
    @Inject(AUTH) private readonly auth: AuthService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** El lugar de la petición, leído del contexto que llenó PermissionGuard (nunca del cliente). */
  private scope(type: StaffScopeType): StaffScope {
    const id = this.cls.get(type === 'company' ? 'companyId' : type === 'business' ? 'businessId' : 'siteId');
    if (!id) throw new Error(`La consulta de personas necesita una ruta de ${type}`);
    return { type, id };
  }

  private profiles(userIds: readonly string[]) {
    return this.db.run(async (tx, companyId) => {
      if (userIds.length === 0) return new Map<string, ProfileRow>();
      const rows = await tx.employeeProfile.findMany({ where: { companyId, userId: { in: [...userIds] } } });
      return new Map(rows.map((p) => [p.userId, p]));
    });
  }

  private assemble(
    users: readonly StaffUser[],
    assignments: readonly StaffAssignment[],
    profiles: Map<string, ProfileRow>,
  ) {
    return users.map((u) => ({
      userId: u.id,
      name: u.name,
      // Quien entra solo con teléfono tiene un correo de relleno que no se muestra.
      email: u.email.endsWith('@phone.invalid') ? null : u.email,
      phoneNumber: u.phoneNumber,
      banned: u.banned,
      emailVerified: u.emailVerified,
      phoneNumberVerified: u.phoneNumberVerified,
      assignments: assignments.filter((a) => a.userId === u.id).map(toAssignment),
      profile: toProfile(profiles.get(u.id)),
    }));
  }

  /** Quiénes tienen completos sus datos laborales (departamento, puesto y sede base). */
  private completeProfileIds() {
    return this.db.run(async (tx, companyId) => {
      const rows = await tx.employeeProfile.findMany({
        where: { companyId, department: { not: null }, position: { not: null }, siteId: { not: null } },
        select: { userId: true },
      });
      return rows.map((r) => r.userId);
    });
  }

  /** Totales del lugar: cuántas personas hay y cuántas están bloqueadas, sin confirmar o con datos laborales incompletos. */
  async summary(type: StaffScopeType) {
    const scope = this.scope(type);
    return this.directory.summary(scope, this.clock.now(), await this.completeProfileIds());
  }

  async list(type: StaffScopeType, query: EmployeeListQueryDto) {
    const scope = this.scope(type);
    const at = this.clock.now();
    const { users, total } = await this.directory.page(scope, at, {
      q: query.q || undefined,
      siteId: query.siteId,
      role: query.role,
      status: query.status,
      ...(query.profile
        ? { profile: query.profile, completeProfileUserIds: await this.completeProfileIds() }
        : {}),
      sort: query.sort,
      limit: query.limit,
      offset: query.offset,
    });
    const ids = users.map((u) => u.id);
    const [assignments, profiles] = await Promise.all([
      this.directory.assignments(scope, at, ids),
      this.profiles(ids),
    ]);
    return {
      items: this.assemble(users, assignments, profiles),
      total,
      limit: query.limit,
      offset: query.offset,
    };
  }

  /** Una persona del lugar. 404 si no tiene ninguna asignación aquí (igual que si no existe). */
  async get(type: StaffScopeType, userId: string) {
    const scope = this.scope(type);
    const at = this.clock.now();
    const assignments = await this.directory.assignments(scope, at, [userId]);
    const user = (await this.directory.users([userId])).get(userId);
    if (!user || assignments.length === 0) {
      fail(HttpStatus.NOT_FOUND, EMPLOYEE_ERRORS.notFound, 'No encontramos a esa persona en este lugar');
    }
    const profiles = await this.profiles([userId]);
    return this.assemble([user], assignments, profiles)[0]!;
  }

  /**
   * Da de baja a una persona del lugar: le quita todos sus roles ahí (y en las sedes de ese lugar). Aplica
   * la política de roles (ADR 0010) rol por rol, igual que `assignment/revoke`: lo que no puede quitar quien
   * da de baja se reporta en `skipped`. Sus datos de recursos humanos y su asistencia se conservan.
   */
  async offboard(type: Exclude<StaffScopeType, 'site'>, userId: string, reason: string | undefined) {
    const scope = this.scope(type);
    const actor = this.cls.get('actor');
    if (!actor) throw new Error('La baja necesita una sesión');
    if (actor.userId === userId) {
      fail(
        HttpStatus.UNPROCESSABLE_ENTITY,
        EMPLOYEE_ERRORS.selfOffboard,
        'No puedes darte de baja a ti mismo',
      );
    }
    const assignments = await this.directory.assignments(scope, this.clock.now(), [userId]);
    if (assignments.length === 0) {
      fail(HttpStatus.NOT_FOUND, EMPLOYEE_ERRORS.notFound, 'No encontramos a esa persona en este lugar');
    }

    const { axeda } = this.auth;
    const scopes = await axeda.scopesFor({ userId: actor.userId }, 'axeda:assignment:manage');
    const revoked: StaffAssignment[] = [];
    const skipped: { assignment: StaffAssignment; reason: 'not-allowed' | 'already-revoked' }[] = [];
    const allowed: StaffAssignment[] = [];
    for (const a of assignments) {
      const target = await axeda.resolveTarget({ type: a.scopeType, id: a.scopeId });
      if (!target || !canGrant(grantorLevel(scopes, target), [a.roleKey])) {
        skipped.push({ assignment: a, reason: 'not-allowed' });
      } else {
        allowed.push(a);
      }
    }
    // Si es el administrador de un negocio o el líder de una sede, primero se nombra a otro.
    await mustKeepHeads(
      this.auth.pool,
      allowed.map((a) => a.assignmentId),
    );
    for (const a of allowed) {
      try {
        await axeda.assignments.revoke(actor, a.assignmentId);
        revoked.push(a);
      } catch (e) {
        if (isAxedaError(e, 'AXEDA_ASSIGNMENT_NOT_FOUND'))
          skipped.push({ assignment: a, reason: 'already-revoked' });
        else if (isAxedaError(e, 'AXEDA_FORBIDDEN')) skipped.push({ assignment: a, reason: 'not-allowed' });
        else throw e;
      }
    }
    if (revoked.length === 0 && skipped.some((s) => s.reason === 'not-allowed')) {
      fail(
        HttpStatus.FORBIDDEN,
        EMPLOYEE_ERRORS.offboardForbidden,
        'No puedes quitar los roles de esta persona',
      );
    }

    await this.db.run((tx, companyId) =>
      this.audit.record(tx, companyId, {
        action: 'employee.offboard',
        targetType: 'employee',
        targetId: userId,
        after: {
          revoked: revoked.map(auditSummary),
          skipped: skipped.map((s) => auditSummary(s.assignment)),
        },
        ...(reason ? { reason } : {}),
      }),
    );
    return {
      userId,
      revoked: revoked.map(toAssignment),
      skipped: skipped.map((s) => ({ ...toAssignment(s.assignment), reason: s.reason })),
    };
  }

  /**
   * Cambia el rol de la persona en uno de sus lugares: otorga el nuevo y quita el anterior, con la misma
   * política de roles que invitar o dar de baja (ADR 0010: hay que poder otorgar los dos). Se otorga primero
   * y, si algo falla al quitar, se deshace lo otorgado (la transacción de Tempora no alcanza la base de Axeda).
   * Conserva el vencimiento de la asignación. Queda en la auditoría.
   */
  async changeRole(type: StaffScopeType, userId: string, input: ChangeRoleInput) {
    const scope = this.scope(type);
    const actor = this.cls.get('actor');
    if (!actor) throw new Error('El cambio de rol necesita una sesión');
    if (actor.userId === userId) {
      fail(
        HttpStatus.UNPROCESSABLE_ENTITY,
        EMPLOYEE_ERRORS.selfChangeRole,
        'No puedes cambiarte el rol a ti mismo',
      );
    }
    const at = this.clock.now();
    const assignments = await this.directory.assignments(scope, at, [userId]);
    const current = assignments.find((a) => a.assignmentId === input.assignmentId);
    if (!current) {
      fail(
        HttpStatus.NOT_FOUND,
        EMPLOYEE_ERRORS.notFound,
        'No encontramos ese rol de la persona en este lugar',
      );
    }

    // El lugar del rol nuevo: el mismo, o uno distinto de la compañía o del negocio de la ruta.
    const place: StaffScope = input.scope ?? { type: current.scopeType, id: current.scopeId };
    if (input.scope && !(await this.directory.placeInScope(scope, input.scope))) {
      fail(HttpStatus.UNPROCESSABLE_ENTITY, EMPLOYEE_ERRORS.placeNotInScope, 'Ese lugar no es de aquí');
    }

    const { axeda, pool } = this.auth;
    const { rows } = await pool.query<{ id: string; key: string; name: string }>(
      `SELECT id, key, name FROM "axedaRole" WHERE id = $1 AND status = 'active'`,
      [input.roleId],
    );
    const next = rows[0];
    if (!next || !(PLACES_BY_ROLE[next.key] ?? []).includes(place.type)) {
      fail(
        HttpStatus.UNPROCESSABLE_ENTITY,
        EMPLOYEE_ERRORS.roleNotFitting,
        'Ese rol no se puede dar en este lugar',
      );
    }
    if (
      assignments.some((a) => a.scopeType === place.type && a.scopeId === place.id && a.roleKey === next.key)
    ) {
      fail(HttpStatus.CONFLICT, EMPLOYEE_ERRORS.alreadyHasRole, 'La persona ya tiene ese rol aquí');
    }

    // Quitar el rol actual se revisa en su lugar; dar el nuevo, en el lugar nuevo (pueden ser distintos).
    const scopes = await axeda.scopesFor({ userId: actor.userId }, 'axeda:assignment:manage');
    const currentTarget = await axeda.resolveTarget({ type: current.scopeType, id: current.scopeId });
    const placeTarget = await axeda.resolveTarget(place);
    if (
      !currentTarget ||
      !placeTarget ||
      !canGrant(grantorLevel(scopes, currentTarget), [current.roleKey]) ||
      !canGrant(grantorLevel(scopes, placeTarget), [next.key])
    ) {
      fail(
        HttpStatus.FORBIDDEN,
        EMPLOYEE_ERRORS.changeRoleForbidden,
        'No puedes cambiar el rol de esta persona',
      );
    }

    await mustKeepHeads(pool, [current.assignmentId]);

    let createdId: string | null = null;
    try {
      const created = await axeda.assignments.assign(actor, {
        userId,
        roleId: next.id,
        scope: { type: place.type, id: place.id },
        expiresAt: current.expiresAt,
      });
      createdId = created.id;
      await axeda.assignments.revoke(actor, current.assignmentId);
    } catch (e) {
      if (createdId) await axeda.assignments.revoke(actor, createdId).catch(() => undefined);
      if (isAxedaError(e, 'AXEDA_ASSIGNMENT_EXISTS')) {
        fail(HttpStatus.CONFLICT, EMPLOYEE_ERRORS.alreadyHasRole, 'La persona ya tiene ese rol aquí');
      }
      if (isAxedaError(e, 'AXEDA_FORBIDDEN')) {
        fail(
          HttpStatus.FORBIDDEN,
          EMPLOYEE_ERRORS.changeRoleForbidden,
          'No puedes dar ese rol en este lugar',
        );
      }
      throw e;
    }

    await this.db.run((tx, companyId) =>
      this.audit.record(tx, companyId, {
        action: 'employee.role.change',
        targetType: 'employee',
        targetId: userId,
        before: auditSummary(current),
        after: { roleKey: next.key, scopeType: place.type, scopeId: place.id },
        ...(input.reason ? { reason: input.reason } : {}),
      }),
    );
    return this.get(type, userId);
  }

  /**
   * Vuelve a mandar el correo de confirmación a una persona del lugar. Better Auth arma el enlace (vence y se
   * usa una sola vez) y lo manda al correo del registro; al confirmarlo la persona llega a una pantalla del
   * frontend. Solo aplica a quien tiene un correo real sin confirmar: el celular se confirma con un código al
   * entrar y no tiene enlace que reenviar. Se espera un minuto entre reenvíos a la misma persona (quedan en la
   * auditoría, de donde se lee el último) para que no sirva para llenar un buzón.
   */
  async resendVerification(type: StaffScopeType, userId: string) {
    const scope = this.scope(type);
    const at = this.clock.now();
    const assignments = await this.directory.assignments(scope, at, [userId]);
    const user = (await this.directory.users([userId])).get(userId);
    if (!user || assignments.length === 0) {
      fail(HttpStatus.NOT_FOUND, EMPLOYEE_ERRORS.notFound, 'No encontramos a esa persona en este lugar');
    }
    if (user.email.endsWith('@phone.invalid')) {
      fail(
        HttpStatus.UNPROCESSABLE_ENTITY,
        EMPLOYEE_ERRORS.noEmail,
        'Esta persona entra con su celular y no tiene un correo que confirmar',
      );
    }
    if (user.emailVerified) {
      fail(HttpStatus.CONFLICT, EMPLOYEE_ERRORS.emailAlreadyVerified, 'Su correo ya está confirmado');
    }

    const since = new Date(at.getTime() - VERIFICATION_RESEND_COOLDOWN_MS);
    await this.db.run(async (tx, companyId) => {
      const recent = await tx.auditLog.findFirst({
        where: {
          companyId,
          action: 'employee.verification.resend',
          targetId: userId,
          occurredAt: { gt: since },
        },
      });
      if (recent) {
        fail(
          HttpStatus.TOO_MANY_REQUESTS,
          EMPLOYEE_ERRORS.verificationTooSoon,
          'Ya se le reenvió hace un momento. Espera un minuto para volver a intentarlo',
        );
      }
      await this.audit.record(tx, companyId, {
        action: 'employee.verification.resend',
        targetType: 'employee',
        targetId: userId,
        after: { channel: 'email' },
      });
      // Se manda dentro de la transacción: si el correo falla, no queda registrado y se puede reintentar enseguida.
      await this.auth.auth.api.sendVerificationEmail({
        body: { email: user.email, callbackURL: `${appUrl(this.config)}/correo-verificado` },
      });
    });
    return { userId, email: user.email };
  }

  /** Captura o corrige los datos de recursos humanos de una persona del lugar, con auditoría. */
  async updateProfile(type: StaffScopeType, userId: string, input: EmployeeProfileInput) {
    const scope = this.scope(type);
    const at = this.clock.now();
    const assignments = await this.directory.assignments(scope, at, [userId]);
    if (assignments.length === 0) {
      fail(HttpStatus.NOT_FOUND, EMPLOYEE_ERRORS.notFound, 'No encontramos a esa persona en este lugar');
    }
    if (input.siteId && !(await this.directory.siteInScope(scope, input.siteId))) {
      fail(HttpStatus.UNPROCESSABLE_ENTITY, EMPLOYEE_ERRORS.siteNotInScope, 'Esa sede no es de este lugar');
    }

    const data = provided(input);
    await this.db
      .run(async (tx, companyId) => {
        if (input.siteId) {
          const site = await tx.site.findFirst({ where: { id: input.siteId, companyId } });
          if (!site) {
            fail(
              HttpStatus.UNPROCESSABLE_ENTITY,
              EMPLOYEE_ERRORS.siteNotConfigured,
              'La sede aún no tiene ubicación configurada',
            );
          }
        }
        const before = await tx.employeeProfile.findFirst({ where: { companyId, userId } });
        await tx.employeeProfile.upsert({
          where: { companyId_userId: { companyId, userId } },
          create: { companyId, userId, ...data },
          update: data,
        });
        await this.audit.record(tx, companyId, {
          action: before ? 'employee.profile.update' : 'employee.profile.create',
          targetType: 'employee',
          targetId: userId,
          ...(before ? { before: snapshot(before) } : {}),
          after: { ...data },
        });
      })
      .catch((e: unknown) => {
        // El número de nómina es único en la compañía (ADR 0032).
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
          fail(
            HttpStatus.CONFLICT,
            EMPLOYEE_ERRORS.payrollCodeTaken,
            'Ese número de empleado ya lo tiene otra persona de la compañía',
          );
        }
        throw e;
      });
    return this.get(type, userId);
  }
}
