import { HttpStatus, Injectable } from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import { Clock } from '../../common/clock.js';
import type { TransactionClient } from '../../database/prisma-client.js';
import { TenantDb } from '../../database/tenant-db.service.js';
import type { RequestContext } from '../../tenancy/request-context.js';
import { AuditService } from '../audit/audit.service.js';
import {
  type Audience,
  kindsFor,
  NOTICE_KINDS,
  NoticeAudience,
  audiencesOfUser,
} from '../push/notice-audience.js';
import { LiveEvents } from '../live/live-events.service.js';
import { PushDispatcher } from '../push/push.service.js';
import { fail, fromDate, type RecordRow, toDate } from './attendance.records.js';
import { ATTENDANCE_ERRORS, type NoticeSchema } from './attendance.schemas.js';
import { type Person, PeopleDirectory } from './people.js';
import { pendingReview } from './rules/review.js';
import type { z } from 'zod';

type NoticeRow = NonNullable<Awaited<ReturnType<TransactionClient['notice']['findFirst']>>>;
type JustificationRow = NonNullable<Awaited<ReturnType<TransactionClient['justification']['findFirst']>>>;
type Notice = z.infer<typeof NoticeSchema>;

/** Días hacia atrás que muestra la lista con los avisos ya atendidos. */
const HISTORY_DAYS = 31;
const DAY = 86_400_000;
const MAX_ITEMS = 200;

const unknownPerson = (userId: string): Person => ({ userId, name: '', phoneNumber: null, email: null });

const asKind = (k: string): Notice['kind'] => NOTICE_KINDS.find((x) => x === k) ?? 'attendance-review';

const toDto = (n: NoticeRow, person: Person | null): Notice => ({
  id: n.id,
  siteId: n.siteId,
  kind: asKind(n.kind),
  person,
  workDate: fromDate(n.workDate),
  attendanceRecordId: n.attendanceRecordId,
  justificationId: n.justificationId,
  detail: n.detail,
  createdAt: n.createdAt.toISOString(),
  updatedAt: n.updatedAt.toISOString(),
  readAt: n.readAt?.toISOString() ?? null,
  readBy: n.readBy,
});

type RecordForNotice = Pick<
  RecordRow,
  'id' | 'companyId' | 'siteId' | 'userId' | 'workDate' | 'reviewReasons' | 'reviewedReasons'
>;

/**
 * Avisos para los líderes de una sede (regla 8, ADR 0015). Se escriben dentro de la transacción del
 * evento que los causa (una entrada o salida por revisar, una justificación), así que no hay aviso
 * sin evento ni evento sin aviso. Son de la sede: cuando un líder atiende uno, deja de estar
 * pendiente para todos. Cada aviso nuevo sale también como notificación push (ADR 0021).
 */
@Injectable()
export class NoticeService {
  constructor(
    private readonly db: TenantDb,
    private readonly audit: AuditService,
    private readonly people: PeopleDirectory,
    private readonly cls: ClsService<RequestContext>,
    private readonly clock: Clock,
    private readonly push: PushDispatcher,
    private readonly audience: NoticeAudience,
    private readonly live: LiveEvents,
  ) {}

  /**
   * Cada aviso nuevo nace esperando su notificación push (push_pending_since, ADR 0021); esta la
   * manda cuando la transacción haga commit. Si se revierte, no sale nada. Las pantallas abiertas de la
   * sede reciben además la señal de que cambiaron los avisos (ADR 0033).
   */
  private notify(companyId: string, siteId: string) {
    this.push.afterCommit(companyId);
    this.changed(companyId, siteId);
  }

  /** Un aviso cambió sin notificación push (atendido, motivos nuevos): solo la señal en vivo. */
  private changed(companyId: string, siteId: string) {
    this.live.changed(companyId, siteId, 'notices');
  }

