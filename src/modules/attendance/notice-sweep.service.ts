import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { AUTH, type AuthService } from '../../auth/auth.js';
import { Clock } from '../../common/clock.js';
import { APP_CONFIG, type AppConfig } from '../../config/config.js';
import { type BasePrisma, type TransactionClient, withCompany } from '../../database/prisma-client.js';
import { PRISMA_BASE } from '../../database/tenant-db.service.js';
import { countActiveSites, countActiveWorkers, companyEntitlements } from '../../platform/usage.js';
import { LIMITS, limitOf } from '../../platform/entitlements.js';
import { LiveEvents } from '../live/live-events.service.js';
import { NoticeAudience } from '../push/notice-audience.js';
import { PushDispatcher } from '../push/push.service.js';
import { fromDate, shiftOf, type SiteRow, toDate } from './attendance.records.js';
import { PeopleDirectory } from './people.js';
import { dayInfo } from './rules/calendar.js';
import {
  absenceStreak,
  countBy,
  dailySummaryDay,
  type DayMark,
  FAR_REASONS,
  noDailyCodeDue,
  payrollCloseDue,
  planLevel,
  SWEEP,
} from './rules/notice-sweep.js';
import { payrollWeekStart } from './rules/overtime.js';
import { pendingReview } from './rules/review.js';
import { addDays, localDate } from './rules/workday.js';
import { holidaysOf, restDaysOf } from './work-calendar.js';

const DAY = 86_400_000;

const key = (userId: string, d: Date | string) => `${userId}|${typeof d === 'string' ? d : fromDate(d)}`;
const pendingOf = (r: { reviewReasons: string[]; reviewedReasons: string[] }) =>
  pendingReview(r.reviewReasons, r.reviewedReasons).length > 0;

/** Un aviso que propone la revisión; `dedupeKey` hace que no se repita. */
export interface SweepNotice {
  siteId: string;
  kind: string;
  userId: string | null;
  workDate: string;
  detail: string[];
  dedupeKey: string;
}

/**
 * Revisión periódica (ADR 0031): cada 15 minutos mira cada sede y crea los avisos de Recursos Humanos y
 * del administrador que no nacen de un evento (faltas seguidas, cierre de nómina, aceptaciones e
 * invitaciones pendientes, sede sin líder o sin código, resumen del día, ajustes a mano, marcajes lejos y
 * el límite del plan). Cada aviso lleva una clave única por compañía, así que correr dos veces (o en dos
 * instancias de la API) no lo repite. Los umbrales están en rules/notice-sweep.ts. Nunca tumba la API.
 */
