import { createZodDto } from 'nestjs-zod';
import { NOTICE_KINDS } from '../push/notice-audience.js';
import { z } from 'zod';
import { DAILY_CODE_DEFAULT_TTL, DAILY_CODE_MAX_TTL, DAILY_CODE_MIN_TTL } from './rules/marking.js';
import { MONTH } from './rules/panel.js';
import type { IncidenceType } from './rules/payroll-incidences.js';

/** Errores de negocio con código estable, para que el frontend muestre el mensaje correcto. */
export const ATTENDANCE_ERRORS = {
  /** No hay una constancia con ese folio en el alcance de quien la busca (ADR 0030). */
  certificateNotFound: 'TEMPORA_CERTIFICATE_NOT_FOUND',
  /** Ya respondió la conformidad de esa constancia: para cambiarla, genera otra del periodo. */
  conformityAlreadyGiven: 'TEMPORA_CONFORMITY_ALREADY_GIVEN',
  siteNotConfigured: 'TEMPORA_SITE_NOT_CONFIGURED',
  codeInvalid: 'TEMPORA_CODE_INVALID',
  /** El código existió pero venció: el frontend ofrece "Registrar entrada tardía" (regla 10). */
  codeExpired: 'TEMPORA_CODE_EXPIRED',
  /** Entrada tardía con un código que no es de hoy. */
  codeNotToday: 'TEMPORA_CODE_NOT_TODAY',
  /** Entrada tardía con un código que sigue vigente: basta la entrada normal. */
  codeStillValid: 'TEMPORA_CODE_STILL_VALID',
  alreadyCheckedIn: 'TEMPORA_ALREADY_CHECKED_IN',
  notCheckedIn: 'TEMPORA_NOT_CHECKED_IN',
  alreadyCheckedOut: 'TEMPORA_ALREADY_CHECKED_OUT',
  /** Regla 7: la jornada abierta es de un día anterior; la corrige el líder. */
  exitPending: 'TEMPORA_EXIT_PENDING',
  earlyExitReasonRequired: 'TEMPORA_EARLY_EXIT_REASON_REQUIRED',
  /** Semana 3: panel, marcado manual y exportación. */
  dateInFuture: 'TEMPORA_DATE_IN_FUTURE',
  /** El líder no se marca a sí mismo a mano. */
  manualSelf: 'TEMPORA_MANUAL_SELF',
  /** La persona no está asignada a la sede (o no marca asistencia). */
  notSiteEmployee: 'TEMPORA_NOT_SITE_EMPLOYEE',
  /** La hora de un marcado manual está fuera de lo permitido (futuro, muy vieja, antes de la entrada). */
  manualTimeInvalid: 'TEMPORA_MANUAL_TIME_INVALID',
  /** Cerrar una salida pendiente exige la hora real de salida. */
  manualTimeRequired: 'TEMPORA_MANUAL_TIME_REQUIRED',
  rangeInvalid: 'TEMPORA_RANGE_INVALID',
  exportTooLarge: 'TEMPORA_EXPORT_TOO_LARGE',
  /** Semanas 5 y 6: horas extra, justificaciones, festivos (ADR 0014). */
  shiftRequired: 'TEMPORA_SHIFT_REQUIRED',
  overtimeInvalid: 'TEMPORA_OVERTIME_INVALID',
  overtimeClosed: 'TEMPORA_OVERTIME_CLOSED',
  overtimeAfterExit: 'TEMPORA_OVERTIME_AFTER_EXIT',
  overtimeNotFound: 'TEMPORA_OVERTIME_NOT_FOUND',
  justificationInvalid: 'TEMPORA_JUSTIFICATION_INVALID',
  justificationExists: 'TEMPORA_JUSTIFICATION_EXISTS',
  justificationNotFound: 'TEMPORA_JUSTIFICATION_NOT_FOUND',
  justificationResolved: 'TEMPORA_JUSTIFICATION_RESOLVED',
  justificationSelf: 'TEMPORA_JUSTIFICATION_SELF',
  /** Semana 10 (ADR 0019): quien responde no es la otra parte, o ya no se puede disputar. */
  justificationWrongParty: 'TEMPORA_JUSTIFICATION_WRONG_PARTY',
  justificationNotDisputable: 'TEMPORA_JUSTIFICATION_NOT_DISPUTABLE',
  justificationNotDisputed: 'TEMPORA_JUSTIFICATION_NOT_DISPUTED',
  holidayExists: 'TEMPORA_HOLIDAY_EXISTS',
  holidayNotFound: 'TEMPORA_HOLIDAY_NOT_FOUND',
  /** Semana 7: correcciones, revisión y avisos (ADR 0015). */
  recordNotFound: 'TEMPORA_RECORD_NOT_FOUND',
  /** Nadie corrige ni revisa su propia jornada. */
  correctionSelf: 'TEMPORA_CORRECTION_SELF',
  reviewSelf: 'TEMPORA_REVIEW_SELF',
  correctionInvalid: 'TEMPORA_CORRECTION_INVALID',
  /** La jornada cambió mientras se corregía o revisaba: hay que volver a cargarla. */
  recordChanged: 'TEMPORA_RECORD_CHANGED',
  nothingToReview: 'TEMPORA_NOTHING_TO_REVIEW',
  noticeNotFound: 'TEMPORA_NOTICE_NOT_FOUND',
  /** Semana 9: comisiones (regla 11, ADR 0018). */
  commissionInvalid: 'TEMPORA_COMMISSION_INVALID',
  /** Ya tiene una comisión vigente ese día: se cancela y se marca otra. */
  commissionExists: 'TEMPORA_COMMISSION_EXISTS',
  commissionNotFound: 'TEMPORA_COMMISSION_NOT_FOUND',
  commissionCancelled: 'TEMPORA_COMMISSION_CANCELLED',
  /** Semana 10: cambio de sede y encargado (ADR 0019). */
  transferInvalid: 'TEMPORA_TRANSFER_INVALID',
  /** Tiene una jornada abierta en la sede de origen: primero se cierra. */
  transferOpenJourney: 'TEMPORA_TRANSFER_OPEN_JOURNEY',
  /** Quien mueve no puede otorgar esos roles en la sede de destino (o quitarlos en la de origen). */
  grantForbidden: 'TEMPORA_GRANT_FORBIDDEN',
  actingLeaderInvalid: 'TEMPORA_ACTING_LEADER_INVALID',
  /** La sede ya tiene un encargado vigente: se revoca y se designa otro. */
  actingLeaderExists: 'TEMPORA_ACTING_LEADER_EXISTS',
  actingLeaderNotFound: 'TEMPORA_ACTING_LEADER_NOT_FOUND',
  actingLeaderEnded: 'TEMPORA_ACTING_LEADER_ENDED',
  /** Semana 11: cuadrillas (regla 16, ADR 0020). */
  crewExists: 'TEMPORA_CREW_EXISTS',
  crewNotFound: 'TEMPORA_CREW_NOT_FOUND',
  /** Una cuadrilla se borra vacía: primero se quita o se mueve a su gente. */
  crewNotEmpty: 'TEMPORA_CREW_NOT_EMPTY',
  crewMemberNotFound: 'TEMPORA_CREW_MEMBER_NOT_FOUND',
  /** ADR 0029: un marcaje sin conexión que llegó después de 72 horas. Lo registra el líder a mano. */
  offlineTooOld: 'TEMPORA_OFFLINE_TOO_OLD',
  /** La hora de un marcaje sin conexión es imposible (del futuro, o una salida antes de la entrada). */
  offlineTimeInvalid: 'TEMPORA_OFFLINE_TIME_INVALID',
} as const;

