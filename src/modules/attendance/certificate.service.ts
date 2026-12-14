import { createHash } from 'node:crypto';
import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import { Prisma } from '../../../generated/prisma/client.js';
import { Clock } from '../../common/clock.js';
import { APP_CONFIG, type AppConfig } from '../../config/config.js';
import type { TransactionClient } from '../../database/prisma-client.js';
import { TenantDb } from '../../database/tenant-db.service.js';
import type { RequestContext } from '../../tenancy/request-context.js';
import { AuditService } from '../audit/audit.service.js';
import { fail, fromDate, toDate } from './attendance.records.js';
import { ATTENDANCE_ERRORS, type CertificateSchema } from './attendance.schemas.js';
import {
  type CertificateConformity,
  type CertificateJustification,
  type CertificateOvertime,
  type CertificatePerson,
  type CertificateRow,
  renderCertificate,
} from './certificate-pdf.js';
import { type ExportScope, ExportService, REVIEW_LABEL } from './export.service.js';
import { summarizePeople } from './export-pdf.js';
import { NoticeService } from './notices.service.js';
import { type Person, PeopleDirectory } from './people.js';
import { asKind, asStatus } from './rules/justification.js';
import { changeLog, changesAfter, folioOf, parseFolio, stamp, wallTime } from './rules/certificate.js';
import type { z } from 'zod';

type Certificate = z.infer<typeof CertificateSchema>;
type ScopeType = Certificate['scopeType'];

const KIND_LABEL = { late: 'Retardo', 'early-exit': 'Salida anticipada', absence: 'Falta' } as const;
const STATUS_LABEL = {
  pending: 'Pendiente',
  approved: 'Aprobada',
  rejected: 'Rechazada',
  disputed: 'En disputa (RH)',
} as const;
const DEFAULT_TZ = 'America/Mexico_City';
/** Constancias propias que muestra "Mi constancia". */
const MINE_MAX = 50;
/** Cuántas emitidas lista el gestor. */
const ISSUED_MAX = 50;

const asScope = (s: string): ScopeType =>
  s === 'site' || s === 'business' || s === 'company' || s === 'self' ? s : 'company';
const unknownPerson = (userId: string): Person => ({ userId, name: '', phoneNumber: null, email: null });

type CertificateRowDb = NonNullable<Awaited<ReturnType<TransactionClient['recordCertificate']['findFirst']>>>;
type ConformityRowDb = NonNullable<Awaited<ReturnType<TransactionClient['recordConformity']['findFirst']>>>;

/**
 * Constancia del registro de jornada (ADR 0030; LFT art. 132, fracc. XXXIV): el PDF que el patrón le
 * entrega a la autoridad, o que el trabajador descarga de lo suyo. Cada una lleva un folio y deja en la
 * base la huella SHA-256 del archivo para comprobar después que no se alteró. El trabajador responde
 * a la suya si está de acuerdo o no; su respuesta sale en las constancias siguientes de esos días.
 */
