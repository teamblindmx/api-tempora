import { Injectable } from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import type { z } from 'zod';
import { Clock } from '../../common/clock.js';
import type { TransactionClient } from '../../database/prisma-client.js';
import { TenantDb } from '../../database/tenant-db.service.js';
import type { RequestContext } from '../../tenancy/request-context.js';
import { dayKey, fromDate, type RecordRow, shiftOf, siteOrFail, toDate } from './attendance.records.js';
import type { OvertimeWeekPersonSchema } from './attendance.schemas.js';
import { NoticeService } from './notices.service.js';
import { type Person, PeopleDirectory } from './people.js';
import { recordStatus } from './rules/marking.js';
import {
  DEFAULT_PAYROLL_WEEK_START,
  DOUBLE_NEAR_LIMIT_MIN,
  DOUBLE_PER_DAY_MIN,
  DOUBLE_PER_WEEK_MIN,
  doubleLimit,
  overtimeMinutes,
  payrollWeekStart,
  splitWeeklyOvertime,
} from './rules/overtime.js';
import { addDays, localDate, scheduledEnd } from './rules/workday.js';

type WeekPerson = z.infer<typeof OvertimeWeekPersonSchema>;

/** Horas extra de un día de una persona, ya separadas en dobles y triples con su semana. */
export interface OvertimeDay {
  date: string;
  siteId: string;
  inProgress: boolean;
  extraMinutes: number;
  authorizedMinutes: number;
  unauthorizedMinutes: number;
  doubleMinutes: number;
  tripleMinutes: number;
}

type Totals = Omit<OvertimeDay, 'date' | 'siteId' | 'inProgress'>;

const unknownPerson = (userId: string): Person => ({ userId, name: '', phoneNumber: null, email: null });

export function totalsOf(days: readonly OvertimeDay[]): Totals {
  const t = {
    extraMinutes: 0,
    authorizedMinutes: 0,
    unauthorizedMinutes: 0,
    doubleMinutes: 0,
    tripleMinutes: 0,
  };
  for (const d of days) {
    t.extraMinutes += d.extraMinutes;
    t.authorizedMinutes += d.authorizedMinutes;
    t.unauthorizedMinutes += d.unauthorizedMinutes;
    t.doubleMinutes += d.doubleMinutes;
    t.tripleMinutes += d.tripleMinutes;
  }
  return t;
}

/** Primer día de la semana de nómina de la compañía (ADR 0018). */
export async function weekStartDay(tx: TransactionClient, companyId: string): Promise<number> {
  const s = await tx.companySettings.findFirst({ where: { companyId } });
  return s?.payrollWeekStart ?? DEFAULT_PAYROLL_WEEK_START;
}

/**
 * Horas extra por persona y día de `from` a `to`, con dobles y triples (regla 15). Se lee desde el
 * inicio de la semana de nómina de `from`, porque las dobles de un día dependen de los anteriores de
 * su semana. Cuenta todas las jornadas de la persona en la compañía (el tope es de la persona, no de
 * la sede), con el horario de la sede de cada jornada. Una salida pendiente no cuenta (no se sabe
 * cuánto fue); una jornada abierta cuenta hasta ahora.
 */
export async function overtimeDays(
  tx: TransactionClient,
  companyId: string,
  userIds: readonly string[],
  from: string,
  to: string,
  now: Date,
  startDay: number,
): Promise<Map<string, OvertimeDay[]>> {
  const out = new Map<string, OvertimeDay[]>();
  if (userIds.length === 0) return out;
  const first = payrollWeekStart(from, startDay);
  const range = { gte: toDate(first), lte: toDate(to) };
  const users = [...new Set(userIds)];
  const [records, auths] = await Promise.all([
    tx.attendanceRecord.findMany({
      where: { companyId, userId: { in: users }, workDate: range },
      include: { site: true },
      orderBy: { workDate: 'asc' },
    }),
    tx.overtimeAuthorization.findMany({ where: { companyId, userId: { in: users }, workDate: range } }),
  ]);
  const authOf = new Map(auths.map((a) => [dayKey(a.userId, a.workDate), a]));

  // Por persona y semana, los minutos de cada día en orden.
  const weeks = new Map<string, Omit<OvertimeDay, 'doubleMinutes' | 'tripleMinutes'>[]>();
  for (const r of records) {
    const shift = shiftOf(r.site);
    if (!shift) continue;
    const date = fromDate(r.workDate);
    const today = localDate(now, r.site.timezone);
    const inProgress =
      !r.checkOutAt && recordStatus({ workDate: date, checkOutAt: null }, today, shift) === 'open';
    const exitAt = r.checkOutAt ?? (inProgress ? now : null);
    if (!exitAt) continue;
    const m = overtimeMinutes(
      scheduledEnd(date, shift, r.site.timezone),
      exitAt,
      authOf.get(dayKey(r.userId, r.workDate)) ?? null,
    );
    const key = `${r.userId}|${payrollWeekStart(date, startDay)}`;
    const list = weeks.get(key) ?? [];
    list.push({ date, siteId: r.siteId, inProgress, ...m });
    weeks.set(key, list);
  }
  for (const [key, days] of weeks) {
    const userId = key.slice(0, key.lastIndexOf('|'));
    const split = splitWeeklyOvertime(days.map((d) => d.extraMinutes));
    const list = out.get(userId) ?? [];
    days.forEach((d, i) => {
      if (d.date >= from)
        list.push({ ...d, doubleMinutes: split[i]!.double, tripleMinutes: split[i]!.triple });
    });
    out.set(
      userId,
      list.toSorted((a, b) => a.date.localeCompare(b.date)),
    );
  }
  return out;
}