/** Ubicación del teléfono al marcar. Se lee solo en ese momento (regla 5). */
const LocationSchema = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  /** Precisión que reporta el navegador, en metros. Se guarda para revisar casos dudosos. */
  accuracyM: z.number().min(0).max(100_000).optional(),
});

export class CreateDailyCodeDto extends createZodDto(
  z.object({
    ttlMinutes: z
      .number()
      .int()
      .min(DAILY_CODE_MIN_TTL)
      .max(DAILY_CODE_MAX_TTL)
      .default(DAILY_CODE_DEFAULT_TTL),
  }),
) {}

export const DailyCodeSchema = z.object({
  id: z.string(),
  siteId: z.string(),
  code: z.string(),
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
});
export class DailyCodeDto extends createZodDto(DailyCodeSchema) {}

export class CheckInDto extends createZodDto(
  z.object({
    code: z
      .string()
      .trim()
      .regex(/^\d{6}$/, 'El código tiene 6 dígitos'),
    /** null o ausente si el teléfono no dio ubicación: el registro queda "por revisar", no se rechaza. */
    location: LocationSchema.nullable().default(null),
  }),
) {}

const CheckOutSchema = z.object({
  location: LocationSchema.nullable().default(null),
  /** Motivo; obligatorio en una salida anticipada (regla 6). */
  reason: z.string().trim().min(3).max(500).nullable().default(null),
});
export class CheckOutDto extends createZodDto(CheckOutSchema) {}

/** La llave de los códigos sin conexión del líder (ADR 0029). Solo para quien tiene `daily-code:show`. */
export class OfflineKeyDto extends createZodDto(
  z.object({
    keyId: z.string(),
    siteId: z.string(),
    /** 32 bytes en base64url. El teléfono la guarda y calcula con ella el código de cada 10 minutos. */
    secret: z.string(),
    periodSeconds: z.number().int(),
    digits: z.number().int(),
    /** Después de esta hora los códigos de esta llave ya no sirven; el teléfono pide otra antes. */
    validUntil: z.iso.datetime(),
    /** Hora del servidor, para que el teléfono note si su reloj está mal. */
    serverTime: z.iso.datetime(),
  }),
) {}

/** Lo que el teléfono sabe de su reloj al enviar un marcaje hecho sin conexión (ADR 0029). */
const OfflineMarkSchema = z.object({
  /** Hora del teléfono al marcar. */
  capturedAt: z.iso.datetime({ offset: true }),
  clock: z
    .object({
      /** Milisegundos del reloj monotónico entre el marcaje y el envío; null si la app se cerró en medio. */
      elapsedMs: z
        .number()
        .int()
        .min(0)
        .max(30 * 24 * 3_600_000)
        .nullable()
        .default(null),
      /** Última hora del servidor que vio el teléfono antes de marcar. */
      lastServerAt: z.iso.datetime({ offset: true }).nullable().default(null),
      /** La app vio la hora del teléfono moverse hacia atrás. */
      clockJumped: z.boolean().default(false),
    })
    .default({ elapsedMs: null, lastServerAt: null, clockJumped: false }),
});

export class OfflineCheckInDto extends createZodDto(
  z.object({
    code: z
      .string()
      .trim()
      .regex(/^\d{6}$/, 'El código tiene 6 dígitos'),
    location: LocationSchema.nullable().default(null),
    ...OfflineMarkSchema.shape,
  }),
) {}

export class OfflineCheckOutDto extends createZodDto(
  z.object({ ...CheckOutSchema.shape, ...OfflineMarkSchema.shape }),
) {}

/** Cómo es un día en la sede (reglas 15 y 16). */
export const DayInfoSchema = z.object({
  /** holiday > rest > sunday > ordinary. */
  dayType: z.enum(['ordinary', 'sunday', 'rest', 'holiday']),
  /** También es domingo (prima dominical), aunque sea descanso o festivo. */
  sunday: z.boolean(),
  holidayName: z.string().nullable(),
  /** ¿Se espera que trabaje ese día? (ordinario, o domingo que no es descanso). */
  workday: z.boolean(),
});

export const OvertimeAuthorizationSchema = z.object({
  id: z.string(),
  siteId: z.string(),
  userId: z.string(),
  workDate: z.string(),
  /** Hasta qué hora; null: jornada abierta hasta que el líder la cierre. */
  until: z.iso.datetime().nullable(),
  /** Hasta cuándo vale de verdad: la primera entre `until` y el cierre; null si sigue abierta. */
  effectiveUntil: z.iso.datetime().nullable(),
  reason: z.string(),
  authorizedBy: z.string(),
  authorizedAt: z.iso.datetime(),
  closedBy: z.string().nullable(),
  closedAt: z.iso.datetime().nullable(),
});
export type OvertimeAuthorization = z.infer<typeof OvertimeAuthorizationSchema>;

/** Horas extra de una jornada (regla 9). Dobles y triples son de la semana: GET .../overtime/week. */
export const OvertimeSchema = z.object({
  /** Cierre oficial del turno de ese día. */
  scheduledEnd: z.iso.datetime(),
  /** true: la jornada sigue abierta y los minutos se cuentan hasta ahora. */
  inProgress: z.boolean(),
  /** Minutos después del cierre oficial. Null si quedó sin salida (no se sabe). */
  extraMinutes: z.number().int().nullable(),
  authorizedMinutes: z.number().int().nullable(),
  /** "Tiempo no autorizado" para revisión. Se trabajó: nómina decide (pendientes legales, 5). */
  unauthorizedMinutes: z.number().int().nullable(),
  authorization: OvertimeAuthorizationSchema.nullable(),
});
export type Overtime = z.infer<typeof OvertimeSchema>;

