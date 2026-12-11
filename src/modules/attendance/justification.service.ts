import { HttpStatus, Injectable } from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import { Prisma } from '../../../generated/prisma/client.js';
import { Clock } from '../../common/clock.js';
import type { TransactionClient } from '../../database/prisma-client.js';
import { TenantDb } from '../../database/tenant-db.service.js';
import type { RequestContext } from '../../tenancy/request-context.js';
import { AuditService } from '../audit/audit.service.js';
import { capped, fail, fromDate, LIST_MAX, siteOrFail, toDate } from './attendance.records.js';
import { ATTENDANCE_ERRORS } from './attendance.schemas.js';
import { LiveEvents } from '../live/live-events.service.js';
import { NoticeService } from './notices.service.js';
import { type Person, PeopleDirectory } from './people.js';
import {
  asKind,
  asStatus,
  authorOf,
  DISPUTE_MAX_DAYS,
  type DisputeProblem,
  disputeProblem,
  isParty,
  JUSTIFICATION_MAX_DAYS_BACK,
  type JustificationKind,
  justificationProblem,
  type JustificationProblem,
} from './rules/justification.js';
import { addDays, localDate } from './rules/workday.js';
import { dayOf, siteFor } from './work-calendar.js';

type JustificationRow = NonNullable<Awaited<ReturnType<TransactionClient['justification']['findFirst']>>>;

const PROBLEM_MESSAGES: Record<JustificationProblem, string> = {
  future: 'Ese día todavía no termina',
  'too-old': `Solo se justifican los últimos ${JUSTIFICATION_MAX_DAYS_BACK} días`,
  'not-late': 'Esa entrada no quedó como retardo',
  'not-early-exit': 'Esa salida no fue anticipada',
  'has-record': 'Ese día sí tiene jornada: no es una falta',
  'no-record': 'No hay jornada en esta sede ese día',
  'not-workday': 'Ese día era de descanso o festivo',
};

const unknownPerson = (userId: string): Person => ({ userId, name: '', phoneNumber: null, email: null });

const parties = (j: JustificationRow) => ({
  status: asStatus(j.status),
  userId: j.userId,
  submittedBy: j.submittedBy,
  submittedAt: j.submittedAt,
  resolvedBy: j.resolvedBy,
  resolvedAt: j.resolvedAt,
});

const toDto = (j: JustificationRow, now: Date) => ({
  id: j.id,
  siteId: j.siteId,
  userId: j.userId,
  workDate: fromDate(j.workDate),
  kind: asKind(j.kind),
  attendanceRecordId: j.attendanceRecordId,
  reason: j.reason,
  author: authorOf(j),
  submittedBy: j.submittedBy,
  submittedAt: j.submittedAt.toISOString(),
  status: asStatus(j.status),
  resolvedBy: j.resolvedBy,
  resolvedAt: j.resolvedAt?.toISOString() ?? null,
  resolutionComment: j.resolutionComment,
  disputedBy: j.disputedBy,
  disputedAt: j.disputedAt?.toISOString() ?? null,
  disputeComment: j.disputeComment,
  arbitratedBy: j.arbitratedBy,
  arbitratedAt: j.arbitratedAt?.toISOString() ?? null,
  arbitrationComment: j.arbitrationComment,
  disputable: disputeProblem(parties(j), j.userId, now) === null,
});

const DISPUTE_MESSAGES: Record<DisputeProblem, string> = {
  'not-yours': 'Solo el trabajador puede disputar su justificación',
  'not-disputable': 'Solo se disputa la que escribió tu líder, o la tuya si la rechazó',
  'too-late': `Solo se disputa dentro de ${DISPUTE_MAX_DAYS} días`,
};

/**
 * Justificaciones (regla 12, ADR 0014 y 0019). La escribe el trabajador (y el líder la aprueba o la
 * rechaza) o el líder por él (y el trabajador la confirma). Si el trabajador no está de acuerdo (con
 * el rechazo, o con lo que escribió el líder), la disputa y Recursos Humanos decide; eso es final.
 * Una por día y tipo. Nadie resuelve lo que escribió, y RH no decide si es parte.
 */
@Injectable()
export class JustificationService {
  constructor(
    private readonly db: TenantDb,
    private readonly audit: AuditService,
    private readonly notices: NoticeService,
    private readonly people: PeopleDirectory,
    private readonly cls: ClsService<RequestContext>,
    private readonly clock: Clock,
    private readonly live: LiveEvents,
  ) {}

