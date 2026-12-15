import PdfKit from 'pdfkit';
import type { AttendanceRecord } from './attendance.schemas.js';
import type { DayInfo } from './rules/calendar.js';
import { pendingReview } from './rules/review.js';
import type { OvertimeDay } from './overtime-week.service.js';
import { totalsOf } from './overtime-week.service.js';

/** Una jornada lista para el reporte (la misma fila del Excel). */
export interface ExportRow {
  siteName: string;
  name: string;
  phone: string;
  email: string;
  timezone: string;
  record: AttendanceRecord;
  checkInAt: Date;
  checkOutAt: Date | null;
  day: DayInfo;
  justifications: string;
  /** Dobles y triples del día (null sin horario o sin salida). */
  split: OvertimeDay | null;
}

/** Un día en comisión, con o sin jornada marcada (regla 11). */
export interface ExportCommission {
  siteId: string;
  siteName: string;
  name: string;
  userId: string;
  timezone: string;
  workDate: string;
  startsAt: Date;
  endsAt: Date | null;
  minutes: number | null;
  reason: string;
  withRecord: boolean;
}

/** Totales de una persona en una sede, para la hoja "Resumen" y la primera parte del PDF. */
export interface PersonTotals {
  siteName: string;
  name: string;
  userId: string;
  days: number;
  workedMinutes: number;
  earlyExits: number;
  pendingExits: number;
  needsReview: number;
  manual: number;
  late: number;
  authorizedMinutes: number;
  unauthorizedMinutes: number;
  doubleMinutes: number;
  tripleMinutes: number;
  commissionOnly: number;
  sundays: number;
  restWorked: number;
  holidaysWorked: number;
}

const sum = (recs: AttendanceRecord[], f: (r: AttendanceRecord) => number) =>
  recs.reduce((s, r) => s + f(r), 0);

/** Una persona por sede, en el orden de las filas (sede y nombre). */
export function summarizePeople(
  rows: readonly ExportRow[],
  commissions: readonly ExportCommission[],
): PersonTotals[] {
  const groups = new Map<
    string,
    {
      siteName: string;
      name: string;
      userId: string;
      recs: AttendanceRecord[];
      days: DayInfo[];
      splits: OvertimeDay[];
      commissionOnly: number;
    }
  >();
  const groupOf = (siteName: string, name: string, userId: string) => {
    const key = `${siteName}\u0000${userId}`;
    const g = groups.get(key) ?? {
      siteName,
      name,
      userId,
      recs: [],
      days: [],
      splits: [],
      commissionOnly: 0,
    };
    groups.set(key, g);
    return g;
  };
  for (const row of rows) {
    const g = groupOf(row.siteName, row.name, row.record.userId);
    g.recs.push(row.record);
    g.days.push(row.day);
    if (row.split) g.splits.push(row.split);
  }
  // Regla 11: un día en comisión sin jornada cuenta como trabajado; se ve aparte para nómina.
  for (const c of commissions) if (!c.withRecord) groupOf(c.siteName, c.name, c.userId).commissionOnly++;
  return [...groups.values()].map((g) => {
    const split = totalsOf(g.splits);
    return {
      siteName: g.siteName,
      name: g.name,
      userId: g.userId,
      days: g.recs.length,
      workedMinutes: sum(g.recs, (r) => r.workedMinutes ?? 0),
      earlyExits: g.recs.filter((r) => r.checkOutKind === 'early').length,
      pendingExits: g.recs.filter((r) => r.status === 'pending-exit').length,
      needsReview: g.recs.filter((r) => r.needsReview).length,
      manual: g.recs.filter((r) => r.checkInSource === 'manual' || r.checkOutSource === 'manual').length,
      late: g.recs.filter((r) => r.late).length,
      authorizedMinutes: sum(g.recs, (r) => r.overtime?.authorizedMinutes ?? 0),
      unauthorizedMinutes: sum(g.recs, (r) => r.overtime?.unauthorizedMinutes ?? 0),
      doubleMinutes: split.doubleMinutes,
      tripleMinutes: split.tripleMinutes,
      commissionOnly: g.commissionOnly,
      sundays: g.days.filter((d) => d.sunday).length,
      restWorked: g.days.filter((d) => d.dayType === 'rest').length,
      holidaysWorked: g.days.filter((d) => d.dayType === 'holiday').length,
    };
  });
}

// ---------------------------------------------------------------------------------------------
// PDF (carta horizontal). Solo letras estándar de PDF (Helvetica), que ya traen acentos y ñ.

const MARGIN = 36;
const FONT = 'Helvetica';
const BOLD = 'Helvetica-Bold';
const SIZE = 7.5;
const ROW_H = 13;
const GRAY = '#e8e8e8';
const MUTED = '#555555';
const DAY_LABEL = { ordinary: 'Ordinario', sunday: 'Domingo', rest: 'Descanso', holiday: 'Festivo' } as const;
const STATUS_LABEL = { open: 'Abierta', 'pending-exit': 'Sin salida', closed: 'Cerrada' } as const;