export const CommissionSchema = z.object({
  id: z.string(),
  siteId: z.string(),
  userId: z.string(),
  workDate: z.string(),
  startsAt: z.iso.datetime(),
  /** Null: hasta el cierre del turno. */
  endsAt: z.iso.datetime().nullable(),
  reason: z.string(),
  assignedBy: z.string(),
  assignedAt: z.iso.datetime(),
  /** Una comisión cancelada ya no cuenta, pero se conserva. */
  cancelledAt: z.iso.datetime().nullable(),
  cancelledBy: z.string().nullable(),
  cancelReason: z.string().nullable(),
});
export type Commission = z.infer<typeof CommissionSchema>;
export const AttendanceRecordSchema = z.object({
  id: z.string(),
  siteId: z.string(),
  userId: z.string(),
  /** Día de jornada en la zona de la sede, "YYYY-MM-DD". */
  workDate: z.string(),
  /** open: falta la salida; pending-exit: quedó sin salida un día anterior (regla 7); closed. */
  status: z.enum(['open', 'pending-exit', 'closed']),
  checkInAt: z.iso.datetime(),
  checkInDistanceM: z.number().int().nullable(),
  /** self: el trabajador, con código y ubicación; manual: el líder por él (ADR 0013). */
  checkInSource: z.enum(['self', 'manual']),
  /** Quién registró una entrada manual, y por qué. */
  checkInBy: z.string().nullable(),
  checkInComment: z.string().nullable(),
  /**
   * Retardo (regla 10): pasó de la entrada oficial más la tolerancia de la sede, en día laborable,
   * y no lo excusa una comisión (regla 11).
   */
  late: z.boolean(),
  /** Al entrar contó como retardo, pero estaba en comisión desde el inicio del turno (ADR 0018). */
  lateExcused: z.boolean(),
  /** Minutos después de la entrada oficial (0 si llegó antes). Null si la sede no tenía horario. */
  lateMinutes: z.number().int().nullable(),
  /** Entró con "Registrar entrada tardía" (código de hoy ya vencido). */
  checkInCodeExpired: z.boolean(),
  /**
   * Entrada hecha sin conexión (ADR 0029): cuándo llegó al servidor (checkInAt es la hora del teléfono).
   * Null si se marcó en línea.
   */
  checkInReceivedAt: z.iso.datetime().nullable(),
  /** Qué tan creíble es la hora del teléfono: ok, mismatch (no cuadra) o unverified. Null en línea. */
  checkInClock: z.enum(['ok', 'mismatch', 'unverified']).nullable(),
  checkOutAt: z.iso.datetime().nullable(),
  checkOutDistanceM: z.number().int().nullable(),
  checkOutKind: z.enum(['regular', 'early']).nullable(),
  checkOutReason: z.string().nullable(),
  checkOutSource: z.enum(['self', 'manual']).nullable(),
  checkOutBy: z.string().nullable(),
  checkOutComment: z.string().nullable(),
  /** Salida hecha sin conexión: cuándo llegó y qué tan creíble es la hora. Null en línea o sin salida. */
  checkOutReceivedAt: z.iso.datetime().nullable(),
  checkOutClock: z.enum(['ok', 'mismatch', 'unverified']).nullable(),
  /** Minutos entre entrada y salida; null sin salida. */
  workedMinutes: z.number().int().nullable(),
  /** Hay algún motivo de revisión que el líder aún no revisa. */
  needsReview: z.boolean(),
  /** Todos los motivos, revisados o no (son evidencia: no se borran). */
  reviewReasons: z.array(z.string()),
  /** Los que ya revisó el líder; los demás siguen pendientes. */
  reviewedReasons: z.array(z.string()),
  reviewedAt: z.iso.datetime().nullable(),
  reviewedBy: z.string().nullable(),
  reviewComment: z.string().nullable(),
  /** Última corrección de horas (el historial está en GET .../records/:id). */
  correctedAt: z.iso.datetime().nullable(),
  correctedBy: z.string().nullable(),
  /** Comisión vigente de ese día (regla 11), si la hay. */
  commission: CommissionSchema.nullable(),
  /** Null si la sede no tiene horario (sin cierre oficial no hay horas extra). */
  overtime: OvertimeSchema.nullable(),
});
export type AttendanceRecord = z.infer<typeof AttendanceRecordSchema>;
export class AttendanceRecordDto extends createZodDto(AttendanceRecordSchema) {}

export class MyAttendanceDto extends createZodDto(
  z.object({
    /** Día de hoy en la sede. */
    today: z.string(),
    /** Si hoy es ordinario, domingo, descanso o festivo. */
    day: DayInfoSchema,
    /** La jornada de hoy, o null si aún no entra. */
    record: AttendanceRecordSchema.nullable(),
    /** Jornadas anteriores sin salida: las corrige el líder. */
    pendingExits: z.array(AttendanceRecordSchema),
    /** Si hoy está en comisión (regla 11), aunque aún no haya entrado. */
    commission: CommissionSchema.nullable(),
  }),
) {}

// ---------------------------------------------------------------------------------------------
// Semana 3: panel del líder, marcado manual, calendario y exportación.

const DateString = z.iso.date();

/** Comentario obligatorio de todo marcado manual (regla 13). */
const Comment = z.string().trim().min(5, 'Escribe un comentario de al menos 5 letras').max(500);

/** Hora de un marcado manual. Sin ella, la del servidor. Nunca en el futuro (lo revisa el servicio). */
const ManualAt = z.iso.datetime({ offset: true }).nullable().default(null);

export class DayQueryDto extends createZodDto(
  z.object({
    /** Día en la zona de la sede. Sin él, hoy. */
    date: DateString.optional(),
  }),
) {}

export const PersonSchema = z.object({
  userId: z.string(),
  name: z.string(),
  phoneNumber: z.string().nullable(),
  email: z.string().nullable(),
});