  /**
   * Deja el aviso de una jornada al día con lo que falta por revisar: lo crea, le pone los motivos
   * nuevos o, si ya no falta nada, lo da por atendido (con `actorId`). A lo más uno pendiente por
   * jornada (índice único parcial).
   */
  async syncRecord(tx: TransactionClient, r: RecordForNotice, now: Date, actorId: string | null) {
    const pending = pendingReview(r.reviewReasons, r.reviewedReasons);
    const open = await tx.notice.findFirst({
      where: { companyId: r.companyId, attendanceRecordId: r.id, kind: 'attendance-review', readAt: null },
    });
    if (pending.length === 0) {
      if (open && actorId) {
        await tx.notice.update({ where: { id: open.id }, data: { readAt: now, readBy: actorId } });
        this.changed(r.companyId, r.siteId);
      }
      return;
    }
    if (open) {
      if (open.detail.join() !== pending.join()) {
        await tx.notice.update({ where: { id: open.id }, data: { detail: pending } });
        this.changed(r.companyId, r.siteId);
      }
      return;
    }
    await tx.notice.create({
      data: {
        companyId: r.companyId,
        siteId: r.siteId,
        kind: 'attendance-review',
        userId: r.userId,
        workDate: r.workDate,
        attendanceRecordId: r.id,
        detail: pending,
        createdAt: now,
      },
    });
    this.notify(r.companyId, r.siteId);
  }

  /** Aviso de una justificación nueva. */
  async justificationSubmitted(tx: TransactionClient, j: JustificationRow) {
    await tx.notice.create({
      data: {
        companyId: j.companyId,
        siteId: j.siteId,
        kind: 'justification',
        userId: j.userId,
        workDate: j.workDate,
        attendanceRecordId: j.attendanceRecordId,
        justificationId: j.id,
        detail: [j.kind],
        createdAt: j.submittedAt,
      },
    });
    this.notify(j.companyId, j.siteId);
  }

  /** Aviso de una disputa (ADR 0019): el pendiente de la justificación queda atendido y se abre este. */
  async justificationDisputed(
    tx: TransactionClient,
    j: JustificationRow & { disputedAt: Date; disputedBy: string },
  ) {
    await tx.notice.updateMany({
      where: { companyId: j.companyId, justificationId: j.id, readAt: null },
      data: { readAt: j.disputedAt, readBy: j.disputedBy },
    });
    await tx.notice.create({
      data: {
        companyId: j.companyId,
        siteId: j.siteId,
        kind: 'justification-dispute',
        userId: j.userId,
        workDate: j.workDate,
        justificationId: j.id,
        detail: [j.kind],
        createdAt: j.disputedAt,
      },
    });
    this.notify(j.companyId, j.siteId);
  }

  /** Aviso sin jornada ni justificación: cambio de sede o encargado (ADR 0019), o desacuerdo con una constancia (ADR 0030). */
  async event(
    tx: TransactionClient,
    n: {
      companyId: string;
      siteId: string;
      kind: 'site-change' | 'acting-leader' | 'record-disagreement';
      userId: string;
      workDate: string;
      detail: string[];
    },
    now: Date,
  ) {
    await tx.notice.create({
      data: {
        companyId: n.companyId,
        siteId: n.siteId,
        kind: n.kind,
        userId: n.userId,
        workDate: toDate(n.workDate),
        detail: n.detail,
        createdAt: now,
      },
    });
    this.notify(n.companyId, n.siteId);
  }

  /** Al resolver una justificación, su aviso queda atendido. */
  async justificationResolved(
    tx: TransactionClient,
    companyId: string,
    justificationId: string,
    now: Date,
    actorId: string,
  ) {
    const resolved = await tx.notice.updateManyAndReturn({
      where: { companyId, justificationId, readAt: null },
      data: { readAt: now, readBy: actorId },
      select: { siteId: true },
    });
    for (const siteId of new Set(resolved.map((n) => n.siteId))) this.changed(companyId, siteId);
  }

  /**
   * Aviso de tope de horas extra dobles (ADR 0018): uno por persona y semana de nómina, que sube de
   * "near" a "reached". Si ya se avisó ese nivel (o uno mayor), aunque esté atendido, no se repite.
   */
  async overtimeLimit(
    tx: TransactionClient,
    r: { companyId: string; siteId: string; userId: string; recordId: string },
    weekStart: string,
    level: 'near' | 'reached',
    now: Date,
  ) {
    const existing = await tx.notice.findMany({
      where: {
        companyId: r.companyId,
        userId: r.userId,
        kind: 'overtime-limit',
        workDate: toDate(weekStart),
      },
    });
    if (existing.some((n) => n.detail[0] === level || n.detail[0] === 'reached')) return;
    const open = existing.find((n) => !n.readAt);
    if (open) {
      // Subir de "near" a "reached" vuelve a notificar.
      await tx.notice.update({
        where: { id: open.id },
        data: {
          detail: [level],
          attendanceRecordId: r.recordId,
          siteId: r.siteId,
          pushPendingSince: new Date(),
        },
      });
      this.notify(r.companyId, r.siteId);
      return;
    }
    await tx.notice.create({
      data: {
        companyId: r.companyId,
        siteId: r.siteId,
        kind: 'overtime-limit',
        userId: r.userId,
        workDate: toDate(weekStart),
        attendanceRecordId: r.recordId,
        detail: [level],
        createdAt: now,
      },
    });
    this.notify(r.companyId, r.siteId);
  }