/**
 * Dobles y triples por semana de nómina (regla 15) y el aviso al líder cuando alguien se acerca o
 * llega al tope de dobles (ADR 0018). Solo minutos: lo que se paga lo decide nómina (regla 17).
 */
@Injectable()
export class OvertimeWeekService {
  constructor(
    private readonly db: TenantDb,
    private readonly notices: NoticeService,
    private readonly people: PeopleDirectory,
    private readonly cls: ClsService<RequestContext>,
    private readonly clock: Clock,
  ) {}

  /** La semana de nómina que contiene `date` (hoy por omisión), de quienes tienen jornada en la sede. */
  async week(date: string | undefined) {
    const siteId = this.cls.get('siteId');
    if (!siteId) throw new Error('Esta operación necesita una ruta de sede');
    const now = this.clock.now();
    const data = await this.db.run(async (tx, companyId) => {
      const site = await siteOrFail(tx, companyId, siteId);
      const startDay = await weekStartDay(tx, companyId);
      const weekStart = payrollWeekStart(date ?? localDate(now, site.timezone), startDay);
      const weekEnd = addDays(weekStart, 6);
      const here = await tx.attendanceRecord.findMany({
        where: { companyId, siteId, workDate: { gte: toDate(weekStart), lte: toDate(weekEnd) } },
        select: { userId: true },
        distinct: ['userId'],
      });
      const users = here.map((r) => r.userId);
      const days = await overtimeDays(tx, companyId, users, weekStart, weekEnd, now, startDay);
      return { startDay, weekStart, weekEnd, users, days };
    });
    const people = await this.people.people(data.users);
    const order = { reached: 0, near: 1, ok: 2 } as const;
    const items: WeekPerson[] = data.users
      .map((userId) => {
        const days = data.days.get(userId) ?? [];
        const totals = totalsOf(days);
        return {
          person: people.get(userId) ?? unknownPerson(userId),
          days,
          totals,
          doubleRemainingMinutes: Math.max(0, DOUBLE_PER_WEEK_MIN - totals.doubleMinutes),
          limit: doubleLimit(totals.doubleMinutes, totals.tripleMinutes),
        };
      })
      .toSorted(
        (a, b) =>
          order[a.limit] - order[b.limit] ||
          a.person.name.localeCompare(b.person.name, 'es') ||
          a.person.userId.localeCompare(b.person.userId),
      );
    return {
      siteId,
      weekStart: data.weekStart,
      weekEnd: data.weekEnd,
      payrollWeekStart: data.startDay,
      limits: {
        doublePerDayMinutes: DOUBLE_PER_DAY_MIN,
        doublePerWeekMinutes: DOUBLE_PER_WEEK_MIN,
        nearLimitMinutes: DOUBLE_NEAR_LIMIT_MIN,
      },
      items,
    };
  }

  /**
   * Después de registrar o corregir una salida: si con ella la persona se acerca o llega al tope de
   * dobles de la semana, se avisa a los líderes de la sede de esa jornada. Corre en la transacción de
   * la salida.
   */
  async afterExit(
    tx: TransactionClient,
    companyId: string,
    r: Pick<RecordRow, 'id' | 'siteId' | 'userId' | 'workDate'>,
    now: Date,
  ) {
    const startDay = await weekStartDay(tx, companyId);
    const weekStart = payrollWeekStart(fromDate(r.workDate), startDay);
    const days =
      (await overtimeDays(tx, companyId, [r.userId], weekStart, addDays(weekStart, 6), now, startDay)).get(
        r.userId,
      ) ?? [];
    // Una jornada abierta aún puede cambiar: el aviso se decide con las que ya tienen salida.
    const t = totalsOf(days.filter((d) => !d.inProgress));
    const level = doubleLimit(t.doubleMinutes, t.tripleMinutes);
    if (level === 'ok') return;
    await this.notices.overtimeLimit(
      tx,
      { companyId, siteId: r.siteId, userId: r.userId, recordId: r.id },
      weekStart,
      level,
      now,
    );
  }
}