export const PanelEntrySchema = z.object({
  person: PersonSchema,
  /** false: marcó en la sede ese día pero ya no está asignada a ella. */
  onRoster: z.boolean(),
  /**
   * missing: no ha entrado; commission: en comisión sin marcar (no es falta); day-off: descansa (su
   * cuadrilla o la sede) o es festivo y no marcó; o el estado de su jornada.
   */
  status: z.enum(['missing', 'commission', 'day-off', 'open', 'pending-exit', 'closed']),
  /** Minutos después de la entrada oficial (0 si llegó antes). Null sin horario o sin entrada. */
  minutesAfterStart: z.number().int().nullable(),
  /** Retardo de su entrada (sin el que excusa una comisión). */
  late: z.boolean(),
  /** Entrada o salida registrada por el líder. */
  manual: z.boolean(),
  record: AttendanceRecordSchema.nullable(),
  /** Su comisión de ese día (regla 11), si la hay. */
  commission: CommissionSchema.nullable(),
});

/** Conteos de un día en una sede (o la suma de varias). */
export const DaySummarySchema = z.object({
  expected: z.number().int(),
  arrived: z.number().int(),
  missing: z.number().int(),
  /** En comisión sin jornada marcada (regla 11). */
  commission: z.number().int(),
  /** Sin jornada en su descanso o en festivo (ADR 0020). */
  dayOff: z.number().int(),
  open: z.number().int(),
  closed: z.number().int(),
  pendingExit: z.number().int(),
  needsReview: z.number().int(),
  manual: z.number().int(),
  late: z.number().int(),
});

export class SiteDayDto extends createZodDto(
  z.object({
    siteId: z.string(),
    date: z.string(),
    today: z.string(),
    timezone: z.string(),
    shift: z.object({ start: z.string(), end: z.string() }).nullable(),
    lateToleranceMin: z.number().int(),
    /** En un descanso o festivo, quien "falta" no tenía que venir. */
    day: DayInfoSchema,
    summary: DaySummarySchema,
    /** Primero quien falta, luego quien está dentro, luego quien ya salió; por nombre. */
    entries: z.array(PanelEntrySchema),
    /** Jornadas de días anteriores (hasta 31) que quedaron sin salida: las cierra el líder. */
    pendingExits: z.array(PanelEntrySchema),
  }),
) {}

export class ManualCheckInDto extends createZodDto(
  z.object({
    /** Usuario de Axeda asignado a la sede. */
    userId: z.string().min(1).max(128),
    comment: Comment,
    /** Hora real de llegada si el líder la registra después (hasta 7 días atrás). */
    at: ManualAt,
  }),
) {}

export class ManualCheckOutDto extends createZodDto(
  z.object({
    userId: z.string().min(1).max(128),
    comment: Comment,
    /** Hora real de salida. Obligatoria para cerrar una salida pendiente de otro día. */
    at: ManualAt,
    /** Jornada a cerrar. Sin ella, la más reciente sin salida. */
    workDate: DateString.nullable().default(null),
  }),
) {}

export class CalendarQueryDto extends createZodDto(
  z.object({
    /** "YYYY-MM" en la zona de la sede. Sin él, el mes actual. */
    month: z.string().regex(MONTH, 'Mes con formato YYYY-MM').optional(),
  }),
) {}

export class CalendarDto extends createZodDto(
  z.object({
    siteId: z.string(),
    userId: z.string(),
    month: z.string(),
    today: z.string(),
    days: z.array(
      z.object({
        date: z.string(),
        /**
         * no-record: día laborable pasado sin jornada (falta);
         * day-off: descanso o festivo sin jornada; not-started: antes de que la persona entrara a la sede
         * (no es falta); future: aún no llega.
         */
        status: z.enum([
          'open',
          'pending-exit',
          'closed',
          'commission',
          'no-record',
          'day-off',
          'not-started',
          'future',
        ]),
        ...DayInfoSchema.shape,
        record: AttendanceRecordSchema.nullable(),
        /** Comisión vigente del día (regla 11). Con status "commission", cuenta como día trabajado. */
        commission: CommissionSchema.nullable(),
        justifications: z.array(
          z.object({
            id: z.string(),
            kind: z.enum(['late', 'early-exit', 'absence']),
            status: z.enum(['pending', 'approved', 'rejected', 'disputed']),
          }),
        ),
      }),
    ),
    totals: z.object({
      daysWorked: z.number().int(),
      /** Días en comisión sin jornada marcada: cuentan como trabajados (regla 11). */
      commissionDays: z.number().int(),
      workedMinutes: z.number().int(),
      pendingExits: z.number().int(),
      needsReview: z.number().int(),
      manual: z.number().int(),
      /** Días laborables pasados sin jornada. */
      noRecord: z.number().int(),
      late: z.number().int(),
      sundaysWorked: z.number().int(),
      restDaysWorked: z.number().int(),
      holidaysWorked: z.number().int(),
      overtimeAuthorizedMinutes: z.number().int(),
      overtimeUnauthorizedMinutes: z.number().int(),
    }),
  }),
) {}

export class ExportQueryDto extends createZodDto(
  z.object({
    /** Primer día, "YYYY-MM-DD" (fecha de jornada en la zona de cada sede). */
    from: DateString,
    /** Último día, incluido. Hasta 62 días después de from. */
    to: DateString,
  }),
) {}

// ---------------------------------------------------------------------------------------------
// Semanas 5 y 6: horas extra, justificaciones y festivos (ADR 0014).

const Reason = z.string().trim().min(5, 'Escribe un motivo de al menos 5 letras').max(500);

export class AuthorizeOvertimeDto extends createZodDto(
  z.object({
    /** Trabajador de la sede. */
    userId: z.string().min(1).max(128),
    /** Día de jornada; sin él, hoy. Se autoriza antes (hasta 7 días) o en vivo (hoy, o ayer en turno de noche). */
    workDate: DateString.nullable().default(null),
    /** Hasta qué hora. null: jornada abierta, hasta que el líder la cierre. */
    until: z.iso.datetime({ offset: true }).nullable().default(null),
    reason: Reason,
  }),
) {}
export class OvertimeAuthorizationDto extends createZodDto(OvertimeAuthorizationSchema) {}

export class OvertimeDayDto extends createZodDto(
  z.object({
    siteId: z.string(),
    date: z.string(),
    items: z.array(
      z.object({
        person: PersonSchema,
        authorization: OvertimeAuthorizationSchema,
        /** La jornada de ese día, si ya entró (con sus minutos de horas extra). */
        record: AttendanceRecordSchema.nullable(),
      }),
    ),
  }),
) {}

