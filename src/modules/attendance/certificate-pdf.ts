import PdfKit from 'pdfkit';
import type { ExportRow, PersonTotals } from './export-pdf.js';
import { type ChangeEntry, dmy, markTime, originLabel, stamp } from './rules/certificate.js';

/**
 * PDF de la constancia del registro de jornada (ADR 0030): lo que se le entrega a un inspector o al
 * propio trabajador. Carta horizontal, letras estándar de PDF (traen acentos y ñ). El folio va en cada
 * página; la huella SHA-256 del archivo queda en la base con ese folio.
 */

/** Una jornada de la constancia: la fila del Excel más el nombre de quien marcó a mano. */
export type CertificateRow = ExportRow & {
  checkInByName: string | null;
  checkOutByName: string | null;
  /** Una corrección cambió la hora de la entrada o de la salida (la original está en la bitácora). */
  checkInCorrected: boolean;
  checkOutCorrected: boolean;
};

export interface CertificateJustification {
  workDate: string;
  kind: string;
  reason: string;
  submittedBy: string;
  submittedAt: Date;
  status: string;
  /** "Aprobó Ana López el 03/12/2026 10:00: comentario". */
  resolution: string;
  dispute: string;
  arbitration: string;
}

export interface CertificateOvertime {
  workDate: string;
  siteName: string;
  /** "Hasta 20:00" o "Jornada abierta, cerró ... a las 21:15". */
  until: string;
  reason: string;
  authorizedBy: string;
  authorizedAt: Date;
}

export interface CertificateConformity {
  folio: string;
  from: string;
  to: string;
  agrees: boolean;
  comment: string | null;
  respondedAt: Date;
  /** Cambios a sus jornadas después de responder, en los días que cubre. */
  changedAfter: number;
}

export interface CertificatePerson {
  userId: string;
  name: string;
  phone: string;
  email: string;
  /** Aceptación del acuerdo vigente; si no, la última de una versión anterior. */
  agreement: { version: string; acceptedAt: Date; ip: string | null; current: boolean } | null;
  rows: readonly CertificateRow[];
  totals: PersonTotals | null;
  changes: readonly ChangeEntry[];
  justifications: readonly CertificateJustification[];
  overtime: readonly CertificateOvertime[];
  conformities: readonly CertificateConformity[];
}

export interface CertificateReport {
  folio: string;
  companyName: string;
  /** "Sede Guadalajara", "Negocio Norte", "Todas las sedes" o "Pedida por el trabajador". */
  scopeLabel: string;
  from: string;
  to: string;
  issuedAt: Date;
  issuedBy: string;
  agreementVersion: string;
  people: readonly CertificatePerson[];
  /** Zona para las horas de emisión y de cambios (la de cada jornada va en su fila). */
  timeZone: string;
}

const MARGIN = 36;
const FONT = 'Helvetica';
const BOLD = 'Helvetica-Bold';
const OBLIQUE = 'Helvetica-Oblique';
const SIZE = 7.5;
const LINE = SIZE + 2;
const GRAY = '#e8e8e8';
const MUTED = '#555555';
const DAY_LABEL = { ordinary: 'Ordinario', sunday: 'Domingo', rest: 'Descanso', holiday: 'Festivo' } as const;

/** Horas con dos decimales ("7.50"). */
const h = (minutes: number) => (minutes / 60).toFixed(2);

interface Column {
  title: string;
  width: number;
  align?: 'left' | 'right' | 'center';
}