/** Horas con dos decimales, como en el Excel ("7.50"). */
const h = (minutes: number) => (minutes / 60).toFixed(2);
const hm = (d: Date, timeZone: string) =>
  new Intl.DateTimeFormat('es-MX', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(
    d,
  );
const dmy = (date: string) => `${date.slice(8, 10)}/${date.slice(5, 7)}/${date.slice(0, 4)}`;

interface Column {
  title: string;
  width: number;
  align?: 'left' | 'right' | 'center';
}

export interface PdfReport {
  /** Compañía y alcance ("Acme · Sede Guadalajara"). */
  title: string;
  from: string;
  to: string;
  generatedAt: Date;
  people: readonly PersonTotals[];
  rows: readonly ExportRow[];
  /** Zona para la hora de generación. */
  timeZone?: string;
}

/** Arma el PDF y lo devuelve completo en memoria (el rango ya está topado a 62 días). */
export function renderPdf(report: PdfReport): Promise<Buffer> {
  const doc = new PdfKit({
    size: 'LETTER',
    layout: 'landscape',
    margins: { top: MARGIN, bottom: MARGIN, left: MARGIN, right: MARGIN },
    bufferPages: true,
    info: {
      Title: `Tempora: asistencia ${report.from} a ${report.to}`,
      Author: 'Tempora',
      Creator: 'Tempora',
    },
  });
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  const width = doc.page.width - 2 * MARGIN;
  const bottom = () => doc.page.height - MARGIN - 18; // deja lugar al pie de página
  let y = MARGIN;

  const text = (
    s: string,
    x: number,
    at: number,
    w: number,
    opts: { bold?: boolean; size?: number; align?: Column['align']; color?: string; lines?: number } = {},
  ) => {
    const size = opts.size ?? SIZE;
    doc
      .font(opts.bold ? BOLD : FONT)
      .fontSize(size)
      .fillColor(opts.color ?? 'black')
      .text(s, x, at, {
        width: w,
        align: opts.align ?? 'left',
        lineBreak: (opts.lines ?? 1) > 1,
        ellipsis: true,
        height: (opts.lines ?? 1) * (size + 2),
      });
  };
  const newPage = () => {
    doc.addPage();
    y = MARGIN;
  };
  const ensure = (needed: number) => {
    if (y + needed > bottom()) newPage();
  };
  /** Encabezado de tabla; `lines` renglones para que los títulos largos no se corten. */
  let lines = 1;
  const header = (cols: readonly Column[]) => {
    const height = lines * 9 + 6;
    doc.rect(MARGIN, y, width, height).fill(GRAY);
    let x = MARGIN;
    for (const c of cols) {
      text(c.title, x + 2, y + 3, c.width - 4, { bold: true, align: c.align, lines, size: 7 });
      x += c.width;
    }
    y += height;
  };
  const row = (cols: readonly Column[], cells: readonly string[]) => {
    if (y + ROW_H > bottom()) {
      newPage();
      header(cols);
    }
    let x = MARGIN;
    cells.forEach((cell, i) => {
      const c = cols[i]!;
      text(cell, x + 2, y + 3, c.width - 4, { align: c.align });
      x += c.width;
    });
    doc
      .moveTo(MARGIN, y + ROW_H)
      .lineTo(MARGIN + width, y + ROW_H)
      .lineWidth(0.3)
      .strokeColor('#cccccc')
      .stroke();
    y += ROW_H;
  };
  /** Ajusta los anchos para llenar la página. */
  const fit = (cols: Column[]): Column[] => {
    const total = cols.reduce((s, c) => s + c.width, 0);
    return cols.map((c) => ({ ...c, width: (c.width * width) / total }));
  };

  // Encabezado.
  text('Tempora · Asistencia para nómina', MARGIN, y, width, { bold: true, size: 14 });
  y += 20;
  text(report.title, MARGIN, y, width, { size: 10 });
  y += 14;
  const tz = report.timeZone ?? 'America/Mexico_City';
  const generated = `${dmy(new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(report.generatedAt))} ${hm(report.generatedAt, tz)}`;
  text(
    `Del ${dmy(report.from)} al ${dmy(report.to)} · Generado el ${generated} · Solo horas, no dinero (regla 17)`,
    MARGIN,
    y,
    width,
    {
      color: MUTED,
    },
  );
  y += 22;

  // Resumen.
  text('Resumen por persona', MARGIN, y, width, { bold: true, size: 11 });
  y += 16;
  const R = 'right' as const;
  const n = (title: string): Column => ({ title, width: 44, align: R });
  const summaryCols = fit([
    { title: 'Sede', width: 50 },
    { title: 'Empleado', width: 64 },
    n('Días'),
    n('Horas'),
    n('Retardos'),
    n('Salidas antes de hora'),
    n('Sin salida'),
    n('Por revisar'),
    n('Marcado manual'),
    n('Extra autorizada'),
    n('Extra no autorizada'),
    n('Dobles'),
    n('Triples'),
    n('Comisión sin jornada'),
    n('Domingos trabajados'),
    n('Días de descanso trabajados'),
    n('Festivos trabajados'),
  ]);
  lines = 3;
  header(summaryCols);
  if (report.people.length === 0) {
    text('Sin jornadas en el rango.', MARGIN + 2, y + 3, width - 4, { color: MUTED });
    y += ROW_H;
  }
  for (const p of report.people) {
    row(summaryCols, [
      p.siteName,
      p.name || p.userId,
      String(p.days),
      h(p.workedMinutes),
      String(p.late),
      String(p.earlyExits),
      String(p.pendingExits),
      String(p.needsReview),
      String(p.manual),
      h(p.authorizedMinutes),
      h(p.unauthorizedMinutes),
      h(p.doubleMinutes),
      h(p.tripleMinutes),
      String(p.commissionOnly),
      String(p.sundays),
      String(p.restWorked),
      String(p.holidaysWorked),
    ]);
  }

  // Detalle por persona, con lugar para firmar.
  const detailCols = fit([
    { title: 'Fecha', width: 46 },
    { title: 'Día', width: 70 },
    { title: 'Entrada', width: 34, align: 'center' },
    { title: 'Salida', width: 34, align: 'center' },
    { title: 'Horas', width: 32, align: R },
    { title: 'Retardo', width: 36, align: R },
    { title: 'Dobles', width: 30, align: R },
    { title: 'Triples', width: 30, align: R },
    { title: 'Estado', width: 42 },
    { title: 'Notas', width: 260 },
  ]);
  const people = new Map<string, ExportRow[]>();
  for (const r of report.rows) {
    const key = `${r.siteName}\u0000${r.record.userId}`;
    people.set(key, [...(people.get(key) ?? []), r]);
  }
  for (const rows of people.values()) {
    const first = rows[0]!;
    newPage();
    text(`${first.name || first.record.userId} · ${first.siteName}`, MARGIN, y, width, {
      bold: true,
      size: 11,
    });
    y += 15;
    text([first.phone, first.email].filter(Boolean).join(' · ') || first.record.userId, MARGIN, y, width, {
      color: MUTED,
    });
    y += 14;
    lines = 1;
    header(detailCols);
    for (const r of rows) {
      const rec = r.record;
      const notes = [
        rec.checkOutKind === 'early' ? `Salida anticipada: ${rec.checkOutReason ?? ''}` : '',
        r.justifications ? `Justificación: ${r.justifications}` : '',
        rec.commission
          ? `Comisión: ${rec.commission.reason}${rec.lateExcused ? ' (retardo excusado)' : ''}`
          : '',
        pendingReview(rec.reviewReasons, rec.reviewedReasons).length ? 'Por revisar' : '',
        rec.checkInSource === 'manual' || rec.checkOutSource === 'manual' ? 'Marcado por el líder' : '',
        rec.correctedAt ? 'Corregida' : '',
      ].filter(Boolean);
      row(detailCols, [
        dmy(rec.workDate),
        r.day.holidayName ? `Festivo: ${r.day.holidayName}` : DAY_LABEL[r.day.dayType],
        hm(r.checkInAt, r.timezone),
        r.checkOutAt ? hm(r.checkOutAt, r.timezone) : '',
        rec.workedMinutes != null ? h(rec.workedMinutes) : '',
        rec.late ? `${rec.lateMinutes ?? ''} min` : '',
        r.split ? h(r.split.doubleMinutes) : '',
        r.split ? h(r.split.tripleMinutes) : '',
        STATUS_LABEL[rec.status],
        notes.join(' · '),
      ]);
    }
    const t = summarizePeople(rows, [])[0]!;
    ensure(60);
    y += 6;
    text(
      `Total: ${t.days} ${t.days === 1 ? 'día' : 'días'}, ${h(t.workedMinutes)} horas, ${t.late} ${t.late === 1 ? 'retardo' : 'retardos'}, ${h(t.doubleMinutes)} h dobles, ${h(t.tripleMinutes)} h triples`,
      MARGIN,
      y,
      width,
      { bold: true },
    );
    y += 34;
    doc
      .moveTo(MARGIN, y)
      .lineTo(MARGIN + 220, y)
      .lineWidth(0.5)
      .strokeColor('black')
      .stroke();
    doc
      .moveTo(MARGIN + 300, y)
      .lineTo(MARGIN + 520, y)
      .stroke();
    y += 4;
    text('Firma del trabajador', MARGIN, y, 220, { color: MUTED });
    text('Firma de quien revisa', MARGIN + 300, y, 220, { color: MUTED });
  }

  // Pie: página n de m.
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    doc.page.margins.bottom = 0; // escribir en el margen no abre otra página
    text(`Página ${i + 1} de ${range.count}`, MARGIN, doc.page.height - MARGIN, width, {
      color: MUTED,
      align: 'right',
    });
  }
  doc.end();
  return done;
}