@Injectable()
export class CertificateService {
  constructor(
    private readonly db: TenantDb,
    private readonly audit: AuditService,
    private readonly people: PeopleDirectory,
    private readonly cls: ClsService<RequestContext>,
    private readonly clock: Clock,
    private readonly exports: ExportService,
    private readonly notices: NoticeService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  private actorId() {
    const id = this.cls.get('actor')?.userId;
    if (!id) throw new Error('La constancia necesita una sesión');
    return id;
  }

  /** Constancia del alcance de la ruta (sede, negocio o compañía), de todos o de una persona. */
  issue(from: string, to: string, userId?: string) {
    const scope = this.exports.routeScope();
    return this.build(from, to, {
      scope,
      userId,
      scopeType: scope?.type ?? 'company',
      scopeId: scope?.id ?? this.db.companyId(),
    });
  }

  /** La del propio trabajador: sus jornadas en todas las sedes de la compañía. */
  issueMine(from: string, to: string) {
    const siteId = this.cls.get('siteId');
    if (!siteId) throw new Error('La constancia propia se pide desde una sede');
    return this.build(from, to, { scope: null, userId: this.actorId(), scopeType: 'self', scopeId: siteId });
  }

  private async build(
    from: string,
    to: string,
    o: { scope: ExportScope | null; userId?: string; scopeType: ScopeType; scopeId: string },
  ) {
    const g = await this.exports.gather(from, to, { scope: o.scope, userId: o.userId });
    const recordIds = g.records.map((r) => r.id);
    const userIds = [...new Set([...g.records.map((r) => r.userId), ...(o.userId ? [o.userId] : [])])];
    const siteId = o.scope?.type === 'site' ? o.scope.id : undefined;
    const businessId = o.scope?.type === 'business' ? o.scope.id : undefined;
    const scopeWhere = siteId ? { siteId } : businessId ? { site: { businessId } } : {};
    const range = { gte: toDate(from), lte: toDate(to) };

    const data = await this.db.run(async (tx, companyId) => {
      const [corrections, manual, justifications, auths, agreements, selfCerts, seq] = await Promise.all([
        tx.attendanceCorrection.findMany({
          where: { companyId, attendanceRecordId: { in: recordIds } },
          orderBy: { correctedAt: 'asc' },
        }),
        tx.auditLog.findMany({
          where: {
            companyId,
            targetType: 'attendance-record',
            targetId: { in: recordIds },
            action: { in: ['attendance.manual-check-in', 'attendance.manual-check-out'] },
          },
          select: { action: true, targetId: true, occurredAt: true },
        }),
        tx.justification.findMany({
          where: { companyId, userId: { in: userIds }, workDate: range, ...scopeWhere },
          include: { site: { select: { timezone: true } } },
          orderBy: [{ workDate: 'asc' }, { submittedAt: 'asc' }],
        }),
        tx.overtimeAuthorization.findMany({
          where: { companyId, userId: { in: userIds }, workDate: range, ...scopeWhere },
          include: { site: { select: { timezone: true } } },
          orderBy: [{ workDate: 'asc' }, { authorizedAt: 'asc' }],
        }),
        tx.recordAgreement.findMany({
          where: { companyId, userId: { in: userIds } },
          orderBy: { acceptedAt: 'desc' },
        }),
        // Lo que cada quien respondió sobre sus propias constancias que tocan este periodo.
        tx.recordCertificate.findMany({
          where: {
            companyId,
            scopeType: 'self',
            userId: { in: userIds },
            periodFrom: { lte: toDate(to) },
            periodTo: { gte: toDate(from) },
            conformity: { isNot: null },
          },
          include: { conformity: true },
        }),
        tx.$queryRaw<{ n: bigint }[]>`SELECT nextval('app.record_certificate_number_seq') AS n`,
      ]);
      return { corrections, manual, justifications, auths, agreements, selfCerts, number: seq[0]!.n };
    });

    const actorIds = [
      ...g.records.flatMap((r) => [r.checkInBy, r.checkOutBy, r.reviewedBy]),
      ...data.corrections.map((c) => c.correctedBy),
      ...data.justifications.flatMap((j) => [j.submittedBy, j.resolvedBy, j.disputedBy, j.arbitratedBy]),
      ...data.auths.flatMap((a) => [a.authorizedBy, a.closedBy]),
      ...userIds,
      this.actorId(),
    ].filter((x): x is string => !!x);
    const [names, siteNames] = await Promise.all([
      this.people.people(actorIds),
      this.people.siteNames(data.auths.map((a) => a.siteId)),
    ]);
    const name = (id: string | null) => (id ? names.get(id)?.name || id : '');
    const folio = folioOf(data.number);
    const tz = g.records[0]?.site.timezone ?? DEFAULT_TZ;

    const recordById = new Map(g.records.map((r) => [r.id, r]));
    const manualAt = (id: string, action: string) =>
      data.manual.find((m) => m.targetId === id && m.action === action)?.occurredAt ?? null;
    const rowsByUser = new Map<string, CertificateRow[]>();
    const changesByUser = new Map<string, ReturnType<typeof changeLog>>();
    for (const row of g.rows) {
      const r = recordById.get(row.record.id)!;
      const fixes = data.corrections.filter((c) => c.attendanceRecordId === r.id);
      const certRow: CertificateRow = {
        ...row,
        checkInByName: r.checkInBy ? name(r.checkInBy) : null,
        checkOutByName: r.checkOutBy ? name(r.checkOutBy) : null,
        checkInCorrected: fixes.some((c) => c.checkInBefore.getTime() !== c.checkInAfter.getTime()),
        checkOutCorrected: fixes.some(
          (c) => (c.checkOutBefore?.getTime() ?? null) !== (c.checkOutAfter?.getTime() ?? null),
        ),
      };
      rowsByUser.set(r.userId, [...(rowsByUser.get(r.userId) ?? []), certRow]);
      const entries = changeLog(
        {
          workDate: row.record.workDate,
          siteName: row.siteName,
          timezone: row.timezone,
          userName: name(r.userId),
          checkInAt: r.checkInAt,
          checkOutAt: r.checkOutAt,
          checkInSource: r.checkInSource === 'manual' ? 'manual' : 'self',
          checkInBy: r.checkInBy,
          checkInComment: r.checkInComment,
          checkInReceivedAt: r.checkInReceivedAt,
          checkInClock: row.record.checkInClock,
          checkOutSource: row.record.checkOutSource,
          checkOutBy: r.checkOutBy,
          checkOutComment: r.checkOutComment,
          checkOutReceivedAt: r.checkOutReceivedAt,
          checkOutClock: row.record.checkOutClock,
          reviewedAt: r.reviewedAt,
          reviewedBy: r.reviewedBy,
          reviewComment: r.reviewComment,
          reviewedReasons: r.reviewedReasons,
          manualInAt: manualAt(r.id, 'attendance.manual-check-in'),
          manualOutAt: manualAt(r.id, 'attendance.manual-check-out'),
          corrections: fixes,
        },
        name,
        (x) => REVIEW_LABEL[x] ?? x,
      );
      changesByUser.set(r.userId, [...(changesByUser.get(r.userId) ?? []), ...entries]);
    }

    const justificationsOf = (userId: string): CertificateJustification[] =>
      data.justifications
        .filter((j) => j.userId === userId)
        .map((j) => {
          const jtz = j.site.timezone;
          const when = (d: Date | null) => (d ? ` el ${stamp(d, jtz)}` : '');
          const status = asStatus(j.status);
          const resolvedVerb = j.submittedBy === j.userId ? 'Resolvió' : 'Confirmó o rechazó';
          return {
            workDate: fromDate(j.workDate),
            kind: KIND_LABEL[asKind(j.kind)],
            reason: j.reason,
            submittedBy: name(j.submittedBy),
            submittedAt: j.submittedAt,
            status: STATUS_LABEL[status],
            resolution: j.resolvedBy
              ? `${resolvedVerb} ${name(j.resolvedBy)}${when(j.resolvedAt)}${j.resolutionComment ? `: ${j.resolutionComment}` : ''}`
              : '',
            dispute: j.disputedBy
              ? `Llevada a RH por ${name(j.disputedBy)}${when(j.disputedAt)}${j.disputeComment ? `: ${j.disputeComment}` : ''}`
              : '',
            arbitration: j.arbitratedBy
              ? `Decisión de RH (${name(j.arbitratedBy)})${when(j.arbitratedAt)}${j.arbitrationComment ? `: ${j.arbitrationComment}` : ''}`
              : '',
          };
        });
    const overtimeOf = (userId: string): CertificateOvertime[] =>
      data.auths
        .filter((a) => a.userId === userId)
        .map((a) => {
          const atz = a.site.timezone;
          return {
            workDate: fromDate(a.workDate),
            siteName: siteNames.get(a.siteId) ?? a.siteId,
            until: a.until
              ? `Hasta las ${wallTime(a.until, atz)}`
              : a.closedAt
                ? `Jornada abierta; la cerró ${name(a.closedBy)} a las ${wallTime(a.closedAt, atz)}`
                : 'Jornada abierta, sin cerrar',
            reason: a.reason,
            authorizedBy: name(a.authorizedBy),
            authorizedAt: a.authorizedAt,
          };
        });
    const version = this.config.RECORD_AGREEMENT_VERSION;
    const agreementOf = (userId: string): CertificatePerson['agreement'] => {
      const mine = data.agreements.filter((a) => a.userId === userId);
      const a = mine.find((x) => x.version === version) ?? mine[0];
      return a
        ? { version: a.version, acceptedAt: a.acceptedAt, ip: a.ip, current: a.version === version }
        : null;
    };
    const conformitiesOf = (userId: string): CertificateConformity[] => {
      const entries = changesByUser.get(userId) ?? [];
      return data.selfCerts
        .filter((c) => c.userId === userId && c.conformity)
        .map((c) => {
          const cf = c.conformity!;
          const cFrom = fromDate(c.periodFrom);
          const cTo = fromDate(c.periodTo);
          return {
            folio: folioOf(c.number),
            from: cFrom,
            to: cTo,
            agrees: cf.agrees,
            comment: cf.comment,
            respondedAt: cf.respondedAt,
            changedAfter: changesAfter(entries, cf.respondedAt, cFrom, cTo),
          };
        })
        .toSorted((a, b) => b.respondedAt.getTime() - a.respondedAt.getTime());
    };

    const totals = summarizePeople(g.rows, g.commissionRows);
    const people: CertificatePerson[] = userIds
      .map((userId) => {
        const p = names.get(userId) ?? unknownPerson(userId);
        return {
          userId,
          name: p.name,
          phone: p.phoneNumber ?? '',
          email: p.email ?? '',
          agreement: agreementOf(userId),
          rows: rowsByUser.get(userId) ?? [],
          // En una constancia de compañía una persona que cambió de sede tiene un total por sede: se suman.
          totals: mergeTotals(totals.filter((t) => t.userId === userId)),
          changes: (changesByUser.get(userId) ?? []).toSorted(
            (a, b) => a.workDate.localeCompare(b.workDate) || (a.at?.getTime() ?? 0) - (b.at?.getTime() ?? 0),
          ),
          justifications: justificationsOf(userId),
          overtime: overtimeOf(userId),
          conformities: conformitiesOf(userId),
        };
      })
      .toSorted((a, b) => a.name.localeCompare(b.name, 'es') || a.userId.localeCompare(b.userId));

    const issuedAt = this.clock.now();
    const issuedBy = this.actorId();
    const scopeLabel =
      o.scopeType === 'self'
        ? 'Pedida por la persona trabajadora (todas sus sedes)'
        : o.scopeType === 'company'
          ? 'Todas las sedes'
          : `${o.scopeType === 'site' ? 'Sede' : 'Negocio'} ${g.scopeName ?? o.scopeId}`;
    const buffer = await renderCertificate({
      folio,
      companyName: g.companyName ?? '',
      scopeLabel: o.userId && o.scopeType !== 'self' ? `${scopeLabel} · una persona` : scopeLabel,
      from,
      to,
      issuedAt,
      issuedBy: name(issuedBy),
      agreementVersion: version,
      people,
      timeZone: tz,
    });
    const sha256 = createHash('sha256').update(buffer).digest('hex');

    await this.db.run(async (tx, companyId) => {
      const cert = await tx.recordCertificate.create({
        data: {
          number: data.number,
          companyId,
          scopeType: o.scopeType,
          scopeId: o.scopeId,
          userId: o.userId ?? null,
          periodFrom: toDate(from),
          periodTo: toDate(to),
          issuedBy,
          issuedAt,
          people: people.length,
          records: g.records.length,
          sha256,
          bytes: buffer.length,
        },
      });
      await this.audit.record(tx, companyId, {
        action: 'attendance.certificate',
        targetType: 'record-certificate',
        targetId: cert.id,
        after: {
          folio,
          scopeType: o.scopeType,
          scopeId: o.scopeId,
          userId: o.userId ?? null,
          from,
          to,
          records: g.records.length,
          sha256,
        },
      });
    });
    return { buffer, fileName: `tempora-constancia-${folio}.pdf`, folio, sha256 };
  }

  /** Las constancias que pidió el propio trabajador, con su respuesta. */
  async mine(): Promise<{ items: Certificate[] }> {
    const userId = this.actorId();
    const rows = await this.db.run((tx, companyId) =>
      tx.recordCertificate.findMany({
        where: { companyId, scopeType: 'self', userId },
        include: { conformity: true },
        orderBy: { issuedAt: 'desc' },
        take: MINE_MAX,
      }),
    );
    const people = await this.people.people([userId]);
    return { items: rows.map((r) => this.toDto(r, r.conformity, people)) };
  }

  /**
   * El trabajador responde a su constancia: de acuerdo, o no y por qué. Una respuesta por constancia. Si
   * no está de acuerdo, avisa a los líderes de la sede desde la que la pidió.
   */
  async respond(folio: string, agrees: boolean, comment: string | undefined): Promise<Certificate> {
    const userId = this.actorId();
    const number = parseFolio(folio);
    const actor = this.cls.get('actor');
    const now = this.clock.now();
    const text = comment?.trim() || null;
    try {
      const saved = await this.db.run(async (tx, companyId) => {
        const cert = number
          ? await tx.recordCertificate.findFirst({
              where: { companyId, number, scopeType: 'self', userId },
              include: { conformity: true },
            })
          : null;
        if (!cert) {
          fail(
            HttpStatus.NOT_FOUND,
            ATTENDANCE_ERRORS.certificateNotFound,
            'No encontramos esa constancia tuya',
          );
        }
        if (cert.conformity) {
          fail(
            HttpStatus.CONFLICT,
            ATTENDANCE_ERRORS.conformityAlreadyGiven,
            'Ya respondiste esta constancia. Si algo cambió, genera otra del periodo y responde esa.',
          );
        }
        const answer = await tx.recordConformity.create({
          data: {
            companyId,
            certificateId: cert.id,
            userId,
            agrees,
            comment: text,
            respondedAt: now,
            ip: actor?.ip ?? null,
            userAgent: actor?.userAgent?.slice(0, 500) ?? null,
          },
        });
        await this.audit.record(tx, companyId, {
          action: 'record-conformity.respond',
          targetType: 'record-certificate',
          targetId: cert.id,
          after: { folio: folioOf(cert.number), agrees, comment: text },
        });
        if (!agrees) {
          await this.notices.event(
            tx,
            {
              companyId,
              siteId: cert.scopeId,
              kind: 'record-disagreement',
              userId,
              workDate: fromDate(cert.periodFrom),
              detail: [folioOf(cert.number), fromDate(cert.periodFrom), fromDate(cert.periodTo), text ?? ''],
            },
            now,
          );
        }
        return { cert, answer };
      });
      return this.toDto(saved.cert, saved.answer, await this.people.people([userId]));
    } catch (e) {
      // Dos respuestas a la vez: la segunda choca con el índice único.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        fail(HttpStatus.CONFLICT, ATTENDANCE_ERRORS.conformityAlreadyGiven, 'Ya respondiste esta constancia');
      }
      throw e;
    }
  }