  private context() {
    const siteId = this.cls.get('siteId');
    const actorId = this.cls.get('actor')?.userId;
    if (!siteId || !actorId) throw new Error('Esta operación necesita una ruta de sede y una sesión');
    return { siteId, actorId };
  }

  /**
   * Los tipos de aviso que ve quien pregunta en la sede, según su rol (ADR 0031): el líder y su
   * encargado los del día a día, Recursos Humanos los suyos y el administrador los suyos. Quien no está
   * en ninguno de esos grupos (p. ej. un rol hecho a la medida) los ve todos.
   */
  private async visibleKinds(siteId: string, actorId: string): Promise<string[]> {
    const a = await this.audience.forSite(siteId, this.clock.now());
    const mine = a ? audiencesOfUser(a, actorId) : new Set<Audience>();
    return mine.size === 0 ? [...NOTICE_KINDS] : kindsFor(mine);
  }

  private async personsOf(rows: readonly NoticeRow[]) {
    const people = await this.people.people(rows.flatMap((n) => (n.userId ? [n.userId] : [])));
    return (n: NoticeRow) => (n.userId ? (people.get(n.userId) ?? unknownPerson(n.userId)) : null);
  }

  /** Avisos de la sede que le tocan a quien pregunta: los pendientes, o también los atendidos del último mes. */
  async list(status: 'open' | 'all') {
    const { siteId, actorId } = this.context();
    const since = new Date(this.clock.now().getTime() - HISTORY_DAYS * DAY);
    const kinds = await this.visibleKinds(siteId, actorId);
    const { rows, open } = await this.db.run(async (tx, companyId) => {
      const [found, pending] = await Promise.all([
        tx.notice.findMany({
          where: {
            companyId,
            siteId,
            kind: { in: kinds },
            ...(status === 'open'
              ? { readAt: null }
              : { OR: [{ readAt: null }, { updatedAt: { gte: since } }] }),
          },
          orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
          take: MAX_ITEMS,
        }),
        tx.notice.count({ where: { companyId, siteId, kind: { in: kinds }, readAt: null } }),
      ]);
      return { rows: found, open: pending };
    });
    const personOf = await this.personsOf(rows);
    return { open, items: rows.map((n) => toDto(n, personOf(n))) };
  }

  /**
   * Da un aviso por atendido a mano ("ya lo vi"). No revisa la jornada ni resuelve la justificación:
   * esas siguen en sus listas. Idempotente: uno ya atendido se devuelve tal cual.
   */
  async markRead(id: string) {
    const { siteId, actorId } = this.context();
    const now = this.clock.now();
    const kinds = await this.visibleKinds(siteId, actorId);
    const n = await this.db.run(async (tx, companyId) => {
      const row = await tx.notice.findFirst({ where: { id, companyId, siteId, kind: { in: kinds } } });
      if (!row) fail(HttpStatus.NOT_FOUND, ATTENDANCE_ERRORS.noticeNotFound, 'No existe ese aviso');
      if (row.readAt) return row;
      const data = { readAt: now, readBy: actorId };
      const updated = await tx.notice.updateMany({ where: { id, companyId, readAt: null }, data });
      if (updated.count === 0) return (await tx.notice.findFirst({ where: { id, companyId } }))!;
      this.changed(companyId, siteId);
      await this.audit.record(tx, companyId, {
        action: 'notice.read',
        targetType: 'notice',
        targetId: id,
        after: { siteId, kind: row.kind, userId: row.userId, workDate: fromDate(row.workDate) },
      });
      return { ...row, ...data };
    });
    return toDto(n, (await this.personsOf([n]))(n));
  }
}
