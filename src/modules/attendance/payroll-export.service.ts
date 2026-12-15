import { Inject, Injectable } from '@nestjs/common';
import writeXlsxFile, { type Cell, type SheetData } from 'write-excel-file/node';
import { AUTH, type AuthService } from '../../auth/auth.js';
import { Clock } from '../../common/clock.js';
import { TenantDb } from '../../database/tenant-db.service.js';
import { fromDate, toDate } from './attendance.records.js';
import { type ExportScope, ExportService } from './export.service.js';
import { PeopleDirectory } from './people.js';
import { dayInfo } from './rules/calendar.js';
import {
  captureText,
  type Incidence,
  INCIDENCE_LABEL,
  INCIDENCE_TYPES,
  INCIDENCE_UNIT,
  incidencesOf,
  type IncidenceType,
  type PayrollCodes,
  payrollCodesOf,
  type PersonDay,
  totalsOf,
} from './rules/payroll-incidences.js';
import { pendingReview } from './rules/review.js';
import { addDays, localDate } from './rules/workday.js';

export type PayrollSystem = 'contpaqi' | 'noi';

const bold = (value: string): Cell => ({ value, fontWeight: 'bold' });
const key = (userId: string, date: string) => `${userId}|${date}`;

/** Una persona del archivo con sus incidencias del periodo. */
export interface PayrollPerson {
  userId: string;
  name: string;
  code: string | null;
  /** Su sede de hoy (donde cuentan sus faltas); null si solo tiene jornadas en el periodo. */
  siteId: string | null;
  siteName: string;
  incidences: Incidence[];
}

/** Qué falta: número de empleado, justificaciones sin decidir, jornadas sin salida o por revisar. */
export type PayrollWarningKind = 'no-code' | 'pending-justification' | 'open-record' | 'review';

/** Lo que conviene revisar antes de importar. */
export interface PayrollWarning {
  kind: PayrollWarningKind;
  name: string;
  siteName: string;
  /** Los días a los que se refiere ("YYYY-MM-DD"); vacío si es de la persona. */
  dates: string[];
  text: string;
}

/** Lo que hay en el periodo antes de descargar: personas, jornadas, incidencias sumadas y qué revisar. */
export interface PayrollPreview {
  from: string;
  to: string;
  people: number;
  records: number;
  totals: Record<IncidenceType, number>;
  warnings: Omit<PayrollWarning, 'text'>[];
}

/**
 * Archivo de incidencias para el sistema de nómina (ADR 0032): CONTPAQi Nóminas o Aspel NOI. Junta las
 * jornadas del periodo (las mismas del Excel de asistencia), las faltas de quienes están en las sedes, las
 * comisiones y las justificaciones, y escribe cada incidencia con el número de empleado y la clave que la
 * compañía usa en su sistema. Solo días y horas, nunca dinero (regla 17).
 */
@Injectable()
export class PayrollExportService {
  constructor(
    private readonly exports: ExportService,
    private readonly db: TenantDb,
    private readonly people: PeopleDirectory,
    private readonly clock: Clock,
    @Inject(AUTH) private readonly auth: AuthService,
  ) {}

  async file(system: PayrollSystem, from: string, to: string) {
    const { people, warnings, codes, title } = await this.incidences(from, to, system);
    const sheets =
      system === 'contpaqi'
        ? contpaqiSheets(people, warnings, codes, from, to, title)
        : noiSheets(people, warnings, codes, from, to, title);
    const buffer = await writeXlsxFile(sheets).toBuffer();
    return {
      buffer,
      fileName: `tempora-${system}-${from}-a-${to}.xlsx`,
      rows: people.reduce((n, p) => n + p.incidences.length, 0),
    };
  }