export const JustificationSchema = z.object({
  id: z.string(),
  siteId: z.string(),
  userId: z.string(),
  workDate: z.string(),
  kind: z.enum(['late', 'early-exit', 'absence']),
  attendanceRecordId: z.string().nullable(),
  reason: z.string(),
  /** worker: la escribió el trabajador (la confirma o rechaza el líder); leader: el líder por él (la confirma o disputa el trabajador). */
  author: z.enum(['worker', 'leader']),
  submittedBy: z.string(),
  submittedAt: z.iso.datetime(),
  /** disputed: en disputa, espera a Recursos Humanos (regla 12, ADR 0019). */
  status: z.enum(['pending', 'approved', 'rejected', 'disputed']),
  /** La otra parte que la confirmó o la rechazó. */
  resolvedBy: z.string().nullable(),
  resolvedAt: z.iso.datetime().nullable(),
  resolutionComment: z.string().nullable(),
  disputedBy: z.string().nullable(),
  disputedAt: z.iso.datetime().nullable(),
  disputeComment: z.string().nullable(),
  /** Decisión final de Recursos Humanos. */
  arbitratedBy: z.string().nullable(),
  arbitratedAt: z.iso.datetime().nullable(),
  arbitrationComment: z.string().nullable(),
  /** El trabajador puede disputarla ahora (lo que escribió el líder, o el rechazo de lo suyo). */
  disputable: z.boolean(),
});
export class JustificationDto extends createZodDto(JustificationSchema) {}

export class SubmitJustificationDto extends createZodDto(
  z.object({
    workDate: DateString,
    /** late: retardo; early-exit: salida anticipada; absence: falta (día laborable sin jornada). */
    kind: z.enum(['late', 'early-exit', 'absence']),
    reason: Reason,
  }),
) {}

export class ApproveJustificationDto extends createZodDto(
  z.object({ comment: z.string().trim().min(1).max(500).nullable().default(null) }),
) {}
export class RejectJustificationDto extends createZodDto(z.object({ comment: Reason })) {}

export class JustificationQueryDto extends createZodDto(
  z.object({
    status: z.enum(['pending', 'approved', 'rejected', 'disputed']).optional(),
    /** Rango de días de jornada; por omisión, los últimos 31 días. */
    from: DateString.optional(),
    to: DateString.optional(),
  }),
) {}

/** El líder escribe la justificación de un trabajador; el trabajador la confirma o la disputa. */
export class SubmitForWorkerDto extends createZodDto(
  z.object({
    userId: z.string().min(1).max(128),
    workDate: DateString,
    kind: z.enum(['late', 'early-exit', 'absence']),
    reason: Reason,
  }),
) {}

/** El trabajador lleva la justificación a Recursos Humanos, con su motivo. */
export class DisputeJustificationDto extends createZodDto(z.object({ comment: Reason })) {}

/** Recursos Humanos decide: aprobada o rechazada, con comentario. Es final. */
export class ArbitrateJustificationDto extends createZodDto(
  z.object({ decision: z.enum(['approved', 'rejected']), comment: Reason }),
) {}

export class DisputedListDto extends createZodDto(
  z.object({
    items: z.array(JustificationSchema.extend({ person: PersonSchema, siteName: z.string() })),
    /** Hay más de las que caben en la lista (las más viejas primero): acota con filtros. */
    hasMore: z.boolean(),
  }),
) {}

export class JustificationListDto extends createZodDto(
  z.object({
    items: z.array(JustificationSchema.extend({ person: PersonSchema })),
    /** Hay más de las que caben en la lista: acota con `from`, `to` o `status`. */
    hasMore: z.boolean(),
  }),
) {}

export const HolidaySchema = z.object({
  id: z.string(),
  /** Null: vale en todas las sedes de la compañía. */
  siteId: z.string().nullable(),
  date: z.string(),
  name: z.string(),
  source: z.enum(['statutory', 'custom']),
  createdBy: z.string(),
  createdAt: z.iso.datetime(),
});
export class HolidayDto extends createZodDto(HolidaySchema) {}
export class HolidayListDto extends createZodDto(z.object({ items: z.array(HolidaySchema) })) {}

export class CreateHolidayDto extends createZodDto(
  z.object({ date: DateString, name: z.string().trim().min(2).max(120) }),
) {}
export class StatutoryHolidaysDto extends createZodDto(
  z.object({ year: z.number().int().min(2026).max(2100) }),
) {}
export class HolidayQueryDto extends createZodDto(
  z.object({ year: z.coerce.number().int().min(2000).max(2100).optional() }),
) {}

// ---------------------------------------------------------------------------------------------
// Semana 7: corrección de horas, revisión de jornadas y avisos al líder (ADR 0015).

export class CorrectRecordDto extends createZodDto(
  z
    .object({
      /** Nueva hora de entrada, del mismo día de jornada. Sin ella, no cambia. */
      checkInAt: z.iso.datetime({ offset: true }).nullable().default(null),
      /** Nueva hora de salida (solo si ya tiene salida; si no, es marcado manual). Sin ella, no cambia. */
      checkOutAt: z.iso.datetime({ offset: true }).nullable().default(null),
      /** Por qué se corrige (regla 13). */
      comment: Comment,
    })
    .refine((b) => b.checkInAt !== null || b.checkOutAt !== null, {
      message: 'Indica la hora de entrada o de salida que corriges',
      path: ['checkInAt'],
    }),
) {}

export class ReviewRecordDto extends createZodDto(
  z.object({
    /** Qué se revisó (por ejemplo, "Estaba en la nave 2, fuera del radio"). Opcional. */
    comment: z.string().trim().min(1).max(500).nullable().default(null),
  }),
) {}

export const CorrectionSchema = z.object({
  id: z.string(),
  correctedBy: z.string(),
  correctedAt: z.iso.datetime(),
  checkInBefore: z.iso.datetime(),
  checkInAfter: z.iso.datetime(),
  checkOutBefore: z.iso.datetime().nullable(),
  checkOutAfter: z.iso.datetime().nullable(),
  comment: z.string(),
});

export class RecordDetailDto extends createZodDto(
  z.object({
    person: PersonSchema,
    record: AttendanceRecordSchema,
    /** Historial de correcciones, de la más vieja a la más reciente. */
    corrections: z.array(CorrectionSchema),
  }),
) {}

export class ReviewQueryDto extends createZodDto(
  z.object({
    /** Rango de días de jornada; por omisión, los últimos 15 días (los que aún se corrigen). */
    from: DateString.optional(),
    to: DateString.optional(),
  }),
) {}

export class ReviewQueueDto extends createZodDto(
  z.object({
    siteId: z.string(),
    from: z.string(),
    to: z.string(),
    /** Jornadas con motivos sin revisar, de la más vieja a la más reciente. */
    items: z.array(
      z.object({
        person: PersonSchema,
        /** Los motivos que faltan por revisar. */
        pendingReasons: z.array(z.string()),
        record: AttendanceRecordSchema,
      }),
    ),
    /** Hay más jornadas por revisar que las mostradas: acota el rango con `from` y `to`. */
    hasMore: z.boolean(),
  }),
) {}

