import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import { AUTH, type AuthService } from '../../auth/auth.js';
import { mayGrant } from '../../auth/may-grant.js';
import { PERMISSIONS } from '../../auth/permissions.js';
import { Clock } from '../../common/clock.js';
import { TenantDb } from '../../database/tenant-db.service.js';
import type { RequestContext } from '../../tenancy/request-context.js';
import { AuditService } from '../audit/audit.service.js';
import { fail, fromDate, shiftOf, siteOrFail } from './attendance.records.js';
import { ATTENDANCE_ERRORS } from './attendance.schemas.js';
import { NoticeService } from './notices.service.js';
import { type Person, PeopleDirectory } from './people.js';
import { recordStatus } from './rules/marking.js';
import { localDate } from './rules/workday.js';

const unknownPerson = (userId: string): Person => ({ userId, name: '', phoneNumber: null, email: null });

/** El rol de encargado es prestado y de un día: en un cambio de sede se quita, no se mueve. */
const NOT_MOVED = new Set(['acting-leader']);

interface TransferRow {
  id: string;
  userId: string;
  fromSiteId: string;
  toSiteId: string;
  roleKeys: string[];
  reason: string;
  movedBy: string;
  movedAt: Date;
}

const toDto = (t: TransferRow) => ({
  id: t.id,
  userId: t.userId,
  fromSiteId: t.fromSiteId,
  toSiteId: t.toSiteId,
  roleKeys: t.roleKeys,
  reason: t.reason,
  movedBy: t.movedBy,
  movedAt: t.movedAt.toISOString(),
});

/**
 * Cambio de sede (regla 14, ADR 0019): una persona pasa de una sede a otra de la misma compañía.
 * Sus roles de la sede de origen se otorgan en la de destino y se quitan en la de origen (en Axeda);
 * las jornadas pasadas se quedan en la sede donde ocurrieron. Queda el historial, la auditoría y un
 * aviso en las dos sedes.
 */
@Injectable()
export class SiteTransferService {
  constructor(
    private readonly db: TenantDb,
    private readonly audit: AuditService,
    private readonly notices: NoticeService,
    private readonly people: PeopleDirectory,
    private readonly cls: ClsService<RequestContext>,
    private readonly clock: Clock,
    @Inject(AUTH) private readonly auth: AuthService,
  ) {}

  private context() {
    const siteId = this.cls.get('siteId');
    const actor = this.cls.get('actor');
    if (!siteId || !actor) throw new Error('Esta operación necesita una ruta de sede y una sesión');
    return { siteId, actor };
  }

  private invalid(message: string): never {
    fail(HttpStatus.UNPROCESSABLE_ENTITY, ATTENDANCE_ERRORS.transferInvalid, message);
  }

  private forbidden(): never {
    fail(
      HttpStatus.FORBIDDEN,
      ATTENDANCE_ERRORS.grantForbidden,
      'No puedes mover a esa persona a esa sede con los roles que tiene',
    );
  }

  /** ¿Esa sede es la base de la persona (su perfil de recursos humanos)? */
  private async hasBaseSite(userId: string, siteId: string): Promise<boolean> {
    const profile = await this.db.run((tx, companyId) =>
      tx.employeeProfile.findFirst({ where: { companyId, userId, siteId }, select: { id: true } }),
    );
    return profile !== null;
  }