  /**
   * El resumen del periodo, sin archivo y sin dejar rastro en la auditoría (no sale ningún archivo): lo mismo
   * que llevan los archivos de nómina, sumado, y lo que falta antes de importar.
   */
  async preview(from: string, to: string): Promise<PayrollPreview> {
    const { people, warnings, records } = await this.incidences(from, to);
    const sums = totalsOf(people.flatMap((p) => p.incidences));
    const total = (t: IncidenceType) => sums.get(t) ?? 0;
    const totals: Record<IncidenceType, number> = {
      absence: total('absence'),
      justifiedAbsence: total('justifiedAbsence'),
      late: total('late'),
      overtimeDouble: total('overtimeDouble'),
      overtimeTriple: total('overtimeTriple'),
      sundayPremium: total('sundayPremium'),
      restWorked: total('restWorked'),
      holidayWorked: total('holidayWorked'),
    };
    return {
      from,
      to,
      people: people.length,
      records,
      totals,
      warnings: warnings.map(({ kind, name, siteName, dates }) => ({ kind, name, siteName, dates })),
    };
  }

  /** Las incidencias del periodo por persona, en el alcance de la ruta. */
  async incidences(from: string, to: string, audit?: PayrollSystem) {
    const scope = this.exports.routeScope();
    const now = this.clock.now();
    const g = await this.exports.gather(from, to, { scope, audit });
    const sites = await this.sitesIn(scope);

    // Quienes están hoy en las sedes del alcance (para contar sus faltas) y quienes tienen jornadas.
    const home = new Map<string, (typeof sites)[number]>();
    for (const s of sites) {
      for (const p of await this.people.siteRoster(s.id, now)) if (!home.has(p.userId)) home.set(p.userId, s);
    }
    const userIds = [...new Set([...home.keys(), ...g.records.map((r) => r.userId)])];
    const started = new Map(
      await Promise.all([...home].map(async ([u, s]) => [u, await this.people.startedAt(u, s.id)] as const)),
    );

    const data = await this.db.run(async (tx, companyId) => {
      const range = { gte: toDate(from), lte: toDate(to) };
      const users = { in: userIds };
      const [anyRecord, commissions, justifications, holidays, crews, profiles, settings] = await Promise.all(
        [
          tx.attendanceRecord.findMany({
            where: { companyId, userId: users, workDate: range },
            select: { userId: true, workDate: true },
          }),
          tx.commission.findMany({
            where: { companyId, userId: users, workDate: range, cancelledAt: null },
            select: { userId: true, workDate: true },
          }),
          tx.justification.findMany({
            where: { companyId, userId: users, workDate: range },
            select: { userId: true, workDate: true, kind: true, status: true },
          }),
          tx.holiday.findMany({ where: { companyId, date: range } }),
          tx.crewMember.findMany({
            where: { companyId, userId: users },
            include: { crew: { select: { restDays: true } } },
          }),
          tx.employeeProfile.findMany({
            where: { companyId, userId: users },
            select: { userId: true, payrollCode: true },
          }),
          tx.companySettings.findFirst({ where: { companyId } }),
        ],
      );
      return { anyRecord, commissions, justifications, holidays, crews, profiles, settings };
    });

    const codes = payrollCodesOf(data.settings?.payrollCodes);
    const codeOf = new Map(data.profiles.map((p) => [p.userId, p.payrollCode]));
    const worked = new Set(data.anyRecord.map((r) => key(r.userId, fromDate(r.workDate))));
    const commission = new Set(data.commissions.map((c) => key(c.userId, fromDate(c.workDate))));
    const justOf = new Map<string, { kind: string; status: string }[]>();
    for (const j of data.justifications) {
      const k = key(j.userId, fromDate(j.workDate));
      justOf.set(k, [...(justOf.get(k) ?? []), { kind: j.kind, status: j.status }]);
    }
    const crewRest = new Map(data.crews.map((m) => [`${m.siteId}|${m.userId}`, m.crew.restDays]));
    const holidayName = (siteId: string, date: string) =>
      data.holidays.find((h) => h.siteId === siteId && fromDate(h.date) === date)?.name ??
      data.holidays.find((h) => h.siteId === null && fromDate(h.date) === date)?.name ??
      null;
    const rowOf = new Map(g.rows.map((r) => [key(r.record.userId, r.record.workDate), r]));
    const names = await this.people.people(userIds);
    const siteNames = await this.people.siteNames(sites.map((s) => s.id));

    const people: PayrollPerson[] = [];
    const warnings: PayrollWarning[] = [];
    for (const userId of userIds) {
      const site = home.get(userId);
      const anyRow = g.rows.find((r) => r.record.userId === userId);
      const name = names.get(userId)?.name || anyRow?.name || userId;
      const siteName = site ? (siteNames.get(site.id) ?? site.id) : (anyRow?.siteName ?? '');
      const today = site
        ? localDate(now, site.timezone)
        : localDate(now, anyRow?.timezone ?? 'America/Mexico_City');
      const since = started.get(userId);
      const days: PersonDay[] = [];
      for (let d = from; d <= to; d = addDays(d, 1)) {
        const k = key(userId, d);
        const row = rowOf.get(k);
        const notCounted = d >= today || !site || (since ? d < localDate(since, site.timezone) : false);
        days.push({
          date: d,
          day: row
            ? row.day
            : dayInfo(
                d,
                (site && crewRest.get(`${site.id}|${userId}`)) ?? site?.restDays ?? [0],
                site ? holidayName(site.id, d) : null,
              ),
          notCounted,
          // Una jornada en una sede fuera del alcance cuenta como asistencia, sin incidencias aquí.
          record: row
            ? {
                late: row.record.late,
                doubleMinutes: row.split?.doubleMinutes ?? 0,
                tripleMinutes: row.split?.tripleMinutes ?? 0,
              }
            : worked.has(k)
              ? { late: false, doubleMinutes: 0, tripleMinutes: 0 }
              : null,
          commission: commission.has(k),
          justifications: justOf.get(k) ?? [],
        });
      }
      const code = codeOf.get(userId) ?? null;
      const incidences = incidencesOf(days);
      people.push({ userId, name, code, siteId: site?.id ?? null, siteName, incidences });
      if (!code && incidences.length > 0) {
        warnings.push({
          kind: 'no-code',
          name,
          siteName,
          dates: [],
          text: 'No tiene número de empleado en nómina: captúralo en su ficha.',
        });
      }
      const pending = [...justOf.entries()]
        .filter(
          ([k, js]) =>
            k.startsWith(`${userId}|`) && js.some((j) => j.status === 'pending' || j.status === 'disputed'),
        )
        .map(([k]) => k.split('|')[1]!);
      if (pending.length > 0) {
        warnings.push({
          kind: 'pending-justification',
          name,
          siteName,
          dates: pending.toSorted(),
          text: `Justificaciones sin decidir (${pending.toSorted().join(', ')}): cuentan como falta o retardo hasta que se aprueben.`,
        });
      }
    }
    for (const r of g.rows) {
      const p = pendingReview(r.record.reviewReasons, r.record.reviewedReasons);
      // La jornada de hoy aún puede cerrarse: no se avisa.
      if (r.record.status !== 'closed' && r.record.workDate < localDate(now, r.timezone)) {
        warnings.push({
          kind: 'open-record',
          name: r.name,
          siteName: r.siteName,
          dates: [r.record.workDate],
          text: `Jornada del ${r.record.workDate} sin salida.`,
        });
      } else if (p.length > 0) {
        warnings.push({
          kind: 'review',
          name: r.name,
          siteName: r.siteName,
          dates: [r.record.workDate],
          text: `Jornada del ${r.record.workDate} por revisar.`,
        });
      }
    }
    people.sort((a, b) => a.siteName.localeCompare(b.siteName, 'es') || a.name.localeCompare(b.name, 'es'));
    warnings.sort((a, b) => a.siteName.localeCompare(b.siteName, 'es') || a.name.localeCompare(b.name, 'es'));
    return {
      people,
      warnings,
      codes,
      title: g.title,
      records: g.rows.length,
      rows: g.rows,
      commissionRows: g.commissionRows,
    };
  }