export const NoticeSchema = z.object({
  id: z.string(),
  siteId: z.string(),
  /**
   * attendance-review: una jornada quedó por revisar; justification: llegó una justificación;
   * overtime-limit: alguien se acerca o llegó al tope de horas extra dobles de la semana (ADR 0018);
   * justification-dispute: un trabajador llevó una justificación a RH; site-change: alguien llegó o se
   * fue de la sede; acting-leader: se designó o revocó un encargado (ADR 0019); record-disagreement: un
   * trabajador no está de acuerdo con su constancia (ADR 0030). Los de Recursos Humanos y del
   * administrador los genera una revisión periódica (ADR 0031): absence-streak, payroll-close,
   * pending-consent, stale-invitation, site-without-leader, no-daily-code, daily-summary,
   * unusual-corrections, repeated-far-marks y plan-limit. Cada quien ve solo los de su rol.
   */
  kind: z.enum(NOTICE_KINDS),
  /** De quién trata. Null en un aviso de la sede o de la compañía (ADR 0031). */
  person: PersonSchema.nullable(),
  workDate: z.string(),
  attendanceRecordId: z.string().nullable(),
  justificationId: z.string().nullable(),
  /**
   * Motivos de revisión pendientes, el tipo de justificación (late, early-exit, absence) o, en
   * overtime-limit, el nivel ("near" o "reached"). En overtime-limit, workDate es el inicio de la
   * semana de nómina y attendanceRecordId la jornada que lo causó. En site-change: ["in" u "out",
   * sede de origen, sede de destino]; en acting-leader: ["designated" o "revoked", hasta cuándo]; en
   * record-disagreement (ADR 0030): [folio, desde, hasta, comentario] y workDate es el primer día.
   * ADR 0031 (workDate entre paréntesis): absence-streak [días seguidos, último día] (el primer día);
   * payroll-close [jornadas por revisar, último día de la semana] (inicio de la semana de nómina);
   * pending-consent [sin aviso de privacidad, sin acuerdo del registro] (inicio de la semana);
   * stale-invitation [invitaciones sin aceptar] (inicio de la semana); site-without-leader [] (inicio de
   * la semana); no-daily-code [hora de entrada] (el día); daily-summary [faltas, por revisar] (el día);
   * unusual-corrections [marcajes manuales, correcciones] (inicio de la semana); repeated-far-marks
   * [veces] (inicio de la semana); plan-limit ["workers" o "sites", "near" o "reached", en uso, límite]
   * (primer día del mes).
   */
  detail: z.array(z.string()),
  createdAt: z.iso.datetime(),
  /** Última vez que cambió (una salida puede agregar motivos al mismo aviso). */
  updatedAt: z.iso.datetime(),
  /** Null mientras esté pendiente. */
  readAt: z.iso.datetime().nullable(),
  readBy: z.string().nullable(),
});
export class NoticeDto extends createZodDto(NoticeSchema) {}

export class NoticeQueryDto extends createZodDto(
  z.object({
    /** open: pendientes (por omisión); all: también los atendidos de los últimos 31 días. */
    status: z.enum(['open', 'all']).default('open'),
  }),
) {}

export class NoticeListDto extends createZodDto(
  z.object({
    /** Cuántos siguen pendientes en la sede. */
    open: z.number().int(),
    /** Los más recientes primero, hasta 200. */
    items: z.array(NoticeSchema),
  }),
) {}

// ---------------------------------------------------------------------------------------------
// Semana 9: dobles y triples, semana de nómina, comisiones (ADR 0018).

/** Un campo por tipo de incidencia (ADR 0032). */
const payrollCodesShape = <T extends z.ZodType>(field: T) =>
  z.object({
    absence: field,
    justifiedAbsence: field,
    late: field,
    overtimeDouble: field,
    overtimeTriple: field,
    sundayPremium: field,
    restWorked: field,
    holidayWorked: field,
  } satisfies Record<IncidenceType, T>);

export const CompanySettingsSchema = z.object({
  companyId: z.string(),
  /** Primer día de la semana de nómina: 0 = domingo ... 6 = sábado. Por omisión 1, lunes. */
  payrollWeekStart: z.number().int(),
  /**
   * Clave de cada incidencia en el sistema de nómina (ADR 0032), para los archivos de CONTPAQi y NOI:
   * falta, falta justificada, retardo, horas dobles, horas triples, domingo trabajado, descanso y festivo
   * trabajados. Las que no se han cambiado valen las de omisión.
   */
  payrollCodes: payrollCodesShape(z.string()),
  /** Null mientras no se haya cambiado nada (valen los de omisión). */
  updatedAt: z.iso.datetime().nullable(),
  updatedBy: z.string().nullable(),
});
export class CompanySettingsDto extends createZodDto(CompanySettingsSchema) {}

const PayrollCode = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_.-]{1,20}$/, 'hasta 20 letras, números, punto o guion');
export class UpdateCompanySettingsDto extends createZodDto(
  z
    .object({
      payrollWeekStart: z.number().int().min(0).max(6).optional(),
      /** Solo las claves que cambian; las demás se quedan. */
      payrollCodes: payrollCodesShape(PayrollCode.optional()).strict().optional(),
    })
    .refine((v) => v.payrollWeekStart !== undefined || v.payrollCodes !== undefined, {
      message: 'Manda al menos un ajuste',
    }),
) {}

/** Archivo de incidencias para el sistema de nómina (ADR 0032). */
export class PayrollExportQueryDto extends createZodDto(
  z.object({
    /** Primer día, "YYYY-MM-DD". */
    from: DateString,
    /** Último día, incluido. Hasta 62 días después de from. */
    to: DateString,
    /** contpaqi: CONTPAQi Nóminas; noi: Aspel NOI. */
    system: z.enum(['contpaqi', 'noi']),
  }),
) {}

const IncidenceTotals = z.object({
  /** Días. */
  absence: z.number(),
  justifiedAbsence: z.number(),
  late: z.number(),
  /** Horas, con dos decimales. */
  overtimeDouble: z.number(),
  overtimeTriple: z.number(),
  /** Días. */
  sundayPremium: z.number(),
  restWorked: z.number(),
  holidayWorked: z.number(),
});

