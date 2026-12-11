import { randomBytes, randomInt } from 'node:crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import { Prisma } from '../../../generated/prisma/client.js';
import { Clock } from '../../common/clock.js';
import type { TransactionClient } from '../../database/prisma-client.js';
import { TenantDb } from '../../database/tenant-db.service.js';
import type { RequestContext } from '../../tenancy/request-context.js';
import { AuditService } from '../audit/audit.service.js';
import { ATTENDANCE_ERRORS } from './attendance.schemas.js';
import {
  fail,
  fromDate,
  shiftOf,
  siteCoords,
  siteOrFail,
  toCommissionDto,
  toDate,
  toRecordDto,
} from './attendance.records.js';
import { coversExit } from './rules/commission.js';
import { EXIT_REVIEW_THRESHOLD_MIN } from './rules/exit.js';
import { evaluateLateness } from './rules/lateness.js';
import { checkLocation, type Coordinates } from './rules/location.js';
import {
  canSelfCheckOut,
  DAILY_CODE_DIGITS,
  evaluateCheckOut,
  locationReview,
  offlineReview,
} from './rules/marking.js';
import {
  type ClockEvidence,
  evaluateClock,
  matchOfflineCode,
  OFFLINE_CODE_PERIOD_S,
  OFFLINE_KEY_BYTES,
  OFFLINE_KEY_RENEW_DAYS,
  OFFLINE_KEY_VALID_DAYS,
  offlineTimeProblem,
} from './rules/offline.js';
import { overtimeMinutes } from './rules/overtime.js';
import { localDate, scheduledEnd } from './rules/workday.js';
import { LiveEvents } from '../live/live-events.service.js';
import { NoticeService } from './notices.service.js';
import { OvertimeWeekService } from './overtime-week.service.js';
import { dayOf, siteFor } from './work-calendar.js';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;

type Location = (Coordinates & { accuracyM?: number | undefined }) | null;
type CodeRow = NonNullable<Awaited<ReturnType<TransactionClient['dailyCode']['findFirst']>>>;

/** Un marcaje hecho sin conexión: la hora del teléfono y lo que se sabe de su reloj (ADR 0029). */
export interface OfflineMark {
  capturedAt: Date;
  clock: ClockEvidence;
}

/** Cómo se comprobó el código de una entrada. */
interface CodeMatch {
  dailyCodeId: string | null;
  offlineCodeKeyId: string | null;
  /** Código del servidor de hoy que ya había vencido a la hora del marcaje (entrada tardía). */
  expired: boolean;
}

export function toCodeDto(c: CodeRow) {
  return {
    id: c.id,
    siteId: c.siteId,
    code: c.code,
    createdAt: c.createdAt.toISOString(),
    expiresAt: c.expiresAt.toISOString(),
  };
}

/**
 * Código diario, entrada y salida. Todo corre en una transacción con la compañía de la petición
 * (RLS) y filtra además por companyId y sede. Cada evento deja su auditoría en la misma transacción.
 * La sede, la compañía y el usuario salen del contexto que llenó PermissionGuard, nunca del cuerpo.
 */
@Injectable()
export class AttendanceService {
  constructor(
    private readonly db: TenantDb,
    private readonly audit: AuditService,
    private readonly notices: NoticeService,
    private readonly overtimeWeek: OvertimeWeekService,
    private readonly cls: ClsService<RequestContext>,
    private readonly clock: Clock,
    private readonly live: LiveEvents,
  ) {}

  private context() {
    const siteId = this.cls.get('siteId');
    const userId = this.cls.get('actor')?.userId;
    if (!siteId || !userId) throw new Error('El marcado necesita una ruta de sede y una sesión');
    return { siteId, userId };
  }