/** Arma el PDF completo en memoria (el rango ya viene topado a 62 días). */
export function renderCertificate(report: CertificateReport): Promise<Buffer> {
  const doc = new PdfKit({
    size: 'LETTER',
    layout: 'landscape',
    margins: { top: MARGIN, bottom: MARGIN, left: MARGIN, right: MARGIN },
    bufferPages: true,
    info: {
      Title: `Constancia del registro de jornada ${report.folio}`,
      Subject: `Del ${report.from} al ${report.to}`,
      Author: 'Tempora',
      Creator: 'Tempora',
      Keywords: report.folio,
    },
  });
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  const width = doc.page.width - 2 * MARGIN;
  const bottom = () => doc.page.height - MARGIN - 18;
  const tz = report.timeZone;
  let y = MARGIN;

  type TextOpts = {
    bold?: boolean;
    italic?: boolean;
    size?: number;
    align?: Column['align'];
    color?: string;
  };
  const font = (o: TextOpts) => doc.font(o.bold ? BOLD : o.italic ? OBLIQUE : FONT).fontSize(o.size ?? SIZE);
  /** Texto en una línea (con puntos suspensivos si no cabe). */
  const line = (s: string, x: number, at: number, w: number, o: TextOpts = {}) => {
    font(o)
      .fillColor(o.color ?? 'black')
      .text(s, x, at, { width: w, align: o.align ?? 'left', lineBreak: false, ellipsis: true });
  };
  /** Párrafo que se parte en renglones; devuelve su alto. */
  const para = (s: string, o: TextOpts = {}) => {
    font(o);
    const height = doc.heightOfString(s, { width });
    ensure(height + 4);
    doc.fillColor(o.color ?? 'black').text(s, MARGIN, y, { width, align: o.align ?? 'left' });
    y += height + 4;
  };
  const newPage = () => {
    doc.addPage();
    y = MARGIN;
  };
  const ensure = (needed: number) => {
    if (y + needed > bottom()) newPage();
  };
  const fit = (cols: Column[]): Column[] => {
    const total = cols.reduce((s, c) => s + c.width, 0);
    return cols.map((c) => ({ ...c, width: (c.width * width) / total }));
  };
  const header = (cols: readonly Column[]) => {
    font({ bold: true, size: 7 });
    const height = Math.max(...cols.map((c) => doc.heightOfString(c.title, { width: c.width - 4 }))) + 6;
    ensure(height + LINE + 6);
    doc.rect(MARGIN, y, width, height).fill(GRAY);
    let x = MARGIN;
    for (const c of cols) {
      font({ bold: true, size: 7 })
        .fillColor('black')
        .text(c.title, x + 2, y + 3, { width: c.width - 4, align: c.align ?? 'left' });
      x += c.width;
    }
    y += height;
  };
  /** Fila con celdas que se parten en renglones (hasta 6); repite el encabezado al pasar de página. */
  const row = (cols: readonly Column[], cells: readonly string[]) => {
    font({});
    const height =
      Math.min(
        6 * LINE,
        Math.max(LINE, ...cells.map((s, i) => doc.heightOfString(s || ' ', { width: cols[i]!.width - 4 }))),
      ) + 5;
    if (y + height > bottom()) {
      newPage();
      header(cols);
    }
    let x = MARGIN;
    cells.forEach((cell, i) => {
      const c = cols[i]!;
      font({})
        .fillColor('black')
        .text(cell, x + 2, y + 3, {
          width: c.width - 4,
          height: height - 4,
          align: c.align ?? 'left',
          ellipsis: true,
        });
      x += c.width;
    });
    doc
      .moveTo(MARGIN, y + height)
      .lineTo(MARGIN + width, y + height)
      .lineWidth(0.3)
      .strokeColor('#cccccc')
      .stroke();
    y += height;
  };
  const section = (title: string) => {
    ensure(40);
    y += 8;
    line(title, MARGIN, y, width, { bold: true, size: 10 });
    y += 15;
  };
  const empty = (s: string) => {
    line(s, MARGIN + 2, y + 2, width - 4, { color: MUTED, italic: true });
    y += LINE + 4;
  };

  // ------------------------------------------------------------------------------------------------
  // Portada: quién, qué periodo, folio, base legal y cómo leer el registro.

  line('Constancia del registro electrónico de jornada', MARGIN, y, width, { bold: true, size: 15 });
  y += 22;
  line(`Folio ${report.folio}`, MARGIN, y, width, { bold: true, size: 11 });
  y += 16;
  const facts: [string, string][] = [
    ['Patrón', report.companyName],
    ['Alcance', report.scopeLabel],
    ['Periodo', `Del ${dmy(report.from)} al ${dmy(report.to)}`],
    ['Personas', String(report.people.length)],
    ['Emitida', `${stamp(report.issuedAt, tz)} (hora de ${tz})`],
    ['Pedida por', report.issuedBy],
  ];
  for (const [k, v] of facts) {
    line(k, MARGIN, y, 90, { color: MUTED });
    line(v, MARGIN + 90, y, width - 90);
    y += LINE + 2;
  }
  y += 6;
  para(
    'Registro electrónico de la jornada de cada persona trabajadora conforme al artículo 132, fracción XXXIV, ' +
      'de la Ley Federal del Trabajo. Contiene el inicio y el fin de cada jornada, cómo y quién registró cada ' +
      'marca, las correcciones (con la hora anterior y la nueva, quién y por qué), las horas extra autorizadas, ' +
      'las justificaciones y la aceptación del registro y la conformidad de cada persona.',
  );
  para(
    'Cómo se registra: la persona marca entrada y salida en su teléfono con el código del día de su sede; la ' +
      'hora es la del servidor de Tempora. Sin señal, el teléfono guarda la hora y la envía al volver la ' +
      'conexión; la constancia dice cuándo llegó y si la hora del teléfono cuadra. El líder puede registrar ' +
      'una marca por la persona, siempre con un comentario. Ninguna marca se borra: una corrección deja la ' +
      'hora anterior en la bitácora. Las horas están en la zona horaria de cada sede. Tempora no registra ' +
      'pausas ni descansos dentro de la jornada: las horas son de la entrada a la salida.',
    { color: MUTED },
  );
  para(
    `Para comprobar que este archivo no se alteró: Tempora guarda la huella SHA-256 del PDF con el folio ` +
      `${report.folio}. En Tempora, "Verificar constancia" compara el archivo con esa huella.`,
    { color: MUTED },
  );

  if (report.people.length > 1) {
    section('Personas en esta constancia');
    const cols = fit([
      { title: 'Persona', width: 110 },
      { title: 'Días con jornada', width: 40, align: 'right' },
      { title: 'Horas', width: 40, align: 'right' },
      { title: 'Retardos', width: 40, align: 'right' },
      { title: 'Extra autorizada', width: 44, align: 'right' },
      { title: 'Extra no autorizada', width: 44, align: 'right' },
      { title: 'Marcas a mano o corregidas', width: 50, align: 'right' },
      { title: 'Acuerdo del registro', width: 70 },
      { title: 'Conformidad', width: 90 },
    ]);
    header(cols);
    for (const p of report.people) {
      const t = p.totals;
      row(cols, [
        p.name || p.userId,
        String(t?.days ?? 0),
        h(t?.workedMinutes ?? 0),
        String(t?.late ?? 0),
        h(t?.authorizedMinutes ?? 0),
        h(t?.unauthorizedMinutes ?? 0),
        String(p.changes.filter((c) => c.what !== 'Revisión del líder').length),
        agreementShort(p, tz),
        conformityShort(p.conformities, tz),
      ]);
    }
  }

  // ------------------------------------------------------------------------------------------------
  // Una sección por persona.

  const dayCols = fit([
    { title: 'Fecha', width: 44 },
    { title: 'Sede', width: 56 },
    { title: 'Día', width: 48 },
    { title: 'Entrada', width: 38, align: 'center' },
    { title: 'Cómo se registró la entrada', width: 104 },
    { title: 'Salida', width: 38, align: 'center' },
    { title: 'Cómo se registró la salida', width: 104 },
    { title: 'Horas', width: 30, align: 'right' },
    { title: 'Retardo', width: 32, align: 'right' },
    { title: 'Extra aut.', width: 30, align: 'right' },
    { title: 'Extra no aut.', width: 30, align: 'right' },
    { title: 'Notas', width: 120 },
  ]);
  const changeCols = fit([
    { title: 'Jornada', width: 44 },
    { title: 'Qué', width: 80 },
    { title: 'Antes', width: 70 },
    { title: 'Después', width: 70 },
    { title: 'Quién', width: 80 },
    { title: 'Cuándo', width: 62 },
    { title: 'Motivo o comentario', width: 170 },
  ]);
  const justCols = fit([
    { title: 'Día', width: 44 },
    { title: 'Tipo', width: 50 },
    { title: 'Motivo', width: 140 },
    { title: 'Escrita por', width: 90 },
    { title: 'Estado', width: 50 },
    { title: 'Resolución, disputa y decisión de RH', width: 200 },
  ]);
  const otCols = fit([
    { title: 'Día', width: 44 },
    { title: 'Sede', width: 70 },
    { title: 'Hasta', width: 110 },
    { title: 'Motivo', width: 180 },
    { title: 'Autorizó', width: 90 },
    { title: 'Cuándo', width: 62 },
  ]);

  for (const p of report.people) {
    newPage();
    line(p.name || p.userId, MARGIN, y, width, { bold: true, size: 12 });
    y += 16;
    line([p.phone, p.email].filter(Boolean).join(' · ') || p.userId, MARGIN, y, width, { color: MUTED });
    y += LINE + 4;
    para(`Acuerdo del registro electrónico: ${agreementLong(p, report.agreementVersion, tz)}`);

    section('Jornadas');
    header(dayCols);
    if (p.rows.length === 0) empty('Sin jornadas en el periodo.');
    for (const r of p.rows) {
      const rec = r.record;
      const notes = [
        rec.checkOutKind === 'early' ? `Salida anticipada: ${rec.checkOutReason ?? ''}` : '',
        rec.status === 'open' ? 'Jornada en curso' : rec.status === 'pending-exit' ? 'Sin salida' : '',
        rec.commission ? `En comisión: ${rec.commission.reason}` : '',
        rec.lateExcused ? 'Retardo excusado por comisión' : '',
        rec.correctedAt ? 'Hora corregida (ver bitácora)' : '',
        r.justifications ? `Justificación: ${r.justifications}` : '',
      ].filter(Boolean);
      row(dayCols, [
        dmy(rec.workDate),
        r.siteName,
        r.day.holidayName ? `Festivo: ${r.day.holidayName}` : DAY_LABEL[r.day.dayType],
        markTime(r.checkInAt, rec.workDate, r.timezone) + (r.checkInCorrected ? ' *' : ''),
        originLabel(
          {
            source: rec.checkInSource,
            by: r.checkInByName,
            receivedAt: rec.checkInReceivedAt ? new Date(rec.checkInReceivedAt) : null,
            clock: rec.checkInClock,
            distanceM: rec.checkInDistanceM,
            codeExpired: rec.checkInCodeExpired,
          },
          r.timezone,
        ),
        r.checkOutAt
          ? markTime(r.checkOutAt, rec.workDate, r.timezone) + (r.checkOutCorrected ? ' *' : '')
          : '',
        originLabel(
          {
            source: rec.checkOutSource,
            by: r.checkOutByName,
            receivedAt: rec.checkOutReceivedAt ? new Date(rec.checkOutReceivedAt) : null,
            clock: rec.checkOutClock,
            distanceM: rec.checkOutDistanceM,
          },
          r.timezone,
        ),
        rec.workedMinutes != null ? h(rec.workedMinutes) : '',
        rec.late ? `${rec.lateMinutes ?? ''} min` : '',
        rec.overtime?.authorizedMinutes ? h(rec.overtime.authorizedMinutes) : '',
        rec.overtime?.unauthorizedMinutes ? h(rec.overtime.unauthorizedMinutes) : '',
        notes.join(' · '),
      ]);
    }
    if (p.totals) {
      const t = p.totals;
      ensure(LINE + 8);
      y += 4;
      line(
        `Total: ${t.days} ${t.days === 1 ? 'día' : 'días'}, ${h(t.workedMinutes)} horas, ${t.late} ` +
          `${t.late === 1 ? 'retardo' : 'retardos'}, ${h(t.authorizedMinutes)} h extra autorizadas, ` +
          `${h(t.unauthorizedMinutes)} h no autorizadas, ${h(t.doubleMinutes)} h dobles, ${h(t.tripleMinutes)} h triples`,
        MARGIN,
        y,
        width,
        { bold: true },
      );
      y += LINE + 2;
      if (p.rows.some((r) => r.checkInCorrected || r.checkOutCorrected)) {
        line('* Hora corregida: la hora original y quién la cambió están en la bitácora.', MARGIN, y, width, {
          color: MUTED,
        });
        y += LINE;
      }
    }

    section('Bitácora: marcas del líder, marcas sin conexión, correcciones y revisiones');
    header(changeCols);
    if (p.changes.length === 0) empty('Sin cambios: todas las marcas las hizo la persona en línea.');
    for (const c of p.changes) {
      row(changeCols, [
        dmy(c.workDate),
        c.what,
        c.before,
        c.after,
        c.by,
        c.at ? stamp(c.at, c.timezone) : '',
        c.reason,
      ]);
    }

    section('Justificaciones y disputas');
    header(justCols);
    if (p.justifications.length === 0) empty('Sin justificaciones en el periodo.');
    for (const j of p.justifications) {
      row(justCols, [
        dmy(j.workDate),
        j.kind,
        j.reason,
        `${j.submittedBy}, ${stamp(j.submittedAt, tz)}`,
        j.status,
        [j.resolution, j.dispute, j.arbitration].filter(Boolean).join('\n'),
      ]);
    }

    section('Horas extra autorizadas');
    header(otCols);
    if (p.overtime.length === 0) empty('Sin autorizaciones de horas extra en el periodo.');
    for (const o of p.overtime) {
      row(otCols, [
        dmy(o.workDate),
        o.siteName,
        o.until,
        o.reason,
        o.authorizedBy,
        stamp(o.authorizedAt, tz),
      ]);
    }

    section('Conformidad de la persona trabajadora');
    if (p.conformities.length === 0) {
      para('Sin conformidad registrada en Tempora para días de este periodo.', { color: MUTED });
    }
    for (const c of p.conformities) {
      const answer = c.agrees ? 'De acuerdo' : 'No está de acuerdo';
      para(
        `${answer} con la constancia ${c.folio} (del ${dmy(c.from)} al ${dmy(c.to)}), el ${stamp(c.respondedAt, tz)}` +
          (c.comment ? `. Comentario: "${c.comment}"` : '') +
          (c.changedAfter
            ? `. Después de responder hubo ${c.changedAfter} ${c.changedAfter === 1 ? 'cambio' : 'cambios'} en esos días (ver bitácora).`
            : '.'),
        { bold: !c.agrees },
      );
    }

    // Firmas en papel, por si se imprime.
    ensure(70);
    y += 40;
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
    line('Firma de la persona trabajadora', MARGIN, y, 220, { color: MUTED });
    line('Nombre y firma por el patrón', MARGIN + 300, y, 220, { color: MUTED });
  }

  // Pie: folio y página n de m.
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    doc.page.margins.bottom = 0;
    line(`Tempora · Constancia ${report.folio}`, MARGIN, doc.page.height - MARGIN, width / 2, {
      color: MUTED,
    });
    line(`Página ${i + 1} de ${range.count}`, MARGIN + width / 2, doc.page.height - MARGIN, width / 2, {
      color: MUTED,
      align: 'right',
    });
  }
  doc.end();
  return done;
}

function agreementShort(p: CertificatePerson, tz: string): string {
  const a = p.agreement;
  if (!a) return 'Sin aceptar';
  return `${a.current ? 'Aceptado' : 'Versión anterior'} ${stamp(a.acceptedAt, tz).slice(0, 10)}`;
}

function agreementLong(p: CertificatePerson, version: string, tz: string): string {
  const a = p.agreement;
  if (!a) return `la persona no ha aceptado en Tempora el acuerdo vigente (versión ${version}).`;
  const where = a.ip ? ` desde la IP ${a.ip}` : '';
  return a.current
    ? `aceptado en Tempora el ${stamp(a.acceptedAt, tz)}${where} (versión ${a.version}).`
    : `aceptó la versión ${a.version} el ${stamp(a.acceptedAt, tz)}${where}; aún no acepta la vigente (${version}).`;
}

function conformityShort(cs: readonly CertificateConformity[], tz: string): string {
  const last = cs[0];
  if (!last) return 'Sin conformidad';
  const answer = last.agrees ? 'De acuerdo' : 'No está de acuerdo';
  return `${answer} ${stamp(last.respondedAt, tz).slice(0, 10)}${last.changedAfter ? ' (con cambios después)' : ''}`;
}