/** El periodo antes de descargar: lo que llevan los archivos de nómina, sumado, y lo que falta revisar. */
export class ExportPreviewDto extends createZodDto(
  z.object({
    from: z.string(),
    to: z.string(),
    /** Personas del alcance: las que están en sus sedes y las que tienen jornadas en el periodo. */
    people: z.number().int(),
    /** Jornadas del periodo. */
    records: z.number().int(),
    totals: IncidenceTotals,
    /** Lo que conviene resolver antes de importar, por persona. */
    warnings: z.array(
      z.object({
        kind: z.enum(['no-code', 'pending-justification', 'open-record', 'review']),
        name: z.string(),
        siteName: z.string(),
        dates: z.array(z.string()),
      }),
    ),
  }),
) {}

// ---------------------------------------------------------------------------------------------
// Concentrado de horas del periodo (apartado Horas del gestor). Solo minutos y días, nunca dinero.

const int = z.number().int();
const HoursCountsSchema = z.object({
  /** Jornadas con entrada. */
  records: int,
  workedMinutes: int,
  /** Trabajadas menos extra. */
  normalMinutes: int,
  /** Después del cierre oficial del turno, autorizadas o no: dobles más triples (regla 15). */
  extraMinutes: int,
  doubleMinutes: int,
  tripleMinutes: int,
  /** De las extra, las que no tenían autorización. */
  unauthorizedMinutes: int,
  /** Días laborables sin jornada ni comisión, sin justificación aprobada. */
  absences: int,
  justifiedAbsences: int,
  /** Retardos sin justificación aprobada. */
  late: int,
  sundays: int,
  restWorked: int,
  holidaysWorked: int,
  commissionMinutes: int,
});
const HoursTotalsSchema = HoursCountsSchema.extend({ people: int });

export class HoursSummaryDto extends createZodDto(
  z.object({
    from: z.string(),
    to: z.string(),
    totals: HoursTotalsSchema,
    /** De la sede con más horas a la de menos. */
    sites: z.array(
      HoursTotalsSchema.extend({
        siteId: z.string(),
        siteName: z.string(),
        /** Por equipo, si la sede los usa; crewId null es quien no está en ninguno. */
        byCrew: z.array(HoursTotalsSchema.extend({ crewId: z.string().nullable(), name: z.string() })),
        /** De más horas extra a menos. */
        byPerson: z.array(
          HoursCountsSchema.extend({
            userId: z.string(),
            name: z.string(),
            crewId: z.string().nullable(),
          }),
        ),
      }),
    ),
  }),
) {}

const OvertimeTotalsSchema = z.object({
  /** Todo lo trabajado después del cierre oficial, autorizado o no (se paga igual). */
  extraMinutes: z.number().int(),
  authorizedMinutes: z.number().int(),
  unauthorizedMinutes: z.number().int(),
  /** Dobles: hasta 3 horas por día y 9 por semana (regla 15). */
  doubleMinutes: z.number().int(),
  /** Lo que pasa de esos topes. */
  tripleMinutes: z.number().int(),
});

export const OvertimeWeekPersonSchema = z.object({
  person: PersonSchema,
  /** Días de la semana con jornada y horario, en cualquier sede de la compañía. */
  days: z.array(
    z.object({
      date: z.string(),
      siteId: z.string(),
      /** La jornada sigue abierta: sus minutos se cuentan hasta ahora y pueden crecer. */
      inProgress: z.boolean(),
      ...OvertimeTotalsSchema.shape,
    }),
  ),
  totals: OvertimeTotalsSchema,
  /** Minutos dobles que le quedan en la semana (sin contar el tope de 3 horas del día). */
  doubleRemainingMinutes: z.number().int(),
  /** ok; near: le quedan 60 minutos dobles o menos; reached: ya tiene triples. */
  limit: z.enum(['ok', 'near', 'reached']),
});

export class OvertimeWeekDto extends createZodDto(
  z.object({
    siteId: z.string(),
    weekStart: z.string(),
    weekEnd: z.string(),
    payrollWeekStart: z.number().int(),
    limits: z.object({
      doublePerDayMinutes: z.number().int(),
      doublePerWeekMinutes: z.number().int(),
      nearLimitMinutes: z.number().int(),
    }),
    /** Quienes tienen jornada en la sede esa semana. Los de tope alcanzado primero. */
    items: z.array(OvertimeWeekPersonSchema),
  }),
) {}

export class CommissionDto extends createZodDto(CommissionSchema) {}

export class AssignCommissionDto extends createZodDto(
  z.object({
    /** Trabajador de la sede. */
    userId: z.string().min(1).max(128),
    /** Día de jornada; sin él, el de `startsAt` en la zona de la sede. */
    workDate: DateString.nullable().default(null),
    /** Desde qué hora está en comisión (regla 11: "con motivo y hora"). */
    startsAt: z.iso.datetime({ offset: true }),
    /** Hasta qué hora; null: hasta el cierre del turno. */
    endsAt: z.iso.datetime({ offset: true }).nullable().default(null),
    reason: Reason,
  }),
) {}

export class CancelCommissionDto extends createZodDto(z.object({ reason: Reason })) {}

export class CommissionListDto extends createZodDto(
  z.object({
    siteId: z.string(),
    date: z.string(),
    /** Vigentes y canceladas del día. */
    items: z.array(z.object({ person: PersonSchema, commission: CommissionSchema })),
  }),
) {}

// ---------------------------------------------------------------------------------------------
// Semana 10: cambio de sede y encargado (ADR 0019).

export const SiteTransferSchema = z.object({
  id: z.string(),
  userId: z.string(),
  fromSiteId: z.string(),
  toSiteId: z.string(),
  /** Roles que se movieron (p. ej. "worker"). El de encargado no se mueve: se quita. */
  roleKeys: z.array(z.string()),
  reason: z.string(),
  movedBy: z.string(),
  movedAt: z.iso.datetime(),
});
export class SiteTransferDto extends createZodDto(SiteTransferSchema) {}

export class TransferEmployeeDto extends createZodDto(
  z.object({
    /** Sede de destino, de la misma compañía y ya configurada en Tempora. */
    toSiteId: z.string().min(1).max(128),
    reason: Reason,
  }),
) {}

/** Filtro del historial de cambios de sede. */
export class SiteTransferQueryDto extends createZodDto(
  z.object({ userId: z.string().min(1).max(128).optional() }),
) {}

export class SiteTransferListDto extends createZodDto(
  z.object({
    items: z.array(
      SiteTransferSchema.extend({
        person: PersonSchema,
        fromSiteName: z.string(),
        toSiteName: z.string(),
      }),
    ),
  }),
) {}