  /** Genera el código de la sede y vence el anterior (regla 2). */
  createDailyCode(ttlMinutes: number) {
    const { siteId, userId } = this.context();
    const now = this.clock.now();
    return this.db.run(async (tx, companyId) => {
      await siteOrFail(tx, companyId, siteId);
      // createdAt <= now: si el reloj del servidor retrocede (cambio de hora del sistema, pruebas),
      // no se vence un código "del futuro" antes de crearse (lo impediría daily_code_window).
      await tx.dailyCode.updateMany({
        where: { companyId, siteId, expiresAt: { gt: now }, createdAt: { lte: now } },
        data: { expiresAt: now },
      });
      this.live.changed(companyId, siteId, 'dailyCode');
      const code = await tx.dailyCode.create({
        data: {
          companyId,
          siteId,
          code: String(randomInt(0, 10 ** DAILY_CODE_DIGITS)).padStart(DAILY_CODE_DIGITS, '0'),
          createdBy: userId,
          createdAt: now,
          expiresAt: new Date(now.getTime() + ttlMinutes * MIN),
        },
      });
      // El código en sí no va a la auditoría: queda en daily_code, ligado a cada entrada.
      await this.audit.record(tx, companyId, {
        action: 'daily-code.create',
        targetType: 'daily-code',
        targetId: code.id,
        after: { siteId, expiresAt: code.expiresAt.toISOString(), ttlMinutes },
      });
      return code;
    });
  }

  /** Código vigente de la sede, o null. */
  currentDailyCode() {
    const { siteId } = this.context();
    const now = this.clock.now();
    return this.db.run((tx, companyId) =>
      tx.dailyCode.findFirst({
        where: { companyId, siteId, expiresAt: { gt: now } },
        orderBy: { createdAt: 'desc' },
      }),
    );
  }

  /**
   * La llave de los códigos sin conexión del líder en esta sede (ADR 0029). Se reusa mientras le queden
   * más de 7 días; si no, se crea otra (la anterior sigue valiendo hasta que vence). Va solo a quien tiene
   * `daily-code:show`: el trabajador nunca la recibe.
   */
  issueOfflineKey() {
    const { siteId, userId } = this.context();
    const now = this.clock.now();
    return this.db.run(async (tx, companyId) => {
      await siteOrFail(tx, companyId, siteId);
      const current = await tx.offlineCodeKey.findFirst({
        where: {
          companyId,
          siteId,
          userId,
          createdAt: { lte: now },
          validUntil: { gt: new Date(now.getTime() + OFFLINE_KEY_RENEW_DAYS * DAY) },
        },
        orderBy: { createdAt: 'desc' },
      });
      const key =
        current ??
        (await tx.offlineCodeKey.create({
          data: {
            companyId,
            siteId,
            userId,
            secret: new Uint8Array(randomBytes(OFFLINE_KEY_BYTES)),
            createdAt: now,
            validUntil: new Date(now.getTime() + OFFLINE_KEY_VALID_DAYS * DAY),
          },
        }));
      // La llave en sí nunca va a la auditoría.
      if (!current) {
        await this.audit.record(tx, companyId, {
          action: 'offline-key.issue',
          targetType: 'offline-code-key',
          targetId: key.id,
          after: { siteId, userId, validUntil: key.validUntil.toISOString() },
        });
      }
      return {
        keyId: key.id,
        siteId,
        secret: Buffer.from(key.secret).toString('base64url'),
        periodSeconds: OFFLINE_CODE_PERIOD_S,
        digits: DAILY_CODE_DIGITS,
        validUntil: key.validUntil.toISOString(),
        serverTime: now.toISOString(),
      };
    });
  }

  /**
   * Entrada (reglas 1 a 4). El código debe ser el vigente de la sede. La ubicación nunca rechaza:
   * fuera del radio o sin ubicación, la jornada se guarda "por revisar" con la distancia real. El
   * retardo se decide aquí, con el horario y la tolerancia de la sede (regla 10, ADR 0014).
   */
  checkIn(code: string, location: Location) {
    return this.register(code, location, { late: false, offline: null });
  }

  /**
   * "Registrar entrada tardía" (regla 10): el código de hoy ya venció. Pide un código de la sede
   * generado hoy (no basta con ninguno: el trabajador tuvo que estar ahí para verlo) y queda marcado.
   */
  lateCheckIn(code: string, location: Location) {
    return this.register(code, location, { late: true, offline: null });
  }

  /**
   * Entrada hecha sin conexión (ADR 0029). La hora es la del teléfono y debe caer en la ventana del
   * código: el de 10 minutos que calculó el teléfono del líder, o uno que generó el servidor. Con un
   * código del servidor de hoy que ya había vencido a esa hora, cuenta como entrada tardía. Queda "por
   * revisar, sin conexión" y, si la hora del teléfono no cuadra, también "por revisar, reloj".
   */
  offlineCheckIn(code: string, location: Location, mark: OfflineMark) {
    return this.register(code, location, { late: false, offline: mark });
  }

