import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { isAxedaError } from '@teamblind/axeda-core';
import { ClsService } from 'nestjs-cls';
import { AUTH, type AuthService } from '../../auth/auth.js';
import { mayGrant } from '../../auth/may-grant.js';
import { Clock } from '../../common/clock.js';
import { TenantDb } from '../../database/tenant-db.service.js';
import type { RequestContext } from '../../tenancy/request-context.js';
import { AuditService } from '../audit/audit.service.js';
import { fail, shiftOf, siteOrFail } from './attendance.records.js';
import { ATTENDANCE_ERRORS } from './attendance.schemas.js';
import { NoticeService } from './notices.service.js';
import { type Person, PeopleDirectory } from './people.js';
import { actingLeaderMaxUntil, isActive, untilProblem } from './rules/acting-leader.js';
import { addDays, localDate } from './rules/workday.js';

const unknownPerson = (userId: string): Person => ({ userId, name: '', phoneNumber: null, email: null });
const ROLE = 'acting-leader';
/** Cuántos días atrás muestra la lista de encargados de la sede. */
const HISTORY_DAYS = 30;

interface ActingLeaderRow {
  id: string;
  siteId: string;
  userId: string;
  designatedBy: string;
  designatedAt: Date;
  until: Date;
  reason: string;
  revokedAt: Date | null;
  revokedBy: string | null;
  revokeReason: string | null;
}

const toDto = (a: ActingLeaderRow, now: Date) => ({
  id: a.id,
  siteId: a.siteId,
  userId: a.userId,
  designatedBy: a.designatedBy,
  designatedAt: a.designatedAt.toISOString(),
  until: a.until.toISOString(),
  reason: a.reason,
  revokedAt: a.revokedAt?.toISOString() ?? null,
  revokedBy: a.revokedBy,
  revokeReason: a.revokeReason,
  active: isActive(a, now),
});

/**
 * Encargado (ADR 0007 y 0019): el líder designa a un trabajador de su misma sede, con motivo, por
 * lo más el resto del día (o del turno de noche). Uno vigente por sede. Se otorga en Axeda con
 * vencimiento, queda el registro, la auditoría y un aviso en la sede para su administrador. Las
 * rutas de Axeda no otorgan este rol: solo esta (src/auth/auth.ts).
 */