  /**
   * Las constancias emitidas, de la más reciente a la más vieja: las del patrón y las que pidió cada
   * trabajador, con su conformidad. En una ruta de negocio, solo las de ese negocio o de sus sedes.
   */
  async issued(): Promise<{ items: Certificate[]; hasMore: boolean }> {
    const businessId = this.cls.get('businessId');
    const rows = await this.db.run(async (tx, companyId) => {
      let where: Prisma.RecordCertificateWhereInput = { companyId };
      if (businessId) {
        const sites = await tx.site.findMany({ where: { companyId, businessId }, select: { id: true } });
        where = {
          companyId,
          OR: [
            { scopeType: 'business', scopeId: businessId },
            { scopeType: { in: ['site', 'self'] }, scopeId: { in: sites.map((s) => s.id) } },
          ],
        };
      }
      return tx.recordCertificate.findMany({
        where,
        include: { conformity: true },
        orderBy: { number: 'desc' },
        take: ISSUED_MAX + 1,
      });
    });
    const page = rows.slice(0, ISSUED_MAX);
    const people = await this.people.people([
      ...new Set(page.flatMap((r) => [r.issuedBy, ...(r.userId ? [r.userId] : [])])),
    ]);
    return {
      items: page.map((r) => this.toDto(r, r.conformity, people)),
      hasMore: rows.length > ISSUED_MAX,
    };
  }

