import { HttpStatus, Injectable } from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import { Prisma } from '../../../generated/prisma/client.js';
import { Clock } from '../../common/clock.js';
import { TenantDb } from '../../database/tenant-db.service.js';
import type { RequestContext } from '../../tenancy/request-context.js';
import { AuditService } from '../audit/audit.service.js';
import { fail, fromDate, shiftOf, siteOrFail, toCommissionDto, toDate } from './attendance.records.js';
import { ATTENDANCE_ERRORS } from './attendance.schemas.js';
import { type Person, PeopleDirectory } from './people.js';
import { COMMISSION_MAX_DAYS, COMMISSION_MAX_HOURS } from './rules/commission.js';
import { addDays, crossesMidnight, localDate } from './rules/workday.js';

const unknownPerson = (userId: string): Person => ({ userId, name: '', phoneNumber: null, email: null });
const HOUR = 3_600_000;

/**
 * Comisiones (regla 11, ADR 0018): el líder marca a un trabajador de su sede "en comisión" con
 * motivo y hora. Esa jornada cuenta como trabajada: no genera retardo (si empezó desde el inicio del
 * turno) ni falta, y salir antes del cierre estando en comisión no pide motivo. No se borran: se
 * cancelan con motivo, y todo queda en la auditoría.
 */
@Injectable()
export class CommissionService {
  constructor(
    private readonly db: TenantDb,
    private readonly audit: AuditService,
    private readonly people: PeopleDirectory,
    private readonly cls: ClsService<RequestContext>,
    private readonly clock: Clock,
  ) {}

  private context() {
    const siteId = this.cls.get('siteId');
    const actorId = this.cls.get('actor')?.userId;
    if (!siteId || !actorId) throw new Error('Esta operación necesita una ruta de sede y una sesión');
    return { siteId, actorId };
  }

  private invalid(message: string): never {
    fail(HttpStatus.UNPROCESSABLE_ENTITY, ATTENDANCE_ERRORS.commissionInvalid, message);
  }