@Injectable()
export class ActingLeaderService {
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
    fail(HttpStatus.UNPROCESSABLE_ENTITY, ATTENDANCE_ERRORS.actingLeaderInvalid, message);
  }

  async designate(input: { userId: string; until: string | null; reason: string }) {
    const { siteId, actor } = this.context();
    const now = this.clock.now();
    const { axeda } = this.auth;
    if (input.userId === actor.userId) {
      fail(HttpStatus.FORBIDDEN, ATTENDANCE_ERRORS.manualSelf, 'No puedes designarte encargado a ti mismo');
    }
    const roster = await this.people.siteRoster(siteId, now);
    if (!roster.some((p) => p.userId === input.userId)) {
      fail(
        HttpStatus.UNPROCESSABLE_ENTITY,
        ATTENDANCE_ERRORS.notSiteEmployee,
        'Esa persona no está asignada a esta sede',
      );
    }
    if (!(await mayGrant(axeda, actor.userId, { type: 'site', id: siteId }, [ROLE]))) {
      fail(
        HttpStatus.FORBIDDEN,
        ATTENDANCE_ERRORS.grantForbidden,
        'No puedes designar encargado en esta sede',
      );
    }
    const roleId = await this.people.roleId(ROLE);
    if (!roleId) throw new Error('Falta el rol de encargado en Axeda');

    let assignmentId: string | null = null;
    try {
      return await this.db.run(async (tx, companyId) => {
        const site = await siteOrFail(tx, companyId, siteId);
        // Dos designaciones al mismo tiempo en la sede: una espera a la otra.
        await tx.$queryRaw`SELECT 1 FROM app.site WHERE id = ${siteId} AND company_id = ${companyId} FOR UPDATE`;
        const current = await tx.actingLeader.findFirst({
          where: { companyId, siteId, revokedAt: null, until: { gt: now } },
        });
        if (current) {
          fail(
            HttpStatus.CONFLICT,
            ATTENDANCE_ERRORS.actingLeaderExists,
            'La sede ya tiene un encargado. Revócalo para designar a otro.',
          );
        }
        const max = actingLeaderMaxUntil(now, site.timezone, shiftOf(site));
        const until = input.until ? new Date(input.until) : max;
        const problem = untilProblem(until, now, max);
        if (problem === 'past') this.invalid('La hora de fin debe ser después de ahora');
        if (problem === 'too-long') {
          this.invalid('Un encargado se designa a lo más hasta el fin del día (o del turno de noche)');
        }

        const assignment = await axeda.assignments.assign(actor, {
          userId: input.userId,
          roleId,
          scope: { type: 'site', id: siteId },
          expiresAt: until,
        });
        assignmentId = assignment.id;
        const saved = await tx.actingLeader.create({
          data: {
            companyId,
            siteId,
            userId: input.userId,
            assignmentId: assignment.id,
            designatedBy: actor.userId,
            designatedAt: now,
            until,
            reason: input.reason,
          },
        });
        await this.notices.event(
          tx,
          {
            companyId,
            siteId,
            kind: 'acting-leader',
            userId: input.userId,
            workDate: localDate(now, site.timezone),
            detail: ['designated', until.toISOString()],
          },
          now,
        );
        await this.audit.record(tx, companyId, {
          action: 'acting-leader.designate',
          targetType: 'acting_leader',
          targetId: saved.id,
          after: { siteId, userId: input.userId, until: until.toISOString(), assignmentId: assignment.id },
          reason: input.reason,
        });
        return toDto(saved, now);
      });
    } catch (e) {
      // Si Tempora no guardó la designación, tampoco queda en Axeda.
      if (assignmentId) await axeda.assignments.revoke(actor, assignmentId).catch(() => undefined);
      throw e;
    }
  }

  /** Termina la designación antes de su vencimiento, con motivo. */
  revoke(id: string, reason: string) {
    const { siteId, actor } = this.context();
    const now = this.clock.now();
    return this.db.run(async (tx, companyId) => {
      const site = await siteOrFail(tx, companyId, siteId);
      const a = await tx.actingLeader.findFirst({ where: { id, companyId, siteId } });
      if (!a) fail(HttpStatus.NOT_FOUND, ATTENDANCE_ERRORS.actingLeaderNotFound, 'No existe esa designación');
      if (!isActive(a, now)) {
        fail(HttpStatus.CONFLICT, ATTENDANCE_ERRORS.actingLeaderEnded, 'Esa designación ya terminó');
      }
      if (a.userId === actor.userId) {
        fail(HttpStatus.FORBIDDEN, ATTENDANCE_ERRORS.manualSelf, 'No puedes revocar tu propia designación');
      }
      const data = { revokedAt: now, revokedBy: actor.userId, revokeReason: reason };
      const updated = await tx.actingLeader.updateMany({ where: { id, companyId, revokedAt: null }, data });
      if (updated.count === 0) {
        fail(HttpStatus.CONFLICT, ATTENDANCE_ERRORS.actingLeaderEnded, 'Esa designación ya terminó');
      }
      await this.auth.axeda.assignments.revoke(actor, a.assignmentId).catch((e: unknown) => {
        // Ya no existe en Axeda (venció y se limpió, o se quitó en un cambio de sede): basta con Tempora.
        if (!isAxedaError(e, 'AXEDA_ASSIGNMENT_NOT_FOUND')) throw e;
      });
      await this.notices.event(
        tx,
        {
          companyId,
          siteId,
          kind: 'acting-leader',
          userId: a.userId,
          workDate: localDate(now, site.timezone),
          detail: ['revoked', a.until.toISOString()],
        },
        now,
      );
      await this.audit.record(tx, companyId, {
        action: 'acting-leader.revoke',
        targetType: 'acting_leader',
        targetId: id,
        before: { revokedAt: null },
        after: { revokedAt: now.toISOString(), userId: a.userId },
        reason,
      });
      return toDto({ ...a, ...data }, now);
    });
  }

  /** Encargados de la sede: el vigente y los de los últimos 30 días, los más recientes primero. */
  async list() {
    const { siteId } = this.context();
    const now = this.clock.now();
    const rows = await this.db.run(async (tx, companyId) => {
      const site = await siteOrFail(tx, companyId, siteId);
      const since = addDays(localDate(now, site.timezone), -HISTORY_DAYS);
      return tx.actingLeader.findMany({
        where: { companyId, siteId, designatedAt: { gte: new Date(`${since}T00:00:00Z`) } },
        orderBy: { designatedAt: 'desc' },
        take: 200,
      });
    });
    const people = await this.people.people(rows.map((r) => r.userId));
    return {
      items: rows.map((a) => ({
        person: people.get(a.userId) ?? unknownPerson(a.userId),
        actingLeader: toDto(a, now),
      })),
    };
  }
}