  /**
   * Datos de una constancia por su folio, para comprobar un archivo contra su huella. En una ruta de
   * negocio, solo las de ese negocio o de sus sedes.
   */
  async byFolio(folio: string): Promise<Certificate> {
    const number = parseFolio(folio);
    const businessId = this.cls.get('siteId') ? undefined : this.cls.get('businessId');
    const cert = await this.db.run(async (tx, companyId) => {
      const row = number
        ? await tx.recordCertificate.findFirst({
            where: { companyId, number },
            include: { conformity: true },
          })
        : null;
      if (!row || !businessId) return row;
      if (row.scopeType === 'business') return row.scopeId === businessId ? row : null;
      if (row.scopeType === 'company') return null;
      const site = await tx.site.findFirst({
        where: { companyId, id: row.scopeId },
        select: { businessId: true },
      });
      return site?.businessId === businessId ? row : null;
    });
    if (!cert)
      fail(
        HttpStatus.NOT_FOUND,
        ATTENDANCE_ERRORS.certificateNotFound,
        'No hay una constancia con ese folio',
      );
    const people = await this.people.people([cert.issuedBy, ...(cert.userId ? [cert.userId] : [])]);
    return this.toDto(cert, cert.conformity, people);
  }

  private toDto(r: CertificateRowDb, c: ConformityRowDb | null, people: Map<string, Person>): Certificate {
    return {
      folio: folioOf(r.number),
      scopeType: asScope(r.scopeType),
      scopeId: r.scopeId,
      person: r.userId ? (people.get(r.userId) ?? unknownPerson(r.userId)) : null,
      from: fromDate(r.periodFrom),
      to: fromDate(r.periodTo),
      issuedAt: r.issuedAt.toISOString(),
      issuedBy: people.get(r.issuedBy) ?? unknownPerson(r.issuedBy),
      people: r.people,
      records: r.records,
      sha256: r.sha256,
      bytes: r.bytes,
      conformity: c
        ? { agrees: c.agrees, comment: c.comment, respondedAt: c.respondedAt.toISOString() }
        : null,
    };
  }
}