  /** Sedes configuradas del alcance que siguen vivas en Axeda. */
  private async sitesIn(scope: ExportScope | null) {
    const configured = await this.db.run((tx) =>
      tx.site.findMany({
        where:
          scope?.type === 'site'
            ? { id: scope.id }
            : scope?.type === 'business'
              ? { businessId: scope.id }
              : {},
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      }),
    );
    if (configured.length === 0) return [];
    const { rows } = await this.auth.pool.query<{ id: string }>(
      `SELECT id FROM "axedaSite" WHERE id = ANY($1) AND "deletedAt" IS NULL`,
      [configured.map((s) => s.id)],
    );
    const alive = new Set(rows.map((r) => r.id));
    return configured.filter((s) => alive.has(s.id));
  }
}

const TOTAL_WIDTHS = [16, 28, 18, ...INCIDENCE_TYPES.map(() => 16)].map((width) => ({ width }));
const label = (t: IncidenceType, codes: PayrollCodes) => `${INCIDENCE_LABEL[t]} (${codes[t]})`;
const unit = (t: IncidenceType) => (INCIDENCE_UNIT[t] === 'hours' ? 'horas' : 'días');
const valueCell = (t: IncidenceType, v: number): Cell =>
  INCIDENCE_UNIT[t] === 'hours' ? { value: v, format: '0.00' } : { value: v };

