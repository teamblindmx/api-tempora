import { describe, expect, it } from 'vitest';
import type { AttendanceRecord } from './attendance.schemas.js';
import { type ExportRow, renderPdf, summarizePeople } from './export-pdf.js';

const record = (userId: string, workDate: string, extra: Partial<AttendanceRecord> = {}) =>
  ({
    userId,
    workDate,
    status: 'closed',
    workedMinutes: 540,
    late: false,
    lateMinutes: 0,
    checkOutKind: 'regular',
    checkOutReason: null,
    checkInSource: 'self',
    checkOutSource: 'self',
    needsReview: false,
    reviewReasons: [],
    reviewedReasons: [],
    correctedAt: null,
    commission: null,
    lateExcused: false,
    overtime: { authorizedMinutes: 0, unauthorizedMinutes: 30 },
    ...extra,
  }) as unknown as AttendanceRecord;

const row = (
  name: string,
  userId: string,
  workDate: string,
  extra: Partial<AttendanceRecord> = {},
): ExportRow => ({
  siteName: 'Guadalajara',
  name,
  phone: '+523300000000',
  email: '',
  timezone: 'America/Mexico_City',
  record: record(userId, workDate, extra),
  checkInAt: new Date(`${workDate}T14:00:00Z`),
  checkOutAt: new Date(`${workDate}T23:00:00Z`),
  day: { dayType: 'ordinary', sunday: false, holidayName: null, workday: true },
  justifications: '',
  split: {
    date: workDate,
    siteId: 's',
    inProgress: false,
    extraMinutes: 30,
    authorizedMinutes: 0,
    unauthorizedMinutes: 30,
    doubleMinutes: 30,
    tripleMinutes: 0,
  },
});

describe('summarizePeople', () => {
  it('suma por persona y sede, con retardos, salidas anticipadas y dobles', () => {
    const rows = [
      row('Ana', 'a', '2026-12-01', { late: true }),
      row('Ana', 'a', '2026-12-02', { checkOutKind: 'early' }),
      row('Beto', 'b', '2026-12-01'),
    ];
    const [ana, beto] = summarizePeople(rows, [
      {
        siteId: 's2',
        siteName: 'Guadalajara',
        name: 'Beto',
        userId: 'b',
        timezone: 'America/Mexico_City',
        workDate: '2026-12-03',
        startsAt: new Date(),
        endsAt: null,
        minutes: null,
        reason: 'Visita a cliente',
        withRecord: false,
      },
    ]);
    expect(ana).toMatchObject({
      days: 2,
      workedMinutes: 1080,
      late: 1,
      earlyExits: 1,
      doubleMinutes: 60,
      unauthorizedMinutes: 60,
    });
    expect(beto).toMatchObject({ days: 1, commissionOnly: 1 });
  });
});

describe('renderPdf', () => {
  it('arma un PDF que pasa de página cuando no cabe', async () => {
    const rows = Array.from({ length: 80 }, (_, i) =>
      row(
        'Ana',
        'a',
        `2026-${String(10 + Math.floor(i / 31)).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`,
      ),
    );
    const pdf = await renderPdf({
      title: 'Acme · Sede Guadalajara',
      from: '2026-10-01',
      to: '2026-12-01',
      generatedAt: new Date('2026-12-04T18:00:00Z'),
      people: summarizePeople(rows, []),
      rows,
    });
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    // Resumen en una página y 80 días de detalle en más de una.
    const pages = pdf.toString('latin1').match(/\/Type \/Page\b/g) ?? [];
    expect(pages.length).toBeGreaterThanOrEqual(3);
  });
});