  async assign(input: {
    userId: string;
    workDate: string | null;
    startsAt: string;
    endsAt: string | null;
    reason: string;
  }) {
    const { siteId, actorId } = this.context();
    const now = this.clock.now();
    if (input.userId === actorId) {
      fail(HttpStatus.FORBIDDEN, ATTENDANCE_ERRORS.manualSelf, 'No puedes marcarte en comisión a ti mismo');
    }
    const roster = await this.people.siteRoster(siteId, now);
    if (!roster.some((p) => p.userId === input.userId)) {
      fail(
        HttpStatus.UNPROCESSABLE_ENTITY,
        ATTENDANCE_ERRORS.notSiteEmployee,
        'Esa persona no está asignada a esta sede',
      );
    }
    const startsAt = new Date(input.startsAt);
    const endsAt = input.endsAt ? new Date(input.endsAt) : null;
    if (endsAt && endsAt <= startsAt) this.invalid('La hora de fin debe ser después de la de inicio');
    if (endsAt && endsAt.getTime() - startsAt.getTime() > COMMISSION_MAX_HOURS * HOUR) {
      this.invalid(`Una comisión dura a lo más ${COMMISSION_MAX_HOURS} horas`);
    }
    try {
      return await this.db.run(async (tx, companyId) => {
        const site = await siteOrFail(tx, companyId, siteId);
        const shift = shiftOf(site);
        const today = localDate(now, site.timezone);
        const startDay = localDate(startsAt, site.timezone);
        const workDate = input.workDate ?? startDay;
        // La hora de inicio cae en el día de jornada (o al día siguiente en un turno de noche).
        const nightShift = !!shift && crossesMidnight(shift);
        if (startDay !== workDate && !(nightShift && startDay === addDays(workDate, 1))) {
          this.invalid('La hora de inicio no cae en ese día de jornada');
        }
        if (
          workDate < addDays(today, -COMMISSION_MAX_DAYS) ||
          workDate > addDays(today, COMMISSION_MAX_DAYS)
        ) {
          this.invalid(`Las comisiones se marcan hasta ${COMMISSION_MAX_DAYS} días antes o después de hoy`);
        }
        const record = await tx.attendanceRecord.findFirst({
          where: { companyId, userId: input.userId, workDate: toDate(workDate) },
        });
        if (record && record.siteId !== siteId) {
          fail(
            HttpStatus.UNPROCESSABLE_ENTITY,
            ATTENDANCE_ERRORS.notSiteEmployee,
            'Esa persona tiene jornada en otra sede ese día',
          );
        }
        const saved = await tx.commission.create({
          data: {
            companyId,
            siteId,
            userId: input.userId,
            workDate: toDate(workDate),
            startsAt,
            endsAt,
            reason: input.reason,
            assignedBy: actorId,
            assignedAt: now,
          },
        });
        await this.audit.record(tx, companyId, {
          action: 'commission.assign',
          targetType: 'commission',
          targetId: saved.id,
          after: {
            siteId,
            userId: input.userId,
            workDate,
            startsAt: startsAt.toISOString(),
            endsAt: endsAt?.toISOString() ?? null,
            hasRecord: !!record,
          },
          reason: input.reason,
        });
        return toCommissionDto(saved);
      });
    } catch (e) {
      // Ya hay una vigente ese día (índice único parcial).
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        fail(
          HttpStatus.CONFLICT,
          ATTENDANCE_ERRORS.commissionExists,
          'Esa persona ya está en comisión ese día. Cancélala para marcar otra.',
        );
      }
      throw e;
    }
  }

  /** Cancela una comisión (con motivo). Deja de contar, pero se conserva. */
  cancel(id: string, reason: string) {
    const { siteId, actorId } = this.context();
    const now = this.clock.now();
    return this.db.run(async (tx, companyId) => {
      const c = await tx.commission.findFirst({ where: { id, companyId, siteId } });
      if (!c) fail(HttpStatus.NOT_FOUND, ATTENDANCE_ERRORS.commissionNotFound, 'No existe esa comisión');
      if (c.userId === actorId) {
        fail(HttpStatus.FORBIDDEN, ATTENDANCE_ERRORS.manualSelf, 'No puedes cancelar tu propia comisión');
      }
      if (c.cancelledAt) {
        fail(HttpStatus.CONFLICT, ATTENDANCE_ERRORS.commissionCancelled, 'Esa comisión ya se canceló');
      }
      const data = { cancelledAt: now, cancelledBy: actorId, cancelReason: reason };
      const updated = await tx.commission.updateMany({ where: { id, companyId, cancelledAt: null }, data });
      if (updated.count === 0) {
        fail(HttpStatus.CONFLICT, ATTENDANCE_ERRORS.commissionCancelled, 'Esa comisión ya se canceló');
      }
      await this.audit.record(tx, companyId, {
        action: 'commission.cancel',
        targetType: 'commission',
        targetId: id,
        before: { cancelledAt: null },
        after: { cancelledAt: now.toISOString(), userId: c.userId, workDate: fromDate(c.workDate) },
        reason,
      });
      return toCommissionDto({ ...c, ...data });
    });
  }

  /** Comisiones de la sede en un día (hoy por omisión), vigentes y canceladas. */
  async list(date: string | undefined) {
    const { siteId } = this.context();
    const now = this.clock.now();
    const { day, rows } = await this.db.run(async (tx, companyId) => {
      const site = await siteOrFail(tx, companyId, siteId);
      const target = date ?? localDate(now, site.timezone);
      const found = await tx.commission.findMany({
        where: { companyId, siteId, workDate: toDate(target) },
        orderBy: { assignedAt: 'asc' },
      });
      return { day: target, rows: found };
    });
    const people = await this.people.people(rows.map((c) => c.userId));
    return {
      siteId,
      date: day,
      items: rows.map((c) => ({
        person: people.get(c.userId) ?? unknownPerson(c.userId),
        commission: toCommissionDto(c),
      })),
    };
  }
}