  private offlineAt(mark: OfflineMark, receivedAt: Date) {
    const problem = offlineTimeProblem(mark.capturedAt, receivedAt);
    if (problem === 'too-old') {
      fail(
        HttpStatus.UNPROCESSABLE_ENTITY,
        ATTENDANCE_ERRORS.offlineTooOld,
        'Pasaron más de 72 horas desde este marcaje. Pide a tu líder que lo registre.',
      );
    }
    if (problem === 'future') {
      fail(
        HttpStatus.UNPROCESSABLE_ENTITY,
        ATTENDANCE_ERRORS.offlineTimeInvalid,
        'La hora de tu teléfono no es correcta. Ajústala y pide a tu líder que registre este marcaje.',
      );
    }
    return { at: mark.capturedAt, clock: evaluateClock(mark.capturedAt, receivedAt, mark.clock) };
  }

  /** Llaves de los códigos sin conexión de la sede que pudieron estar vigentes a la hora `at`. */
  private offlineKeys(tx: TransactionClient, companyId: string, siteId: string, at: Date) {
    const margin = OFFLINE_CODE_PERIOD_S * 1000;
    return tx.offlineCodeKey.findMany({
      where: {
        companyId,
        siteId,
        createdAt: { lte: new Date(at.getTime() + margin) },
        validUntil: { gte: new Date(at.getTime() - margin) },
      },
    });
  }

  /**
   * Comprueba el código de una entrada. En línea: el código vigente del servidor, uno de hoy ya vencido
   * (entrada tardía) o el de 10 minutos del teléfono de un líder sin señal. Sin conexión: lo mismo, pero a
   * la hora del marcaje y sin pedir que el trabajador elija la entrada tardía.
   */
  private async matchCode(
    tx: TransactionClient,
    companyId: string,
    siteId: string,
    code: string,
    at: Date,
    timezone: string,
    opts: { late: boolean; offline: boolean },
  ): Promise<CodeMatch> {
    const today = localDate(at, timezone);
    const dailyCode = await tx.dailyCode.findFirst({
      where: {
        companyId,
        siteId,
        code,
        // Sin conexión, el código tuvo que existir ya a la hora del marcaje (margen de reloj de 2 min).
        ...(opts.offline ? { createdAt: { lte: new Date(at.getTime() + 2 * MIN) } } : {}),
      },
      orderBy: { createdAt: 'desc' },
    });
    const usable =
      dailyCode &&
      (dailyCode.expiresAt > at || localDate(dailyCode.createdAt, timezone) === today || !opts.offline)
        ? dailyCode
        : null;
    if (usable) {
      const expired = usable.expiresAt <= at;
      if (!opts.offline) {
        if (!opts.late && expired) {
          fail(
            HttpStatus.UNPROCESSABLE_ENTITY,
            ATTENDANCE_ERRORS.codeExpired,
            'El código ya venció. Usa "Registrar entrada tardía" o pide a tu líder uno nuevo.',
          );
        }
        if (opts.late && !expired) {
          fail(
            HttpStatus.UNPROCESSABLE_ENTITY,
            ATTENDANCE_ERRORS.codeStillValid,
            'El código sigue vigente: registra tu entrada normal',
          );
        }
        if (opts.late && localDate(usable.createdAt, timezone) !== today) {
          fail(
            HttpStatus.UNPROCESSABLE_ENTITY,
            ATTENDANCE_ERRORS.codeNotToday,
            'Ese código no es de hoy. Pide a tu líder el de hoy.',
          );
        }
      }
      return { dailyCodeId: usable.id, offlineCodeKeyId: null, expired };
    }
    // El código de 10 minutos de un líder sin señal. Solo vale el de esa hora (no hay entrada tardía con
    // él: un código viejo de hoy serían 144 posibles por día, demasiado fácil de adivinar).
    const key = matchOfflineCode(await this.offlineKeys(tx, companyId, siteId, at), code, at);
    if (key) {
      if (opts.late) {
        fail(
          HttpStatus.UNPROCESSABLE_ENTITY,
          ATTENDANCE_ERRORS.codeStillValid,
          'El código sigue vigente: registra tu entrada normal',
        );
      }
      return { dailyCodeId: null, offlineCodeKeyId: key.id, expired: false };
    }
    return fail(
      HttpStatus.UNPROCESSABLE_ENTITY,
      ATTENDANCE_ERRORS.codeInvalid,
      opts.offline
        ? 'El código no correspondía a la hora de tu marcaje. Pide a tu líder que registre tu entrada.'
        : 'Código incorrecto',
    );
  }