@Injectable()
export class NoticeSweep implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger('avisos');
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<number> | null = null;

  constructor(
    @Inject(PRISMA_BASE) private readonly base: BasePrisma,
    @Inject(AUTH) private readonly auth: AuthService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly clock: Clock,
    private readonly people: PeopleDirectory,
    private readonly audience: NoticeAudience,
    private readonly push: PushDispatcher,
    private readonly live: LiveEvents,
  ) {}

  onApplicationBootstrap() {
    if (this.config.NODE_ENV === 'test') return;
    this.timer = setInterval(() => void this.run(), SWEEP.everyMinutes * 60_000);
    this.timer.unref();
    setTimeout(() => void this.run(), 60_000).unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  /** Revisa todas las compañías. Devuelve cuántos avisos creó. Una sola corrida a la vez. */
  run(): Promise<number> {
    this.running ??= this.sweepAll().finally(() => (this.running = null));
    return this.running;
  }

  private async sweepAll(): Promise<number> {
    const { rows } = await this.auth.pool.query<{ companyId: string }>(
      `SELECT DISTINCT "companyId" FROM "axedaSite" WHERE "deletedAt" IS NULL`,
    );
    let created = 0;
    for (const { companyId } of rows) {
      try {
        created += await this.sweepCompany(companyId);
      } catch (err) {
        this.log.warn(`No se pudo revisar ${companyId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (created > 0) this.log.log(`Revisión de avisos: ${created} nuevo(s).`);
    return created;
  }

  /** Revisa una compañía y guarda sus avisos nuevos. */
  async sweepCompany(companyId: string): Promise<number> {
    const now = this.clock.now();
    const entitlements = await companyEntitlements(this.auth.pool, companyId);
    if (entitlements?.access === 'bloqueado') return 0;
    const { rows: axeda } = await this.auth.pool.query<{ id: string }>(
      `SELECT id FROM "axedaSite" WHERE "companyId" = $1 AND "deletedAt" IS NULL AND status = 'active'
        ORDER BY "createdAt", id`,
      [companyId],
    );
    const active = new Set(axeda.map((s) => s.id));
    const { sites, weekStartDay } = await withCompany(this.base, companyId, async (tx) => ({
      sites: (await tx.site.findMany({ orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })).filter((s) =>
        active.has(s.id),
      ),
      weekStartDay: (await tx.companySettings.findUnique({ where: { companyId } }))?.payrollWeekStart ?? 1,
    }));

    const notices: SweepNotice[] = [];
    for (const site of sites) {
      try {
        notices.push(...(await this.sweepSite(companyId, site, weekStartDay, now)));
      } catch (err) {
        this.log.warn(
          `No se pudo revisar la sede ${site.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    // El límite del plan es de la compañía: va en su primera sede, que el administrador siempre ve.
    const first = sites[0];
    if (first && entitlements) {
      const month = `${localDate(now, first.timezone).slice(0, 7)}-01`;
      const usage = {
        workers: (await countActiveWorkers(this.auth.pool, companyId, now)).total,
        sites: await countActiveSites(this.auth.pool, companyId),
      };
      const limits = {
        workers: limitOf(entitlements, LIMITS.activeWorkers),
        sites: limitOf(entitlements, LIMITS.activeSites),
      };
      for (const metric of ['workers', 'sites'] as const) {
        const level = planLevel(usage[metric], limits[metric]);
        if (!level) continue;
        notices.push({
          siteId: first.id,
          kind: 'plan-limit',
          userId: null,
          workDate: month,
          detail: [metric, level, String(usage[metric]), String(limits[metric])],
          dedupeKey: `plan-limit:${metric}:${level}:${month}`,
        });
      }
    }
    return this.save(companyId, notices, now);
  }

  /** Guarda los avisos que aún no existen y manda su push y la señal a las pantallas abiertas (ADR 0033). */
  async save(companyId: string, notices: readonly SweepNotice[], now: Date): Promise<number> {
    if (notices.length === 0) return 0;
    const created = await withCompany(this.base, companyId, (tx) =>
      tx.notice.createManyAndReturn({
        data: notices.map((n) => ({
          companyId,
          siteId: n.siteId,
          kind: n.kind,
          userId: n.userId,
          workDate: toDate(n.workDate),
          detail: n.detail,
          dedupeKey: n.dedupeKey,
          createdAt: now,
        })),
        skipDuplicates: true,
        select: { siteId: true },
      }),
    );
    if (created.length > 0) this.push.schedule(companyId);
    for (const siteId of new Set(created.map((n) => n.siteId)))
      this.live.publish(companyId, siteId, ['notices']);
    return created.length;
  }

  /** Los avisos que tocan en una sede ahora. */
  async sweepSite(companyId: string, site: SiteRow, weekStartDay: number, now: Date): Promise<SweepNotice[]> {
    const tz = site.timezone;
    const today = localDate(now, tz);
    const week = payrollWeekStart(today, weekStartDay);
    const weekEnd = addDays(week, 6);
    const windowFrom = addDays(today, -(SWEEP.windowDays - 1));
    const lookFrom = addDays(today, -SWEEP.absenceLookbackDays);
    const shift = shiftOf(site);
    const [audience, roster] = await Promise.all([
      this.audience.forSite(site.id, now),
      this.people.siteRoster(site.id, now),
    ]);
    if (!audience) return [];
    const workers = roster.map((p) => p.userId);
    const started = await this.startedAt(site.id, workers);
    const summaryDay = dailySummaryDay(now, today, shift, tz);
    const from = [lookFrom, week, windowFrom, summaryDay ?? today].toSorted()[0]!;

    const data = await withCompany(this.base, companyId, async (tx) => {
      const [records, siteRecords, commissions, justifications, holidays, rest, corrections] =
        await Promise.all([
          tx.attendanceRecord.findMany({
            where: {
              companyId,
              userId: { in: workers },
              workDate: { gte: toDate(from), lte: toDate(today) },
            },
            select: { userId: true, workDate: true },
          }),
          tx.attendanceRecord.findMany({
            where: { companyId, siteId: site.id, workDate: { gte: toDate(from), lte: toDate(weekEnd) } },
            select: {
              userId: true,
              workDate: true,
              checkInAt: true,
              checkInSource: true,
              checkOutSource: true,
              reviewReasons: true,
              reviewedReasons: true,
            },
          }),
          tx.commission.findMany({
            where: {
              companyId,
              userId: { in: workers },
              cancelledAt: null,
              workDate: { gte: toDate(from), lte: toDate(today) },
            },
            select: { userId: true, workDate: true },
          }),
          tx.justification.findMany({
            where: {
              companyId,
              userId: { in: workers },
              status: { not: 'rejected' },
              workDate: { gte: toDate(from), lte: toDate(today) },
            },
            select: { userId: true, workDate: true },
          }),
          holidaysOf(tx, companyId, site.id, from, today),
          restDaysOf(tx, companyId, site, workers),
          tx.attendanceCorrection.count({
            where: {
              companyId,
              siteId: site.id,
              correctedAt: { gte: new Date(now.getTime() - SWEEP.windowDays * DAY) },
            },
          }),
        ]);
      const codeToday = await this.hasCodeToday(tx, companyId, site.id, now, today, tz, siteRecords);
      const consent = await this.missingConsent(tx, companyId, workers, started, now);
      return {
        records,
        siteRecords,
        commissions,
        justifications,
        holidays,
        rest,
        corrections,
        codeToday,
        consent,
      };
    });

    const worked = new Set(data.records.map((r) => key(r.userId, r.workDate)));
    const covered = new Set([
      ...data.commissions.map((c) => key(c.userId, c.workDate)),
      ...data.justifications.map((j) => key(j.userId, j.workDate)),
    ]);
    const markOf = (userId: string, date: string, coverCounts: boolean): DayMark => {
      const since = started.get(userId);
      if (since && date < localDate(since, tz)) return 'before-start';
      if (worked.has(key(userId, date))) return 'present';
      if (coverCounts && covered.has(key(userId, date))) return 'present';
      const info = dayInfo(date, data.rest.get(userId) ?? site.restDays, data.holidays.get(date) ?? null);
      return info.workday ? 'absent' : 'off';
    };
    const out: SweepNotice[] = [];
    const add = (n: Omit<SweepNotice, 'siteId'>) => out.push({ siteId: site.id, ...n });

    // RH: faltas seguidas hasta ayer (hoy aún puede llegar).
    for (const userId of workers) {
      const days = [];
      for (let d = lookFrom; d < today; d = addDays(d, 1))
        days.push({ date: d, mark: markOf(userId, d, true) });
      const streak = absenceStreak(days);
      if (streak) {
        add({
          kind: 'absence-streak',
          userId,
          workDate: streak.from,
          detail: [String(streak.count), streak.to],
          dedupeKey: `absence-streak:${userId}:${streak.from}`,
        });
      }
    }

    // RH: la semana de nómina está por cerrar y quedan jornadas por revisar.
    if (payrollCloseDue(today, weekEnd)) {
      const pending = data.siteRecords.filter((r) => fromDate(r.workDate) >= week && pendingOf(r)).length;
      if (pending > 0) {
        add({
          kind: 'payroll-close',
          userId: null,
          workDate: week,
          detail: [String(pending), weekEnd],
          dedupeKey: `payroll-close:${site.id}:${week}`,
        });
      }
    }

    // RH: personas sin aceptar el aviso de privacidad o el acuerdo del registro (una vez por semana).
    if (data.consent.privacy > 0 || data.consent.agreement > 0) {
      add({
        kind: 'pending-consent',
        userId: null,
        workDate: week,
        detail: [String(data.consent.privacy), String(data.consent.agreement)],
        dedupeKey: `pending-consent:${site.id}:${week}`,
      });
    }

    // RH: invitaciones a la sede que llevan días sin aceptarse (una vez por semana).
    const stale = await this.staleInvitations(site.id, now);
    if (stale > 0) {
      add({
        kind: 'stale-invitation',
        userId: null,
        workDate: week,
        detail: [String(stale)],
        dedupeKey: `stale-invitation:${site.id}:${week}`,
      });
    }

    // Administrador: nadie atiende la sede como líder o encargado (una vez por semana).
    if (audience.site.size === 0 && workers.length > 0) {
      add({
        kind: 'site-without-leader',
        userId: null,
        workDate: week,
        detail: [],
        dedupeKey: `site-without-leader:${site.id}:${week}`,
      });
    }

    // Administrador: es día laborable, ya pasó la entrada y nadie generó el código.
    const todayInfo = dayInfo(today, site.restDays, data.holidays.get(today) ?? null);
    if (todayInfo.workday && workers.length > 0 && !data.codeToday && noDailyCodeDue(now, today, shift, tz)) {
      add({
        kind: 'no-daily-code',
        userId: null,
        workDate: today,
        detail: [shift!.start],
        dedupeKey: `no-daily-code:${site.id}:${today}`,
      });
    }

    // Administrador: resumen del día, solo si hubo faltas o quedan jornadas por revisar.
    if (summaryDay) {
      const missing = workers
        .filter((u) => markOf(u, summaryDay, false) === 'absent')
        .filter(
          (u) => !data.commissions.some((c) => c.userId === u && fromDate(c.workDate) === summaryDay),
        ).length;
      const pending = data.siteRecords.filter(
        (r) => fromDate(r.workDate) === summaryDay && pendingOf(r),
      ).length;
      if (missing > 0 || pending > 0) {
        add({
          kind: 'daily-summary',
          userId: null,
          workDate: summaryDay,
          detail: [String(missing), String(pending)],
          dedupeKey: `daily-summary:${site.id}:${summaryDay}`,
        });
      }
    }

    // Administrador: muchos marcajes manuales y correcciones en la sede en los últimos 7 días.
    const recent = data.siteRecords.filter(
      (r) => fromDate(r.workDate) >= windowFrom && fromDate(r.workDate) <= today,
    );
    const manual = recent.reduce(
      (n, r) => n + (r.checkInSource === 'manual' ? 1 : 0) + (r.checkOutSource === 'manual' ? 1 : 0),
      0,
    );
    if (manual + data.corrections >= SWEEP.unusualCorrections) {
      add({
        kind: 'unusual-corrections',
        userId: null,
        workDate: week,
        detail: [String(manual), String(data.corrections)],
        dedupeKey: `unusual-corrections:${site.id}:${week}`,
      });
    }

    // Administrador: alguien marca seguido fuera del radio o sin ubicación.
    const far = countBy(
      recent.filter((r) => r.reviewReasons.some((x) => FAR_REASONS.includes(x))),
      (r) => r.userId,
    );
    for (const [userId, times] of far) {
      if (times < SWEEP.farMarks) continue;
      add({
        kind: 'repeated-far-marks',
        userId,
        workDate: week,
        detail: [String(times)],
        dedupeKey: `repeated-far-marks:${site.id}:${userId}:${week}`,
      });
    }
    return out;
  }

  /** ¿Hoy alguien generó el código de la sede (o ya marcó alguien, p. ej. con un código sin conexión)? */
  private async hasCodeToday(
    tx: TransactionClient,
    companyId: string,
    siteId: string,
    now: Date,
    today: string,
    tz: string,
    siteRecords: readonly { workDate: Date }[],
  ): Promise<boolean> {
    if (siteRecords.some((r) => fromDate(r.workDate) === today)) return true;
    const code = await tx.dailyCode.findFirst({
      where: { companyId, siteId, createdAt: { gte: new Date(now.getTime() - DAY) } },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    return !!code && localDate(code.createdAt, tz) === today;
  }

  /** Cuántas personas, ya con días en la sede, no han aceptado la versión vigente de cada documento. */
  private async missingConsent(
    tx: TransactionClient,
    companyId: string,
    workers: readonly string[],
    started: ReadonlyMap<string, Date>,
    now: Date,
  ): Promise<{ privacy: number; agreement: number }> {
    const cutoff = now.getTime() - SWEEP.consentGraceDays * DAY;
    const due = workers.filter((u) => (started.get(u)?.getTime() ?? now.getTime()) <= cutoff);
    if (due.length === 0) return { privacy: 0, agreement: 0 };
    const [privacy, agreement] = await Promise.all([
      tx.privacyAcceptance.findMany({
        where: { companyId, userId: { in: due }, version: this.config.PRIVACY_NOTICE_VERSION },
        select: { userId: true },
      }),
      tx.recordAgreement.findMany({
        where: { companyId, userId: { in: due }, version: this.config.RECORD_AGREEMENT_VERSION },
        select: { userId: true },
      }),
    ]);
    const p = new Set(privacy.map((r) => r.userId));
    const a = new Set(agreement.map((r) => r.userId));
    return { privacy: due.filter((u) => !p.has(u)).length, agreement: due.filter((u) => !a.has(u)).length };
  }

  /** Invitaciones a la sede vigentes que llevan días sin aceptarse. */
  private async staleInvitations(siteId: string, now: Date): Promise<number> {
    const { rows } = await this.auth.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM "axedaInvitation"
        WHERE "scopeType" = 'site' AND "scopeId" = $1 AND "acceptedAt" IS NULL AND "revokedAt" IS NULL
          AND "expiresAt" > $2 AND "createdAt" < $3`,
      [siteId, now, new Date(now.getTime() - SWEEP.staleInvitationDays * DAY)],
    );
    return rows[0]?.n ?? 0;
  }

  /** Desde cuándo está cada persona en la sede (como PeopleDirectory.startedAt, de una vez). */
  private async startedAt(siteId: string, userIds: readonly string[]): Promise<Map<string, Date>> {
    if (userIds.length === 0) return new Map();
    const { rows } = await this.auth.pool.query<{ userId: string; since: Date }>(
      `SELECT u.id AS "userId",
              COALESCE(
                (SELECT min(a."createdAt")
                   FROM "axedaAssignment" a
                  WHERE a."userId" = u.id
                    AND ((a."scopeType" = 'site' AND a."scopeId" = s.id)
                      OR (a."scopeType" = 'business' AND a."scopeId" = s."businessId")
                      OR (a."scopeType" = 'company' AND a."scopeId" = s."companyId"))),
                u."createdAt") AS since
         FROM "user" u JOIN "axedaSite" s ON s.id = $1
        WHERE u.id = ANY($2)`,
      [siteId, [...userIds]],
    );
    return new Map(rows.map((r) => [r.userId, r.since]));
  }
}