  private context() {
    const siteId = this.cls.get('siteId');
    const actorId = this.cls.get('actor')?.userId;
    if (!siteId || !actorId) throw new Error('Esta operación necesita una ruta de sede y una sesión');
    return { siteId, actorId };
  }

  /** El trabajador justifica lo suyo. */
  submit(input: { workDate: string; kind: JustificationKind; reason: string }) {
    const { actorId } = this.context();
    return this.create(actorId, input);
  }

  /** El líder escribe la justificación de un trabajador de su sede; el trabajador la confirma o la disputa. */
  async submitFor(input: { userId: string; workDate: string; kind: JustificationKind; reason: string }) {
    const { siteId, actorId } = this.context();
    if (input.userId === actorId) {
      fail(
        HttpStatus.FORBIDDEN,
        ATTENDANCE_ERRORS.justificationSelf,
        'Para justificar lo tuyo usa tu propia justificación',
      );
    }
    const roster = await this.people.siteRoster(siteId, this.clock.now());
    if (!roster.some((p) => p.userId === input.userId)) {
      fail(
        HttpStatus.UNPROCESSABLE_ENTITY,
        ATTENDANCE_ERRORS.notSiteEmployee,
        'Esa persona no está asignada a esta sede',
      );
    }
    return this.create(input.userId, input);
  }

