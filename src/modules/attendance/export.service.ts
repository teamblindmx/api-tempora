import { HttpStatus, Injectable } from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import writeXlsxFile, { type Cell, type SheetData } from 'write-excel-file/node';
import { Clock } from '../../common/clock.js';
import { TenantDb } from '../../database/tenant-db.service.js';
import type { RequestContext } from '../../tenancy/request-context.js';
import { AuditService } from '../audit/audit.service.js';
import { dayKey, fail, fromDate, shiftOf, toDate, toRecordDto } from './attendance.records.js';
import { dayInfo } from './rules/calendar.js';
import { asKind, asStatus } from './rules/justification.js';
import { ATTENDANCE_ERRORS, type AttendanceRecord } from './attendance.schemas.js';
import { PeopleDirectory } from './people.js';
import { daysInRange, EXPORT_MAX_DAYS, EXPORT_MAX_ROWS } from './rules/panel.js';
import { localDate, scheduledEnd, wallClock } from './rules/workday.js';
import { commissionMinutes } from './rules/commission.js';
import { overtimeDays, weekStartDay } from './overtime-week.service.js';
import { type ExportCommission, type ExportRow, renderPdf, summarizePeople } from './export-pdf.js';

/** "HH:MM" en la zona de la sede. */
const wallTime = (d: Date, timeZone: string) =>
  new Intl.DateTimeFormat('es-MX', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(
    d,
  );
import { pendingReview } from './rules/review.js';

export const PDF_TYPE = 'application/pdf';
export const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const STATUS_LABEL: Record<AttendanceRecord['status'], string> = {
  open: 'Abierta',
  'pending-exit': 'Salida pendiente',
  closed: 'Cerrada',
};
const SOURCE_LABEL = { self: 'Trabajador', manual: 'Líder (manual)' } as const;
const DAY_LABEL = { ordinary: 'Ordinario', sunday: 'Domingo', rest: 'Descanso', holiday: 'Festivo' } as const;
const JUSTIFICATION_LABEL = { late: 'Retardo', 'early-exit': 'Salida anticipada', absence: 'Falta' } as const;
const JSTATUS_LABEL = {
  pending: 'pendiente',
  approved: 'aprobada',
  rejected: 'rechazada',
  disputed: 'en disputa (RH)',
} as const;
const KIND_LABEL = { regular: 'Normal', early: 'Anticipada' } as const;

/** Motivos de revisión en palabras, para quien arma la nómina. */
export const REVIEW_LABEL: Record<string, string> = {
  'entry:no-location': 'Entrada sin ubicación',
  'entry:outside-radius': 'Entrada fuera del radio',
  'exit:no-location': 'Salida sin ubicación',
  'exit:outside-radius': 'Salida fuera del radio',
  'exit:off-schedule': 'Salida fuera de horario',
  'entry:offline': 'Entrada sin conexión',
  'exit:offline': 'Salida sin conexión',
  'entry:clock': 'Entrada sin conexión con hora dudosa',
  'exit:clock': 'Salida sin conexión con hora dudosa',
};

const bold = (value: string): Cell => ({ value, fontWeight: 'bold' });
const hours = (minutes: number) => Math.round((minutes / 60) * 100) / 100;

type Row = ExportRow;

/** Sede o negocio de una exportación; null es toda la compañía. */
export type ExportScope = { type: 'site' | 'business'; id: string };
type CommissionRowOut = ExportCommission;

/**
 * Exportación a Excel para nómina: jornadas de un rango de fechas en una sede, un negocio o toda la
 * compañía (según la ruta). Solo horas, nunca dinero (regla 17). Queda en la auditoría quién exportó
 * qué rango, porque son datos de nómina.
 */
@Injectable()
export class ExportService {
  constructor(
    private readonly db: TenantDb,
    private readonly audit: AuditService,
    private readonly people: PeopleDirectory,
    private readonly cls: ClsService<RequestContext>,
    private readonly clock: Clock,
  ) {}

  async xlsx(from: string, to: string) {
    const { rows, commissionRows } = await this.collect(from, to, 'xlsx');
    const buffer = await writeXlsxFile([
      {
        sheet: 'Jornadas',
        data: this.detail(rows),
        columns: DETAIL_WIDTHS.map((width) => ({ width })),
        stickyRowsCount: 1,
      },
      {
        sheet: 'Resumen',
        data: this.summary(rows, commissionRows),
        columns: SUMMARY_WIDTHS.map((width) => ({ width })),
        stickyRowsCount: 1,
      },
      {
        sheet: 'Comisiones',
        data: this.commissions(commissionRows),
        columns: COMMISSION_WIDTHS.map((width) => ({ width })),
        stickyRowsCount: 1,
      },
    ]).toBuffer();
    return { buffer, fileName: `tempora-asistencia-${from}-a-${to}.xlsx`, rows: rows.length };
  }

  /**
   * PDF para nómina (ADR 0020): el resumen por persona y, por persona, el detalle de sus días. Mismos
   * datos y mismo alcance que el Excel, en una hoja carta horizontal que se puede imprimir y firmar.
   */
  async pdf(from: string, to: string) {
    const { rows, commissionRows, title } = await this.collect(from, to, 'pdf');
    const buffer = await renderPdf({
      title,
      from,
      to,
      generatedAt: this.clock.now(),
      people: summarizePeople(rows, commissionRows),
      rows,
    });
    return { buffer, fileName: `tempora-asistencia-${from}-a-${to}.pdf`, rows: rows.length };
  }

  /** Lo que llevan el Excel y el PDF: jornadas del rango con todo lo que nómina necesita. */
  private collect(from: string, to: string, format: 'xlsx' | 'pdf') {
    return this.gather(from, to, { scope: this.routeScope(), audit: format });
  }

  /** Sede o negocio de la ruta; null en una ruta de compañía. */
  routeScope(): ExportScope | null {
    const siteId = this.cls.get('siteId');
    const businessId = siteId ? undefined : this.cls.get('businessId');
    return siteId ? { type: 'site', id: siteId } : businessId ? { type: 'business', id: businessId } : null;
  }

  /**
   * Jornadas del rango en un alcance (null: toda la compañía), con todo lo que nómina necesita. Con
   * `userId`, solo las de esa persona (la constancia, ADR 0030). Con `audit`, deja en la auditoría la
   * exportación; la constancia deja la suya.
   */
  async gather(
    from: string,
    to: string,
    opts: { scope: ExportScope | null; userId?: string; audit?: 'xlsx' | 'pdf' | 'contpaqi' | 'noi' },
  ) {
    if (from > to || daysInRange(from, to) > EXPORT_MAX_DAYS) {
      fail(
        HttpStatus.UNPROCESSABLE_ENTITY,
        ATTENDANCE_ERRORS.rangeInvalid,
        `El rango va de "from" a "to" y tiene hasta ${EXPORT_MAX_DAYS} días`,
      );
    }
    const { scope, userId: onlyUser } = opts;
    const siteId = scope?.type === 'site' ? scope.id : undefined;
    const businessId = scope?.type === 'business' ? scope.id : undefined;
    const now = this.clock.now();

    const data = await this.db.run(async (tx, companyId) => {
      const where = {
        companyId,
        workDate: { gte: toDate(from), lte: toDate(to) },
        ...(siteId ? { siteId } : businessId ? { site: { businessId } } : {}),
        ...(onlyUser ? { userId: onlyUser } : {}),
      };
      // Un archivo incompleto sería un error de nómina que nadie ve: si no cabe, se pide acotar el rango.
      if ((await tx.attendanceRecord.count({ where })) > EXPORT_MAX_ROWS) {
        fail(
          HttpStatus.UNPROCESSABLE_ENTITY,
          ATTENDANCE_ERRORS.exportTooLarge,
          'Hay demasiadas jornadas para un solo archivo: elige un rango más corto o una sola sede',
        );
      }
      const rows = await tx.attendanceRecord.findMany({
        where,
        include: { site: true },
        orderBy: [{ workDate: 'asc' }, { checkInAt: 'asc' }],
      });
      const range = { gte: toDate(from), lte: toDate(to) };
      const scopeWhere = {
        ...(siteId ? { siteId } : businessId ? { site: { businessId } } : {}),
        ...(onlyUser ? { userId: onlyUser } : {}),
      };
      const [holidays, auths, justifications, commissions, startDay] = await Promise.all([
        tx.holiday.findMany({ where: { companyId, date: range } }),
        tx.overtimeAuthorization.findMany({ where: { companyId, workDate: range } }),
        tx.justification.findMany({ where: { companyId, workDate: range }, orderBy: { submittedAt: 'asc' } }),
        tx.commission.findMany({
          where: { companyId, workDate: range, cancelledAt: null, ...scopeWhere },
          include: { site: true },
          orderBy: [{ workDate: 'asc' }, { startsAt: 'asc' }],
        }),
        weekStartDay(tx, companyId),
      ]);
      // Dobles y triples (regla 15): con la semana de nómina completa de `from`, en todas las sedes.
      const overtime = await overtimeDays(
        tx,
        companyId,
        rows.map((r) => r.userId),
        from,
        to,
        now,
        startDay,
      );
      if (opts.audit) {
        await this.audit.record(tx, companyId, {
          action: 'attendance.export',
          targetType: scope?.type ?? 'company',
          targetId: scope?.id ?? companyId,
          after: { from, to, rows: rows.length, format: opts.audit },
        });
      }
      // Descansos de la cuadrilla de cada quien en la sede de su jornada (ADR 0020).
      const crews = await tx.crewMember.findMany({
        where: { companyId, userId: { in: [...new Set(rows.map((r) => r.userId))] } },
        include: { crew: { select: { restDays: true } } },
      });
      return { rows, holidays, auths, justifications, commissions, overtime, crews };
    });
    // Un festivo de la sede gana al de la compañía (mismo criterio que work-calendar.ts).
    const holidayName = (recordSite: string, date: string) =>
      data.holidays.find((h) => h.siteId === recordSite && fromDate(h.date) === date)?.name ??
      data.holidays.find((h) => h.siteId === null && fromDate(h.date) === date)?.name ??
      null;
    const authOf = new Map(data.auths.map((a) => [dayKey(a.userId, a.workDate), a]));
    const justOf = (userId: string, date: string) =>
      data.justifications
        .filter((j) => j.userId === userId && fromDate(j.workDate) === date)
        .map((j) => `${JUSTIFICATION_LABEL[asKind(j.kind)]} (${JSTATUS_LABEL[asStatus(j.status)]})`)
        .join(', ');
    const records = data.rows;
    const commissionOf = new Map(data.commissions.map((c) => [dayKey(c.userId, c.workDate), c]));
    const crewRest = new Map(data.crews.map((m) => [`${m.siteId}|${m.userId}`, m.crew.restDays]));
    const splitOf = (userId: string, date: string) =>
      data.overtime.get(userId)?.find((d) => d.date === date) ?? null;

    const [people, siteNames] = await Promise.all([
      this.people.people([...records, ...data.commissions].map((r) => r.userId)),
      this.people.siteNames([...records, ...data.commissions].map((r) => r.siteId)),
    ]);
    const rows: Row[] = records
      .map((r) => {
        const p = people.get(r.userId);
        const date = fromDate(r.workDate);
        return {
          day: dayInfo(
            date,
            crewRest.get(`${r.siteId}|${r.userId}`) ?? r.site.restDays,
            holidayName(r.siteId, date),
          ),
          justifications: justOf(r.userId, date),
          siteName: siteNames.get(r.siteId) ?? r.siteId,
          name: p?.name ?? r.userId,
          phone: p?.phoneNumber ?? '',
          email: p?.email ?? '',
          timezone: r.site.timezone,
          record: toRecordDto(
            r,
            localDate(now, r.site.timezone),
            shiftOf(r.site),
            {
              timezone: r.site.timezone,
              now,
              authorization: authOf.get(dayKey(r.userId, r.workDate)) ?? null,
            },
            {
              commission: commissionOf.get(dayKey(r.userId, r.workDate)) ?? null,
              timezone: r.site.timezone,
              lateToleranceMin: r.site.lateToleranceMin,
            },
          ),
          split: splitOf(r.userId, date),
          checkInAt: r.checkInAt,
          checkOutAt: r.checkOutAt,
        };
      })
      .toSorted(
        (a, b) =>
          a.siteName.localeCompare(b.siteName, 'es') ||
          a.name.localeCompare(b.name, 'es') ||
          a.record.workDate.localeCompare(b.record.workDate),
      );

    const withRecord = new Set(records.map((r) => dayKey(r.userId, r.workDate)));
    const commissionRows: CommissionRowOut[] = data.commissions
      .map((c) => {
        const date = fromDate(c.workDate);
        const shift = shiftOf(c.site);
        return {
          siteId: c.siteId,
          siteName: siteNames.get(c.siteId) ?? c.siteId,
          name: people.get(c.userId)?.name ?? c.userId,
          userId: c.userId,
          timezone: c.site.timezone,
          workDate: date,
          startsAt: c.startsAt,
          endsAt: c.endsAt,
          minutes: commissionMinutes(c, shift ? scheduledEnd(date, shift, c.site.timezone) : null),
          reason: c.reason,
          withRecord: withRecord.has(dayKey(c.userId, c.workDate)),
        };
      })
      .toSorted(
        (a, b) =>
          a.siteName.localeCompare(b.siteName, 'es') ||
          a.name.localeCompare(b.name, 'es') ||
          a.workDate.localeCompare(b.workDate),
      );

    const companyId = this.cls.get('companyId');
    const [companyName, scopeName] = await Promise.all([
      companyId ? this.people.scopeName('company', companyId) : null,
      scope ? this.people.scopeName(scope.type, scope.id) : null,
    ]);
    const title = [
      companyName,
      scope ? `${scope.type === 'site' ? 'Sede' : 'Negocio'} ${scopeName ?? scope.id}` : 'Todas las sedes',
    ]
      .filter(Boolean)
      .join(' · ');
    return { rows, commissionRows, title, companyName, scopeName, records };
  }

  private detail(rows: Row[]): SheetData {
    const header = [
      'Sede',
      'Empleado',
      'Teléfono',
      'Correo',
      'Fecha',
      'Tipo de día',
      'Domingo',
      'Entrada',
      'Salida',
      'Horas',
      'Retardo',
      'Minutos tras la entrada oficial',
      'Entrada tardía (código vencido)',
      'Horas extra autorizadas',
      'Tiempo no autorizado (horas)',
      'Extra dobles (horas)',
      'Extra triples (horas)',
      'Estado',
      'Tipo de salida',
      'Motivo de salida',
      'Entrada registrada por',
      'Salida registrada por',
      'Comentario del líder',
      'Por revisar',
      'Revisado',
      'Corregida',
      'Justificaciones',
      'Comisión',
      'Id de usuario',
    ].map(bold);
    const data: SheetData = [header];
    for (const { record: r, ...row } of rows) {
      const c = r.commission;
      const commission = c
        ? [
            `${wallTime(new Date(c.startsAt), row.timezone)} a ${c.endsAt ? wallTime(new Date(c.endsAt), row.timezone) : 'cierre'}`,
            c.reason,
            r.lateExcused ? 'retardo excusado' : '',
          ]
            .filter(Boolean)
            .join(' · ')
        : '';
      const label = (x: string) => REVIEW_LABEL[x] ?? x;
      const comments = [
        r.checkInComment && `Entrada: ${r.checkInComment}`,
        r.checkOutComment && `Salida: ${r.checkOutComment}`,
      ].filter(Boolean);
      data.push([
        row.siteName,
        row.name,
        row.phone,
        row.email,
        { value: toDate(r.workDate), format: 'dd/mm/yyyy' },
        row.day.holidayName
          ? `${DAY_LABEL[row.day.dayType]}: ${row.day.holidayName}`
          : DAY_LABEL[row.day.dayType],
        row.day.sunday ? 'Sí' : '',
        { value: wallClock(row.checkInAt, row.timezone), format: 'dd/mm/yyyy hh:mm' },
        row.checkOutAt
          ? { value: wallClock(row.checkOutAt, row.timezone), format: 'dd/mm/yyyy hh:mm' }
          : null,
        r.workedMinutes != null ? { value: hours(r.workedMinutes), format: '0.00' } : null,
        r.late ? 'Sí' : '',
        r.lateMinutes,
        r.checkInCodeExpired ? 'Sí' : '',
        r.overtime?.authorizedMinutes != null
          ? { value: hours(r.overtime.authorizedMinutes), format: '0.00' }
          : null,
        r.overtime?.unauthorizedMinutes != null
          ? { value: hours(r.overtime.unauthorizedMinutes), format: '0.00' }
          : null,
        row.split ? { value: hours(row.split.doubleMinutes), format: '0.00' } : null,
        row.split ? { value: hours(row.split.tripleMinutes), format: '0.00' } : null,
        STATUS_LABEL[r.status],
        r.checkOutKind ? KIND_LABEL[r.checkOutKind] : '',
        r.checkOutKind === 'early' ? (r.checkOutReason ?? '') : '',
        SOURCE_LABEL[r.checkInSource],
        r.checkOutSource ? SOURCE_LABEL[r.checkOutSource] : '',
        comments.join(' · '),
        // Lo pendiente; lo ya revisado va aparte, con el comentario del líder (ADR 0015).
        pendingReview(r.reviewReasons, r.reviewedReasons).map(label).join(', '),
        [r.reviewedReasons.map(label).join(', '), r.reviewComment].filter(Boolean).join(' · '),
        r.correctedAt
          ? { value: wallClock(new Date(r.correctedAt), row.timezone), format: 'dd/mm/yyyy hh:mm' }
          : null,
        row.justifications,
        commission,
        r.userId,
      ]);
    }
    return data;
  }

  /** Una fila por persona y sede: días, horas y lo que hay que revisar antes de pagar. */
  private summary(rows: Row[], commissionRows: CommissionRowOut[]): SheetData {
    const header = [
      'Sede',
      'Empleado',
      'Días con jornada',
      'Horas',
      'Salidas anticipadas',
      'Salidas pendientes',
      'Jornadas por revisar',
      'Jornadas con marcado manual',
      'Retardos',
      'Horas extra autorizadas',
      'Tiempo no autorizado (horas)',
      'Extra dobles (horas)',
      'Extra triples (horas)',
      'Días en comisión sin jornada',
      'Domingos trabajados',
      'Descansos trabajados',
      'Festivos trabajados',
      'Id de usuario',
    ].map(bold);
    const data: SheetData = [header];
    for (const p of summarizePeople(rows, commissionRows)) {
      data.push([
        p.siteName,
        p.name,
        p.days,
        { value: hours(p.workedMinutes), format: '0.00' },
        p.earlyExits,
        p.pendingExits,
        p.needsReview,
        p.manual,
        p.late,
        { value: hours(p.authorizedMinutes), format: '0.00' },
        { value: hours(p.unauthorizedMinutes), format: '0.00' },
        { value: hours(p.doubleMinutes), format: '0.00' },
        { value: hours(p.tripleMinutes), format: '0.00' },
        p.commissionOnly,
        p.sundays,
        p.restWorked,
        p.holidaysWorked,
        p.userId,
      ]);
    }
    return data;
  }

  /** Comisiones vigentes del rango (regla 11), con o sin jornada marcada. */
  private commissions(rows: CommissionRowOut[]): SheetData {
    const header = [
      'Sede',
      'Empleado',
      'Fecha',
      'Desde',
      'Hasta',
      'Horas en comisión',
      'Con jornada marcada',
      'Motivo',
      'Id de usuario',
    ].map(bold);
    const data: SheetData = [header];
    for (const c of rows) {
      data.push([
        c.siteName,
        c.name,
        { value: toDate(c.workDate), format: 'dd/mm/yyyy' },
        { value: wallClock(c.startsAt, c.timezone), format: 'dd/mm/yyyy hh:mm' },
        c.endsAt
          ? { value: wallClock(c.endsAt, c.timezone), format: 'dd/mm/yyyy hh:mm' }
          : 'Cierre del turno',
        c.minutes != null ? { value: hours(c.minutes), format: '0.00' } : null,
        c.withRecord ? 'Sí' : 'No',
        c.reason,
        c.userId,
      ]);
    }
    return data;
  }
}

const COMMISSION_WIDTHS = [18, 28, 12, 17, 17, 12, 12, 40, 28];

const DETAIL_WIDTHS = [
  18, 28, 16, 28, 12, 22, 9, 17, 17, 8, 9, 14, 14, 12, 14, 12, 12, 16, 14, 30, 20, 20, 40, 30, 30, 17, 30, 40,
  28,
];
const SUMMARY_WIDTHS = [18, 28, 16, 10, 18, 18, 20, 26, 10, 14, 14, 12, 12, 14, 12, 12, 12, 28];