/** Suma los totales de una persona en varias sedes (constancia de compañía o del trabajador). */
function mergeTotals(ts: ReturnType<typeof summarizePeople>): CertificatePerson['totals'] {
  if (ts.length === 0) return null;
  return ts.reduce((a, t) => ({
    ...a,
    siteName: a.siteName === t.siteName ? a.siteName : `${a.siteName}, ${t.siteName}`,
    days: a.days + t.days,
    workedMinutes: a.workedMinutes + t.workedMinutes,
    earlyExits: a.earlyExits + t.earlyExits,
    pendingExits: a.pendingExits + t.pendingExits,
    needsReview: a.needsReview + t.needsReview,
    manual: a.manual + t.manual,
    late: a.late + t.late,
    authorizedMinutes: a.authorizedMinutes + t.authorizedMinutes,
    unauthorizedMinutes: a.unauthorizedMinutes + t.unauthorizedMinutes,
    doubleMinutes: a.doubleMinutes + t.doubleMinutes,
    tripleMinutes: a.tripleMinutes + t.tripleMinutes,
    commissionOnly: a.commissionOnly + t.commissionOnly,
    sundays: a.sundays + t.sundays,
    restWorked: a.restWorked + t.restWorked,
    holidaysWorked: a.holidaysWorked + t.holidaysWorked,
  }));
}