  private async create(userId: string, input: { workDate: string; kind: JustificationKind; reason: string }) {
    const { siteId, actorId } = this.context();
    const now = this.clock.now();
    try {
      return await this.db.run(async (tx, companyId) => {
        const site = await siteOrFail(tx, companyId, siteId);
        const today = localDate(now, site.timezone);
        const record = await tx.attendanceRecord.findFirst({
          where: { companyId, userId, workDate: toDate(input.workDate) },
        });
        // Una jornada de otra sede no se justifica aquí.
        const here = record && record.siteId === siteId ? record : null;
        if (record && !here) {
          fail(
            HttpStatus.UNPROCESSABLE_ENTITY,
            ATTENDANCE_ERRORS.justificationInvalid,
            'Esa jornada es de otra sede',
          );
        }
        const info = await dayOf(tx, companyId, await siteFor(tx, companyId, site, userId), input.workDate);
        const problem = justificationProblem({
          kind: input.kind,
          workDate: input.workDate,
          today,
          record: here ? { late: here.checkInLate, checkOutKind: here.checkOutKind } : null,
          workday: info.workday,
        });
        if (problem) {
          fail(
            HttpStatus.UNPROCESSABLE_ENTITY,
            ATTENDANCE_ERRORS.justificationInvalid,
            PROBLEM_MESSAGES[problem],
          );
        }
        this.live.changed(companyId, siteId, 'justifications', 'attendance');
        const j = await tx.justification.create({
          data: {
            companyId,
            siteId,
            userId,
            workDate: toDate(input.workDate),
            kind: input.kind,
            attendanceRecordId: input.kind === 'absence' ? null : here!.id,
            reason: input.reason,
            submittedBy: actorId,
            submittedAt: now,
          },
        });
        await this.audit.record(tx, companyId, {
          action: userId === actorId ? 'justification.submit' : 'justification.submit-for',
          targetType: 'justification',
          targetId: j.id,
          after: { siteId, userId, workDate: input.workDate, kind: input.kind, submittedBy: actorId },
          reason: input.reason,
        });
        // Lo que escribe el trabajador se avisa al líder; lo que escribe el líder ya lo sabe él.
        if (userId === actorId) await this.notices.justificationSubmitted(tx, j);
        return toDto(j, now);
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        fail(
          HttpStatus.CONFLICT,
          ATTENDANCE_ERRORS.justificationExists,
          'Ya hay una justificación de ese tipo para ese día',
        );
      }
      throw e;
    }
  }

  /** Las justificaciones propias en esta sede, de la más reciente a la más vieja. */
  mine() {
    const { siteId, actorId } = this.context();
    const now = this.clock.now();
    return this.db.run(async (tx, companyId) =>
      (
        await tx.justification.findMany({
          where: { companyId, siteId, userId: actorId },
          orderBy: [{ workDate: 'desc' }, { submittedAt: 'desc' }],
          take: 100,
        })
      ).map((j) => toDto(j, now)),
    );
  }

  /** Para el líder: las de la sede (por omisión, las del último mes), con la persona. */
  async list(q: {
    status?: 'pending' | 'approved' | 'rejected' | 'disputed' | undefined;
    from?: string | undefined;
    to?: string | undefined;
  }) {
    const { siteId } = this.context();
    const now = this.clock.now();
    const found = await this.db.run(async (tx, companyId) => {
      const site = await siteOrFail(tx, companyId, siteId);
      const today = localDate(now, site.timezone);
      const to = q.to ?? today;
      const from = q.from ?? addDays(to, -JUSTIFICATION_MAX_DAYS_BACK);
      return tx.justification.findMany({
        where: {
          companyId,
          siteId,
          ...(q.status ? { status: q.status } : {}),
          workDate: { gte: toDate(from), lte: toDate(to) },
        },
        orderBy: [{ workDate: 'desc' }, { submittedAt: 'asc' }],
        take: LIST_MAX + 1,
      });
    });
    const { rows, hasMore } = capped(found);
    const people = await this.people.people(rows.map((r) => r.userId));
    return {
      hasMore,
      items: rows.map((j) => ({ ...toDto(j, now), person: people.get(j.userId) ?? unknownPerson(j.userId) })),
    };
  }

  /** Aprueba o rechaza (con comentario obligatorio al rechazar). Solo una vez; nunca la propia. */
  resolve(id: string, decision: 'approved' | 'rejected', comment: string | null) {
    const { siteId, actorId } = this.context();
    const now = this.clock.now();
    return this.db.run(async (tx, companyId) => {
      const j = await tx.justification.findFirst({ where: { id, companyId, siteId } });
      if (!j)
        fail(HttpStatus.NOT_FOUND, ATTENDANCE_ERRORS.justificationNotFound, 'No existe esa justificación');
      if (j.userId === actorId || j.submittedBy === actorId) {
        fail(
          HttpStatus.FORBIDDEN,
          ATTENDANCE_ERRORS.justificationSelf,
          'No puedes resolver una justificación tuya o que tú escribiste',
        );
      }
      if (authorOf(j) === 'leader') {
        fail(
          HttpStatus.CONFLICT,
          ATTENDANCE_ERRORS.justificationWrongParty,
          'Esa la escribió un líder: la confirma o la disputa el trabajador',
        );
      }
      const data = { status: decision, resolvedBy: actorId, resolvedAt: now, resolutionComment: comment };
      this.live.changed(companyId, siteId, 'justifications', 'attendance');
      const updated = await tx.justification.updateMany({
        where: { id, companyId, status: 'pending' },
        data,
      });
      if (updated.count === 0) {
        fail(
          HttpStatus.CONFLICT,
          ATTENDANCE_ERRORS.justificationResolved,
          'Esa justificación ya se resolvió',
        );
      }
      await this.audit.record(tx, companyId, {
        action: decision === 'approved' ? 'justification.approve' : 'justification.reject',
        targetType: 'justification',
        targetId: id,
        before: { status: 'pending' },
        after: { status: decision, userId: j.userId, workDate: fromDate(j.workDate), kind: j.kind },
        ...(comment ? { reason: comment } : {}),
      });
      await this.notices.justificationResolved(tx, companyId, id, now, actorId);
      return toDto({ ...j, ...data }, now);
    });
  }

  /** El trabajador confirma la que escribió su líder por él: queda aprobada. */
  confirm(id: string) {
    const { siteId, actorId } = this.context();
    const now = this.clock.now();
    return this.db.run(async (tx, companyId) => {
      const j = await this.findOrFail(tx, companyId, siteId, id);
      if (j.userId !== actorId || authorOf(j) !== 'leader') {
        fail(
          HttpStatus.CONFLICT,
          ATTENDANCE_ERRORS.justificationWrongParty,
          'Solo confirmas la que tu líder escribió por ti',
        );
      }
      const data = { status: 'approved', resolvedBy: actorId, resolvedAt: now, resolutionComment: null };
      await this.transition(tx, companyId, id, 'pending', data);
      await this.audit.record(tx, companyId, {
        action: 'justification.confirm',
        targetType: 'justification',
        targetId: id,
        before: { status: 'pending' },
        after: { status: 'approved', userId: j.userId, workDate: fromDate(j.workDate), kind: j.kind },
      });
      return toDto({ ...j, ...data }, now);
    });
  }

  /**
   * El trabajador no está de acuerdo (con lo que escribió el líder, o con el rechazo de la suya): la
   * lleva a Recursos Humanos. Los líderes de la sede reciben un aviso.
   */
  dispute(id: string, comment: string) {
    const { siteId, actorId } = this.context();
    const now = this.clock.now();
    return this.db.run(async (tx, companyId) => {
      const j = await this.findOrFail(tx, companyId, siteId, id);
      const problem = disputeProblem(parties(j), actorId, now);
      if (problem) {
        fail(
          problem === 'not-yours' ? HttpStatus.FORBIDDEN : HttpStatus.CONFLICT,
          ATTENDANCE_ERRORS.justificationNotDisputable,
          DISPUTE_MESSAGES[problem],
        );
      }
      const data = { status: 'disputed', disputedBy: actorId, disputedAt: now, disputeComment: comment };
      await this.transition(tx, companyId, id, j.status, data);
      await this.audit.record(tx, companyId, {
        action: 'justification.dispute',
        targetType: 'justification',
        targetId: id,
        before: { status: j.status },
        after: { status: 'disputed', userId: j.userId, workDate: fromDate(j.workDate), kind: j.kind },
        reason: comment,
      });
      await this.notices.justificationDisputed(tx, { ...j, ...data });
      return toDto({ ...j, ...data }, now);
    });
  }

  /** Recursos Humanos decide una disputa. Es final. No decide quien es parte. */
  arbitrate(id: string, decision: 'approved' | 'rejected', comment: string) {
    const { siteId, actorId } = this.context();
    const now = this.clock.now();
    return this.db.run(async (tx, companyId) => {
      const j = await this.findOrFail(tx, companyId, siteId, id);
      if (isParty(parties(j), actorId)) {
        fail(
          HttpStatus.FORBIDDEN,
          ATTENDANCE_ERRORS.justificationSelf,
          'No puedes decidir una disputa en la que eres parte',
        );
      }
      if (j.status !== 'disputed') {
        fail(
          HttpStatus.CONFLICT,
          ATTENDANCE_ERRORS.justificationNotDisputed,
          'Esa justificación no está en disputa',
        );
      }
      const data = {
        status: decision,
        arbitratedBy: actorId,
        arbitratedAt: now,
        arbitrationComment: comment,
      };
      await this.transition(tx, companyId, id, 'disputed', data);
      await this.audit.record(tx, companyId, {
        action: 'justification.arbitrate',
        targetType: 'justification',
        targetId: id,
        before: { status: 'disputed' },
        after: { status: decision, userId: j.userId, workDate: fromDate(j.workDate), kind: j.kind },
        reason: comment,
      });
      await this.notices.justificationResolved(tx, companyId, id, now, actorId);
      return toDto({ ...j, ...data }, now);
    });
  }

  /**
   * Para Recursos Humanos: las disputas pendientes de la compañía o del negocio de la ruta, las más
   * viejas primero.
   */
  async disputed() {
    const businessId = this.cls.get('businessId');
    const now = this.clock.now();
    const found = await this.db.run((tx, companyId) =>
      tx.justification.findMany({
        where: { companyId, status: 'disputed', ...(businessId ? { site: { businessId } } : {}) },
        orderBy: { disputedAt: 'asc' },
        take: LIST_MAX + 1,
      }),
    );
    const { rows, hasMore } = capped(found);
    const [people, sites] = await Promise.all([
      this.people.people(rows.map((r) => r.userId)),
      this.people.siteNames(rows.map((r) => r.siteId)),
    ]);
    return {
      hasMore,
      items: rows.map((j) => ({
        ...toDto(j, now),
        person: people.get(j.userId) ?? unknownPerson(j.userId),
        siteName: sites.get(j.siteId) ?? j.siteId,
      })),
    };
  }

  private async findOrFail(tx: TransactionClient, companyId: string, siteId: string, id: string) {
    const j = await tx.justification.findFirst({ where: { id, companyId, siteId } });
    if (!j)
      fail(HttpStatus.NOT_FOUND, ATTENDANCE_ERRORS.justificationNotFound, 'No existe esa justificación');
    return j;
  }

  /** Cambia el estado solo si sigue en `from` (dos respuestas al mismo tiempo: gana una). */
  private async transition(
    tx: TransactionClient,
    companyId: string,
    id: string,
    from: string,
    data: Prisma.JustificationUpdateManyMutationInput,
  ) {
    const updated = await tx.justification.updateManyAndReturn({
      where: { id, companyId, status: from },
      data,
      select: { siteId: true },
    });
    if (updated.length === 0) {
      fail(HttpStatus.CONFLICT, ATTENDANCE_ERRORS.justificationResolved, 'Esa justificación ya cambió');
    }
    this.live.changed(companyId, updated[0]!.siteId, 'justifications', 'attendance');
  }
}