  private async register(
    code: string,
    location: Location,
    opts: { late: boolean; offline: OfflineMark | null },
  ) {
    const { siteId, userId } = this.context();
    const now = this.clock.now();
    const offline = opts.offline ? this.offlineAt(opts.offline, now) : null;
    // La hora del marcaje: la del servidor (regla 1) o, sin conexión, la del teléfono ya comprobada.
    const at = offline?.at ?? now;
    try {
      return await this.db.run(async (tx, companyId) => {
        const site = await siteOrFail(tx, companyId, siteId);
        const today = localDate(at, site.timezone);
        const match = await this.matchCode(tx, companyId, siteId, code, at, site.timezone, {
          late: opts.late,
          offline: !!offline,
        });
        const late = match.expired;

        const existing = await tx.attendanceRecord.findFirst({
          where: { companyId, userId, workDate: toDate(today) },
        });
        if (existing) this.alreadyCheckedIn();

        const shift = shiftOf(site);
        const day = await dayOf(tx, companyId, await siteFor(tx, companyId, site, userId), today);
        const lateness = evaluateLateness({
          checkInAt: at,
          workDate: today,
          shift,
          timeZone: site.timezone,
          toleranceMin: site.lateToleranceMin,
          workday: day.workday,
          codeExpired: late,
        });
        const check = checkLocation(siteCoords(site), location);
        const reviewReasons = [...locationReview('entry', check), ...offlineReview('entry', offline?.clock)];
        this.live.changed(companyId, siteId, 'attendance');
        const record = await tx.attendanceRecord.create({
          data: {
            companyId,
            siteId,
            userId,
            workDate: toDate(today),
            checkInAt: at,
            checkInLatitude: location?.latitude ?? null,
            checkInLongitude: location?.longitude ?? null,
            checkInAccuracyM: location?.accuracyM != null ? Math.round(location.accuracyM) : null,
            checkInDistanceM: check.distanceM,
            dailyCodeId: match.dailyCodeId,
            offlineCodeKeyId: match.offlineCodeKeyId,
            checkInLate: lateness.late,
            checkInLateMinutes: lateness.minutesAfterStart,
            checkInCodeExpired: late,
            checkInReceivedAt: offline ? now : null,
            checkInClock: offline?.clock ?? null,
            reviewReasons,
          },
        });
        // Sin coordenadas en la auditoría (dato personal): basta la distancia.
        await this.audit.record(tx, companyId, {
          action: offline
            ? 'attendance.offline-check-in'
            : late
              ? 'attendance.late-check-in'
              : 'attendance.check-in',
          targetType: 'attendance-record',
          targetId: record.id,
          after: {
            siteId,
            userId,
            workDate: today,
            checkInAt: at.toISOString(),
            dailyCodeId: match.dailyCodeId,
            offlineCodeKeyId: match.offlineCodeKeyId,
            ...(offline ? { offline: true, receivedAt: now.toISOString(), clock: offline.clock } : {}),
            distanceM: check.distanceM,
            late: lateness.late,
            lateMinutes: lateness.minutesAfterStart,
            codeExpired: late,
            dayType: day.dayType,
            reviewReasons,
          },
        });
        // Regla 8: lo que queda por revisar se avisa al líder de la sede.
        if (reviewReasons.length > 0) await this.notices.syncRecord(tx, record, now, null);
        const commission = await tx.commission.findFirst({
          where: { companyId, userId, workDate: toDate(today), cancelledAt: null },
        });
        return toRecordDto(record, localDate(now, site.timezone), shift, undefined, {
          commission,
          timezone: site.timezone,
          lateToleranceMin: site.lateToleranceMin,
        });
      });
    } catch (e) {
      // Dos entradas simultáneas del mismo trabajador: la segunda choca con el índice único.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') this.alreadyCheckedIn();
      throw e;
    }
  }

  private alreadyCheckedIn(): never {
    fail(HttpStatus.CONFLICT, ATTENDANCE_ERRORS.alreadyCheckedIn, 'Ya registraste tu entrada hoy');
  }

  /** Salida (reglas 6 a 8). Cierra la jornada abierta del trabajador en esta sede. */
  checkOut(location: Location, workerReason: string | null) {
    return this.exit(location, workerReason, null);
  }