  async transfer(userId: string, input: { toSiteId: string; reason: string }) {
    const { siteId: fromSiteId, actor } = this.context();
    const now = this.clock.now();
    const { axeda } = this.auth;
    if (userId === actor.userId) {
      fail(HttpStatus.FORBIDDEN, ATTENDANCE_ERRORS.manualSelf, 'No puedes cambiarte de sede a ti mismo');
    }
    if (input.toSiteId === fromSiteId) this.invalid('La sede de destino es la misma que la de origen');

    // La sede de destino: de la misma compañía (lo revisa resolveTarget) y con el mismo permiso.
    const fromTarget = await axeda.resolveTarget({ type: 'site', id: fromSiteId });
    const toTarget = await axeda.resolveTarget({ type: 'site', id: input.toSiteId });
    if (!fromTarget || fromTarget.type === 'global' || !toTarget || toTarget.type === 'global') {
      this.invalid('No existe esa sede de destino');
    }
    if (toTarget.companyId !== fromTarget.companyId) this.invalid('No existe esa sede de destino');
    if (!(await axeda.can(actor, PERMISSIONS.employeeManage, toTarget)))
      this.invalid('No existe esa sede de destino');

    const assignments = await this.people.siteAssignments(userId, fromSiteId, now);
    // Quien no tiene un rol en la sede (un administrador de la compañía) también está en una: su sede base.
    // Cambiarlo es cambiar esa sede; no hay roles que mover.
    if (
      !assignments.some((a) => !NOT_MOVED.has(a.roleKey)) &&
      !(await this.hasBaseSite(userId, fromSiteId))
    ) {
      fail(
        HttpStatus.UNPROCESSABLE_ENTITY,
        ATTENDANCE_ERRORS.notSiteEmployee,
        'Esa persona no está asignada a esta sede',
      );
    }
    const moved = assignments.filter((a) => !NOT_MOVED.has(a.roleKey));
    const roleKeys = [...new Set(moved.map((a) => a.roleKey))];
    const allKeys = [...new Set(assignments.map((a) => a.roleKey))];
    // Quien mueve debe poder quitar todo en el origen y otorgar lo mismo en el destino.
    if (
      !(await mayGrant(axeda, actor.userId, { type: 'site', id: fromSiteId }, allKeys)) ||
      !(await mayGrant(axeda, actor.userId, { type: 'site', id: input.toSiteId }, roleKeys))
    ) {
      this.forbidden();
    }

    return this.db.run(async (tx, companyId) => {
      const from = await siteOrFail(tx, companyId, fromSiteId);
      const to = await siteOrFail(tx, companyId, input.toSiteId);

      // Una jornada abierta (de hoy) se cierra antes en la sede donde empezó.
      const open = await tx.attendanceRecord.findMany({
        where: { companyId, userId, siteId: fromSiteId, checkOutAt: null },
      });
      const today = localDate(now, from.timezone);
      const shift = shiftOf(from);
      if (
        open.some(
          (r) => recordStatus({ workDate: fromDate(r.workDate), checkOutAt: null }, today, shift) === 'open',
        )
      ) {
        fail(
          HttpStatus.CONFLICT,
          ATTENDANCE_ERRORS.transferOpenJourney,
          'Esa persona tiene una jornada abierta en esta sede. Registra su salida antes de cambiarla.',
        );
      }

      // Axeda: primero se otorga en el destino y después se quita en el origen. Si algo falla a medias,
      // se deshace lo otorgado (la transacción de Tempora no alcanza la base de Axeda).
      const already = new Set(
        (await this.people.siteAssignments(userId, input.toSiteId, now)).map((a) => a.roleId),
      );
      const created: string[] = [];
      try {
        for (const a of moved) {
          if (already.has(a.roleId)) continue;
          already.add(a.roleId);
          const c = await axeda.assignments.assign(actor, {
            userId,
            roleId: a.roleId,
            scope: { type: 'site', id: input.toSiteId },
            expiresAt: a.expiresAt,
          });
          created.push(c.id);
        }
        for (const a of assignments) await axeda.assignments.revoke(actor, a.id);
      } catch (e) {
        for (const id of created) await axeda.assignments.revoke(actor, id).catch(() => undefined);
        throw e;
      }

      const saved = await tx.siteTransfer.create({
        data: {
          companyId,
          userId,
          fromSiteId,
          toSiteId: input.toSiteId,
          roleKeys,
          reason: input.reason,
          movedBy: actor.userId,
          movedAt: now,
        },
      });
      // Si era encargado en el origen, esa designación termina aquí.
      await tx.actingLeader.updateMany({
        where: { companyId, siteId: fromSiteId, userId, revokedAt: null, until: { gt: now } },
        data: { revokedAt: now, revokedBy: actor.userId, revokeReason: `Cambio de sede: ${input.reason}` },
      });
      // Su cuadrilla era de la sede de origen: en la nueva descansa los días de la sede hasta que lo pongan en una.
      await tx.crewMember.deleteMany({ where: { companyId, siteId: fromSiteId, userId } });
      await tx.employeeProfile.updateMany({ where: { companyId, userId }, data: { siteId: input.toSiteId } });
      for (const [site, dir] of [
        [from, 'out'],
        [to, 'in'],
      ] as const) {
        await this.notices.event(
          tx,
          {
            companyId,
            siteId: site.id,
            kind: 'site-change',
            userId,
            workDate: localDate(now, site.timezone),
            detail: [dir, fromSiteId, input.toSiteId],
          },
          now,
        );
      }
      await this.audit.record(tx, companyId, {
        action: 'employee.transfer',
        targetType: 'site_transfer',
        targetId: saved.id,
        before: { siteId: fromSiteId },
        after: {
          siteId: input.toSiteId,
          userId,
          roleKeys,
          revoked: assignments.map((a) => a.roleKey),
        },
        reason: input.reason,
      });
      return toDto(saved);
    });
  }

  /** Historial de cambios de la sede (entradas y salidas), los más recientes primero; con `userId`, solo de esa persona. */
  async history(userId?: string) {
    const { siteId } = this.context();
    const rows = await this.db.run((tx, companyId) =>
      tx.siteTransfer.findMany({
        where: {
          companyId,
          OR: [{ fromSiteId: siteId }, { toSiteId: siteId }],
          ...(userId ? { userId } : {}),
        },
        orderBy: { movedAt: 'desc' },
        take: 500,
      }),
    );
    return this.withNames(rows);
  }

  /**
   * Todos los cambios de sede de una persona dentro de la compañía o el negocio de la ruta, los más recientes
   * primero. En un negocio solo cuentan los cambios que tocan una de sus sedes.
   */
  async historyOfPerson(userId: string) {
    const businessId = this.cls.get('businessId');
    const all = await this.db.run((tx, companyId) =>
      tx.siteTransfer.findMany({
        where: { companyId, userId },
        orderBy: { movedAt: 'desc' },
        take: 200,
      }),
    );
    if (!businessId) return this.withNames(all);
    const { rows: sites } = await this.auth.pool.query<{ id: string }>(
      `SELECT id FROM "axedaSite" WHERE "businessId" = $1 AND "deletedAt" IS NULL`,
      [businessId],
    );
    const own = new Set(sites.map((r) => r.id));
    return this.withNames(all.filter((r) => own.has(r.fromSiteId) || own.has(r.toSiteId)));
  }

  private async withNames(rows: readonly TransferRow[]) {
    const [people, sites] = await Promise.all([
      this.people.people(rows.map((r) => r.userId)),
      this.people.siteNames(rows.flatMap((r) => [r.fromSiteId, r.toSiteId])),
    ]);
    return {
      items: rows.map((r) => ({
        ...toDto(r),
        person: people.get(r.userId) ?? unknownPerson(r.userId),
        fromSiteName: sites.get(r.fromSiteId) ?? r.fromSiteId,
        toSiteName: sites.get(r.toSiteId) ?? r.toSiteId,
      })),
    };
  }
}