export const ActingLeaderSchema = z.object({
  id: z.string(),
  siteId: z.string(),
  userId: z.string(),
  designatedBy: z.string(),
  designatedAt: z.iso.datetime(),
  /** Hasta cuándo es encargado (a lo más el fin del día o del turno). */
  until: z.iso.datetime(),
  reason: z.string(),
  revokedAt: z.iso.datetime().nullable(),
  revokedBy: z.string().nullable(),
  revokeReason: z.string().nullable(),
  /** Vigente ahora: no se revocó y no ha vencido. */
  active: z.boolean(),
});
export class ActingLeaderDto extends createZodDto(ActingLeaderSchema) {}

export class DesignateActingLeaderDto extends createZodDto(
  z.object({
    /** Trabajador de la sede. */
    userId: z.string().min(1).max(128),
    /** Hasta cuándo. Sin él, el fin del día (o del turno, si cruza la medianoche). */
    until: z.iso.datetime({ offset: true }).nullable().default(null),
    reason: Reason,
  }),
) {}

export class RevokeActingLeaderDto extends createZodDto(z.object({ reason: Reason })) {}

export class ActingLeaderListDto extends createZodDto(
  z.object({
    items: z.array(z.object({ person: PersonSchema, actingLeader: ActingLeaderSchema })),
  }),
) {}

// ---------------------------------------------------------------------------------------------
// Semana 11: cuadrillas (regla 16, ADR 0020).

/** Días de descanso: 0 = domingo ... 6 = sábado, sin repetir y al menos un día laborable. */
const RestDays = z
  .array(z.number().int().min(0).max(6))
  .max(6)
  .refine((d) => new Set(d).size === d.length, 'Días repetidos')
  .transform((d) => d.toSorted((a, b) => a - b));

export const CrewSchema = z.object({
  id: z.string(),
  siteId: z.string(),
  name: z.string(),
  /** Sus días de descanso; sustituyen a los de la sede para quien está en ella. */
  restDays: z.array(z.number().int()),
  createdBy: z.string(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export class CrewDto extends createZodDto(CrewSchema) {}

export class SaveCrewDto extends createZodDto(
  z.object({
    name: z.string().trim().min(1).max(60),
    restDays: RestDays,
  }),
) {}

export class CrewMemberDto extends createZodDto(
  z.object({
    crewId: z.string(),
    siteId: z.string(),
    userId: z.string(),
    addedBy: z.string(),
    addedAt: z.iso.datetime(),
    /** La cuadrilla de la que salió, si estaba en otra de la sede. */
    movedFrom: z.string().nullable(),
  }),
) {}

export class CrewListDto extends createZodDto(
  z.object({
    siteId: z.string(),
    /** Los descansos de la sede: los tiene quien no está en ninguna cuadrilla. */
    siteRestDays: z.array(z.number().int()),
    items: z.array(z.object({ crew: CrewSchema, members: z.array(PersonSchema) })),
    /** Personas de la sede que no están en ninguna cuadrilla. */
    withoutCrew: z.array(PersonSchema),
  }),
) {}

const OverviewSiteRef = z.object({
  id: z.string(),
  name: z.string(),
  businessId: z.string().nullable(),
  businessName: z.string().nullable(),
});

/** Resumen del día de todas las sedes de una compañía o de un negocio. */
export class AttendanceOverviewDto extends createZodDto(
  z.object({
    sites: z.array(
      z.object({
        site: OverviewSiteRef,
        /** Día consultado, en la zona de la sede. */
        date: z.string(),
        today: z.string(),
        timezone: z.string(),
        shift: z.object({ start: z.string(), end: z.string() }).nullable(),
        day: DayInfoSchema,
        summary: DaySummarySchema,
      }),
    ),
    /** La suma de las sedes de la lista. */
    totals: DaySummarySchema,
    /** Sedes activas sin ubicación ni horario en Tempora: aún no registran jornada. */
    notConfigured: z.array(OverviewSiteRef),
  }),
) {}

// ---------------------------------------------------------------------------------------------
// Constancia del registro de jornada (ADR 0030).

export class CertificateQueryDto extends createZodDto(
  z.object({
    /** Primer día, "YYYY-MM-DD". */
    from: DateString,
    /** Último día, incluido. Hasta 62 días después de from. */
    to: DateString,
    /** Solo esta persona (usuario de Axeda). Sin él, todas las del alcance. */
    userId: z.string().trim().min(1).max(100).optional(),
  }),
) {}

export class MyCertificateQueryDto extends createZodDto(
  z.object({
    from: DateString,
    to: DateString,
  }),
) {}

const ConformitySchema = z.object({
  agrees: z.boolean(),
  comment: z.string().nullable(),
  respondedAt: z.iso.datetime(),
});

export const CertificateSchema = z.object({
  /** "TEM-000123": va impreso en cada página del PDF. */
  folio: z.string(),
  /** site, business o company (la pidió alguien del patrón) o self (la pidió el trabajador). */
  scopeType: z.enum(['site', 'business', 'company', 'self']),
  scopeId: z.string(),
  /** La persona, si es de una sola. */
  person: PersonSchema.nullable(),
  from: z.string(),
  to: z.string(),
  issuedAt: z.iso.datetime(),
  issuedBy: PersonSchema,
  people: z.number().int(),
  records: z.number().int(),
  /** Huella SHA-256 del PDF tal como se entregó (hexadecimal). */
  sha256: z.string(),
  bytes: z.number().int(),
  /** Respuesta del trabajador a su constancia (solo en las que pidió él). */
  conformity: ConformitySchema.nullable(),
});
export class CertificateDto extends createZodDto(CertificateSchema) {}

/** Las constancias emitidas en la compañía o el negocio, de la más reciente a la más vieja. */
export class IssuedCertificatesDto extends createZodDto(
  z.object({
    items: z.array(CertificateSchema),
    /** Hay más viejas que no caben en la lista. */
    hasMore: z.boolean(),
  }),
) {}

export class MyCertificatesDto extends createZodDto(
  z.object({
    items: z.array(CertificateSchema),
  }),
) {}

export class ConformityBodyDto extends createZodDto(
  z
    .object({
      agrees: z.boolean(),
      /** Obligatorio si no está de acuerdo: qué está mal. */
      comment: z.string().trim().max(1000).optional(),
    })
    .refine((b) => b.agrees || (b.comment?.length ?? 0) >= 5, {
      message: 'Escribe qué no está bien (al menos 5 letras)',
      path: ['comment'],
    }),
) {}