function header(title: string, from: string, to: string, system: string): SheetData {
  return [[bold(`${system} · ${title} · del ${from} al ${to}`)], []];
}

function totalsSheet(people: PayrollPerson[], codes: PayrollCodes): SheetData {
  const data: SheetData = [
    [
      bold('Número de empleado'),
      bold('Empleado'),
      bold('Sede'),
      ...INCIDENCE_TYPES.map((t) => bold(label(t, codes))),
    ],
  ];
  for (const p of people) {
    const totals = totalsOf(p.incidences);
    data.push([
      p.code ?? '',
      p.name,
      p.siteName,
      ...INCIDENCE_TYPES.map((t) => (totals.has(t) ? valueCell(t, totals.get(t)!) : null)),
    ]);
  }
  return data;
}

function warningsSheet(warnings: PayrollWarning[]): SheetData {
  const data: SheetData = [[bold('Empleado'), bold('Sede'), bold('Qué revisar antes de importar')]];
  for (const w of warnings) data.push([w.name, w.siteName, w.text]);
  if (warnings.length === 0) data.push(['', '', 'Nada pendiente.']);
  return data;
}

function codesSheet(codes: PayrollCodes, steps: string[]): SheetData {
  const data: SheetData = [[bold('Incidencia'), bold('Clave'), bold('Unidad')]];
  for (const t of INCIDENCE_TYPES) data.push([INCIDENCE_LABEL[t], codes[t], unit(t)]);
  data.push([], [bold('Cómo usar este archivo')]);
  for (const s of steps) data.push([s]);
  return data;
}

/**
 * CONTPAQi Nóminas: la hoja de días y horas lleva una fila por incidencia y día con el número de empleado, la
 * fecha y la captura ("1FINJ", "2.5HE2") que va en la hoja de Excel de CONTPAQi (pestaña ExportarDYH).
 */
export function contpaqiSheets(
  people: PayrollPerson[],
  warnings: PayrollWarning[],
  codes: PayrollCodes,
  from: string,
  to: string,
  title: string,
) {
  const dyh: SheetData = [
    [
      bold('Código Empleado'),
      bold('Empleado'),
      bold('Fecha'),
      bold('Valor'),
      bold('Abreviatura'),
      bold('Captura'),
      bold('Incidencia'),
      bold('Sede'),
    ],
  ];
  for (const p of people) {
    for (const i of p.incidences) {
      dyh.push([
        p.code ?? '',
        p.name,
        { value: toDate(i.date), format: 'dd/mm/yyyy' },
        valueCell(i.type, i.value),
        codes[i.type],
        captureText(i.value, codes[i.type]),
        INCIDENCE_LABEL[i.type],
        p.siteName,
      ]);
    }
  }
  return [
    {
      sheet: 'Días y horas',
      data: dyh,
      columns: [16, 28, 12, 8, 12, 12, 30, 18].map((width) => ({ width })),
    },
    {
      sheet: 'Totales',
      data: [...header(title, from, to, 'CONTPAQi Nóminas'), ...totalsSheet(people, codes)],
      columns: TOTAL_WIDTHS,
    },
    { sheet: 'Revisar', data: warningsSheet(warnings), columns: [28, 18, 80].map((width) => ({ width })) },
    {
      sheet: 'Claves',
      data: codesSheet(codes, [
        '1. Revisa la hoja "Revisar": sin número de empleado, la fila no se puede importar.',
        '2. Las abreviaturas deben existir en CONTPAQi como tipos de incidencia (Catálogos > Tipos de incidencia). Cámbialas en Tempora, en Reportes > Claves de nómina.',
        '3. En la prenómina, abre la hoja de Excel de CONTPAQi Nóminas, elige tipo de periodo, ejercicio y periodo, y en la pestaña ExportarDYH copia código de empleado, día y captura.',
        '4. Si un día cae en inhábil, CONTPAQi pide capturarlo en el siguiente día hábil.',
      ]),
      columns: [40, 14, 10].map((width) => ({ width })),
    },
  ];
}