  /**
   * Salida hecha sin conexión (ADR 0029): las mismas reglas, a la hora del teléfono. No lleva código, así
   * que la hora solo la acotan el plazo, la entrada y el reloj monotónico. Queda "por revisar, sin conexión".
   */
  offlineCheckOut(location: Location, workerReason: string | null, mark: OfflineMark) {
    return this.exit(location, workerReason, mark);
  }

  private exit(location: Location, workerReason: string | null, mark: OfflineMark | null) {
    let reason = workerReason;
    const { siteId, userId } = this.context();
    const now = this.clock.now();
    const offline = mark ? this.offlineAt(mark, now) : null;
    const at = offline?.at ?? now;
    return this.db.run(async (tx, companyId) => {
      const site = await siteOrFail(tx, companyId, siteId);
      const shift = shiftOf(site);
      const today = localDate(at, site.timezone);
      // La jornada que se puede cerrar es la de hoy (o la de ayer en un turno de noche); una más
      // vieja sin salida es "salida pendiente" y la corrige el líder (regla 7).
      const unclosed = await tx.attendanceRecord.findMany({
        where: { companyId, siteId, userId, checkOutAt: null, workDate: { lte: toDate(today) } },
        orderBy: { workDate: 'desc' },
        take: 3,
      });
      const open = unclosed.find((r) => canSelfCheckOut(fromDate(r.workDate), today, shift));
      if (!open) {
        const closedToday = await tx.attendanceRecord.findFirst({
          where: { companyId, siteId, userId, workDate: toDate(today), checkOutAt: { not: null } },
        });
        if (closedToday) {
          fail(HttpStatus.CONFLICT, ATTENDANCE_ERRORS.alreadyCheckedOut, 'Ya registraste tu salida hoy');
        }
        const pending = unclosed[0];
        if (pending) {
          fail(
            HttpStatus.CONFLICT,
            ATTENDANCE_ERRORS.exitPending,
            `La jornada del ${fromDate(pending.workDate)} quedó sin salida. Tu líder la corrige.`,
          );
        }
        fail(
          HttpStatus.CONFLICT,
          ATTENDANCE_ERRORS.notCheckedIn,
          'No tienes una entrada abierta en esta sede',
        );
      }
      const workDate = fromDate(open.workDate);
      if (at < open.checkInAt) {
        fail(
          HttpStatus.UNPROCESSABLE_ENTITY,
          ATTENDANCE_ERRORS.offlineTimeInvalid,
          'La hora de tu salida es anterior a tu entrada. Pide a tu líder que la registre.',
        );
      }

      const check = checkLocation(siteCoords(site), location);
      const end = shift ? scheduledEnd(workDate, shift, site.timezone) : null;
      const authorization = await tx.overtimeAuthorization.findFirst({
        where: { companyId, userId, workDate: open.workDate },
      });
      // Regla 8: una salida tarde no va a revisión si las horas extra estaban autorizadas (lo que
      // queda sin autorizar no pasa del margen de 30 minutos).
      const overtimeAuthorized =
        !!end &&
        !!authorization &&
        at > end &&
        overtimeMinutes(end, at, authorization).unauthorizedMinutes <= EXIT_REVIEW_THRESHOLD_MIN;
      // Regla 11: si está en comisión por el resto del turno, salir antes no pide motivo (es el de la
      // comisión) ni va a revisión por horario.
      const commission = await tx.commission.findFirst({
        where: { companyId, userId, workDate: open.workDate, cancelledAt: null },
      });
      const onCommission = !!end && !!commission && at < end && coversExit(commission, at, end);
      if (onCommission && !reason) reason = `En comisión: ${commission.reason}`.slice(0, 500);
      const result = evaluateCheckOut({
        now: at,
        scheduledEnd: end,
        overtimeAuthorized: overtimeAuthorized || onCommission,
        location: check,
        reason,
      });
      if (!result.ok) {
        fail(
          HttpStatus.UNPROCESSABLE_ENTITY,
          ATTENDANCE_ERRORS.earlyExitReasonRequired,
          'Es una salida anticipada: escribe el motivo',
        );
      }

      const exitReasons = [...result.reviewReasons, ...offlineReview('exit', offline?.clock)];
      const reviewReasons = [...open.reviewReasons, ...exitReasons];
      const data = {
        checkOutAt: at,
        checkOutLatitude: location?.latitude ?? null,
        checkOutLongitude: location?.longitude ?? null,
        checkOutAccuracyM: location?.accuracyM != null ? Math.round(location.accuracyM) : null,
        checkOutDistanceM: check.distanceM,
        checkOutKind: result.kind,
        checkOutReason: reason,
        checkOutSource: 'self',
        checkOutReceivedAt: offline ? now : null,
        checkOutClock: offline?.clock ?? null,
        reviewReasons,
      };
      // checkOutAt: null en el where: si dos salidas llegan juntas, solo una cierra la jornada.
      this.live.changed(companyId, siteId, 'attendance');
      const updated = await tx.attendanceRecord.updateMany({
        where: { id: open.id, companyId, checkOutAt: null },
        data,
      });
      if (updated.count === 0) {
        fail(HttpStatus.CONFLICT, ATTENDANCE_ERRORS.alreadyCheckedOut, 'Ya registraste tu salida');
      }
      await this.audit.record(tx, companyId, {
        action: offline ? 'attendance.offline-check-out' : 'attendance.check-out',
        targetType: 'attendance-record',
        targetId: open.id,
        before: { checkOutAt: null, reviewReasons: open.reviewReasons },
        after: {
          checkOutAt: at.toISOString(),
          ...(offline ? { offline: true, receivedAt: now.toISOString(), clock: offline.clock } : {}),
          kind: result.kind,
          distanceM: check.distanceM,
          reviewReasons,
        },
        ...(reason ? { reason } : {}),
      });
      if (exitReasons.length > 0) await this.notices.syncRecord(tx, { ...open, ...data }, now, null);
      // Tope de horas extra dobles de la semana (ADR 0018).
      await this.overtimeWeek.afterExit(tx, companyId, open, now);
      return toRecordDto(
        { ...open, ...data },
        localDate(now, site.timezone),
        shift,
        { timezone: site.timezone, now, authorization },
        { commission, timezone: site.timezone, lateToleranceMin: site.lateToleranceMin },
      );
    });
  }

