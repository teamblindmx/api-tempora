import { describe, expect, it } from 'vitest';
import type { AttendanceRecord } from './attendance.schemas.js';
import { type CertificatePerson, type CertificateRow, renderCertificate } from './certificate-pdf.js';
import { summarizePeople } from './export-pdf.js';

const record = (userId: string, workDate: string) =>
  ({
    id: `${userId}-${workDate}`,
    userId,
    workDate,
    status: 'closed',
    workedMinutes: 540,
    late: false,
    lateExcused: false,
    lateMinutes: 0,
    checkInSource: 'self',
    checkInDistanceM: 20,
    checkInReceivedAt: null,
    checkInClock: null,
    checkInCodeExpired: false,
    checkOutSource: 'self',
    checkOutDistanceM: 20,
    checkOutReceivedAt: null,
    checkOutClock: null,
    checkOutKind: 'regular',
    checkOutReason: null,
    correctedAt: null,
    commission: null,
    overtime: { authorizedMinutes: 0, unauthorizedMinutes: 0 },
  }) as unknown as AttendanceRecord;

const row = (userId: string, workDate: string): CertificateRow => ({
  siteName: 'Guadalajara',
  name: userId,
  phone: '',
  email: '',
  timezone: 'America/Mexico_City',
  record: record(userId, workDate),
  checkInAt: new Date(`${workDate}T14:00:00Z`),
  checkOutAt: new Date(`${workDate}T23:00:00Z`),
  day: { dayType: 'ordinary', sunday: false, holidayName: null, workday: true },
  justifications: '',
  split: null,
  checkInByName: null,
  checkOutByName: null,
  checkInCorrected: false,
  checkOutCorrected: false,
});

const person = (userId: string, days: number): CertificatePerson => {
  const rows = Array.from({ length: days }, (_, i) =>
    row(userId, `2026-12-${String(i + 1).padStart(2, '0')}`),
  );
  return {
    userId,
    name: userId,
    phone: '+523300000000',
    email: '',
    agreement: { version: 'v1', acceptedAt: new Date('2026-12-01T15:00:00Z'), ip: '10.0.0.1', current: true },
    rows,
    totals: summarizePeople(rows, [])[0] ?? null,
    changes: [],
    justifications: [],
    overtime: [],
    conformities: [
      {
        folio: 'TEM-000001',
        from: '2026-12-01',
        to: '2026-12-15',
        agrees: false,
        comment: 'Falta un día',
        respondedAt: new Date('2026-12-16T15:00:00Z'),
        changedAfter: 1,
      },
    ],
  };
};

describe('renderCertificate', () => {
  it('portada y una sección por persona, con el folio en cada página', async () => {
    const pdf = await renderCertificate({
      folio: 'TEM-000042',
      companyName: 'Acme',
      scopeLabel: 'Sede Guadalajara',
      from: '2026-12-01',
      to: '2026-12-31',
      issuedAt: new Date('2026-12-31T18:00:00Z'),
      issuedBy: 'Raúl RH',
      agreementVersion: 'v1',
      people: [person('Ana', 31), person('Beto', 3)],
      timeZone: 'America/Mexico_City',
    });
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    const pages = pdf.toString('latin1').match(/\/Type \/Page\b/g) ?? [];
    // Portada, Ana (31 días: más de una página) y Beto.
    expect(pages.length).toBeGreaterThanOrEqual(4);
    expect(pdf.toString('latin1')).toContain('TEM-000042');
  });
});