/**
 * Aspel NOI: movimientos por persona y concepto (cantidad del periodo) y faltas por día, en columnas que el
 * asistente de importación de NOI asocia a sus campos ("Crear nueva definición", primera fila con nombres).
 */
export function noiSheets(
  people: PayrollPerson[],
  warnings: PayrollWarning[],
  codes: PayrollCodes,
  from: string,
  to: string,
  title: string,
) {
  const movements: SheetData = [
    [
      bold('NumTrabajador'),
      bold('Clave'),
      bold('Cantidad'),
      bold('Unidad'),
      bold('Nombre'),
      bold('Concepto'),
      bold('Sede'),
    ],
  ];
  const absences: SheetData = [
    [
      bold('NumTrabajador'),
      bold('Fecha'),
      bold('Dias'),
      bold('Clave'),
      bold('Tipo'),
      bold('Nombre'),
      bold('Sede'),
    ],
  ];
  for (const p of people) {
    const totals = totalsOf(p.incidences);
    for (const t of INCIDENCE_TYPES) {
      if (t === 'absence' || t === 'justifiedAbsence' || !totals.has(t)) continue;
      movements.push([
        p.code ?? '',
        codes[t],
        valueCell(t, totals.get(t)!),
        unit(t),
        p.name,
        INCIDENCE_LABEL[t],
        p.siteName,
      ]);
    }
    for (const i of p.incidences) {
      if (i.type !== 'absence' && i.type !== 'justifiedAbsence') continue;
      absences.push([
        p.code ?? '',
        { value: toDate(i.date), format: 'dd/mm/yyyy' },
        i.value,
        codes[i.type],
        INCIDENCE_LABEL[i.type],
        p.name,
        p.siteName,
      ]);
    }
  }
  return [
    {
      sheet: 'Movimientos',
      data: movements,
      columns: [14, 10, 10, 8, 28, 34, 18].map((width) => ({ width })),
    },
    { sheet: 'Faltas', data: absences, columns: [14, 12, 6, 10, 22, 28, 18].map((width) => ({ width })) },
    {
      sheet: 'Totales',
      data: [...header(title, from, to, 'Aspel NOI'), ...totalsSheet(people, codes)],
      columns: TOTAL_WIDTHS,
    },
    { sheet: 'Revisar', data: warningsSheet(warnings), columns: [28, 18, 80].map((width) => ({ width })) },
    {
      sheet: 'Claves',
      data: codesSheet(codes, [
        '1. Revisa la hoja "Revisar": sin número de empleado, la fila no se puede importar.',
        '2. Las claves deben ser las de tus conceptos de NOI (percepciones) y tus tipos de falta. Cámbialas en Tempora, en Reportes > Claves de nómina.',
        '3. En NOI, importa la hoja "Movimientos" a los movimientos de la nómina del periodo y la hoja "Faltas" a las faltas: elige Libro de Excel, la hoja, "La primera fila son nombres de campo" y asocia cada columna con su campo.',
        '4. Guarda la definición de importación para usarla cada periodo.',
      ]),
      columns: [40, 14, 10].map((width) => ({ width })),
    },
  ];
}