  /** La jornada de hoy del trabajador en esta sede y las anteriores que quedaron sin salida. */
  mine() {
    const { siteId, userId } = this.context();
    const now = this.clock.now();
    return this.db.run(async (tx, companyId) => {
      const site = await siteOrFail(tx, companyId, siteId);
      const shift = shiftOf(site);
      const today = localDate(now, site.timezone);
      const [record, open, day] = await Promise.all([
        tx.attendanceRecord.findFirst({ where: { companyId, siteId, userId, workDate: toDate(today) } }),
        tx.attendanceRecord.findMany({
          where: { companyId, siteId, userId, checkOutAt: null, workDate: { lt: toDate(today) } },
          orderBy: { workDate: 'desc' },
          take: 31,
        }),
        siteFor(tx, companyId, site, userId).then((s) => dayOf(tx, companyId, s, today)),
      ]);
      const auths = await tx.overtimeAuthorization.findMany({
        where: {
          companyId,
          userId,
          workDate: { in: [toDate(today), ...open.slice(0, 1).map((r) => r.workDate)] },
        },
      });
      const commissions = await tx.commission.findMany({
        where: {
          companyId,
          userId,
          cancelledAt: null,
          workDate: { in: [toDate(today), ...open.map((r) => r.workDate)] },
        },
      });
      const ot = (workDate: Date) => ({
        timezone: site.timezone,
        now,
        authorization: auths.find((a) => a.workDate.getTime() === workDate.getTime()) ?? null,
      });
      const cx = (workDate: Date) => ({
        commission: commissions.find((c) => c.workDate.getTime() === workDate.getTime()) ?? null,
        timezone: site.timezone,
        lateToleranceMin: site.lateToleranceMin,
      });
      const earlier = open.map((r) => toRecordDto(r, today, shift, ot(r.workDate), cx(r.workDate)));
      return {
        today,
        day,
        // Turno de noche: si hoy no ha entrado, se muestra la jornada de ayer que sigue abierta.
        record: record
          ? toRecordDto(record, today, shift, ot(record.workDate), cx(record.workDate))
          : (earlier.find((r) => r.status === 'open') ?? null),
        pendingExits: earlier.filter((r) => r.status === 'pending-exit'),
        /** Comisión de hoy, aunque aún no haya entrado (regla 11). */
        commission: commissions.find((c) => fromDate(c.workDate) === today)
          ? toCommissionDto(commissions.find((c) => fromDate(c.workDate) === today)!)
          : null,
      };
    });
  }
}
