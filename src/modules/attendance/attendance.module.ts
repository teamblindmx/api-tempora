import {
  Body,
  Controller,
  Get,
  HttpCode,
  Injectable,
  Module,
  NotFoundException,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle, ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { ClsServiceManager } from 'nestjs-cls';
import { ZodResponse } from 'nestjs-zod';
import { PERMISSIONS } from '../../auth/permissions.js';
import { RequirePermission } from '../../auth/require-permission.decorator.js';
import type { RequestContext } from '../../tenancy/request-context.js';
import { AuditModule } from '../audit/audit.module.js';
import { PrivacyAcceptedGuard, PrivacyModule } from '../privacy/privacy.module.js';
import { LiveModule } from '../live/live.module.js';
import { PushModule } from '../push/push.module.js';
import {
  AttendanceRecordDto,
  CheckInDto,
  CheckOutDto,
  CreateDailyCodeDto,
  DailyCodeDto,
  MyAttendanceDto,
  OfflineCheckInDto,
  OfflineCheckOutDto,
  OfflineKeyDto,
} from './attendance.schemas.js';
import { AttendanceService, toCodeDto } from './attendance.service.js';
import { CERTIFICATE_CONTROLLERS } from './certificate.controllers.js';
import { CertificateService } from './certificate.service.js';
import { CorrectionService } from './corrections.service.js';
import { ExportService } from './export.service.js';
import { HolidaysService } from './holidays.service.js';
import { JustificationService } from './justification.service.js';
import { LEADER_CONTROLLERS } from './leader.controllers.js';
import { LeaderService } from './leader.service.js';
import { OvertimeService } from './overtime.service.js';
import { OvertimeWeekService } from './overtime-week.service.js';
import { SettingsService } from './settings.service.js';
import { CommissionService } from './commission.service.js';
import { CrewService } from './crew.service.js';
import { AttemptCounterModule, DbThrottlerStorage } from './attempt-counter.storage.js';
import { ActingLeaderService } from './acting-leader.service.js';
import { SiteTransferService } from './site-transfer.service.js';
import { PeopleDirectory } from './people.js';
import { NoticeService } from './notices.service.js';
import { HoursService } from './hours.service.js';
import { PayrollExportService } from './payroll-export.service.js';
import { NoticeSweep } from './notice-sweep.service.js';
import { OVERVIEW_CONTROLLERS } from './overview.controllers.js';
import { OverviewService } from './overview.service.js';
import { SitesModule } from '../sites/sites.module.js';
import { REVIEW_CONTROLLERS } from './review.controllers.js';
import { RULES_CONTROLLERS } from './rules.controllers.js';

/** Intentos de entrada por usuario y minuto. */
export const CHECK_IN_LIMIT = 10;

/**
 * Tope de intentos de entrada por usuario: el código tiene 6 dígitos, así que adivinarlo a fuerza de
 * intentos no debe ser práctico (10 por minuto son ~300 en la vida de un código de 30 minutos, de un
 * millón posibles). Corre después de PermissionGuard, que ya puso al usuario en el contexto.
 */
@Injectable()
class PerUserThrottlerGuard extends ThrottlerGuard {
  protected override getTracker(req: Record<string, unknown>): Promise<string> {
    const userId = ClsServiceManager.getClsService<RequestContext>().get('actor')?.userId;
    return Promise.resolve(userId ? `user:${userId}` : `ip:${String(req['ip'])}`);
  }
}

/** El líder (o el encargado) genera y muestra el código diario de su sede. */
@ApiTags('jornada')
@Controller('sites/:siteId/daily-code')
class DailyCodeController {
  constructor(private readonly attendance: AttendanceService) {}

  /** Genera un código nuevo; el anterior vence en ese momento. */
  @Post()
  @RequirePermission(PERMISSIONS.dailyCodeShow, { site: 'siteId' })
  @ZodResponse({ status: 201, type: DailyCodeDto })
  async create(@Param('siteId') _siteId: string, @Body() body: CreateDailyCodeDto) {
    return toCodeDto(await this.attendance.createDailyCode(body.ttlMinutes));
  }

  /**
   * La llave de los códigos sin conexión de quien la pide en esta sede (ADR 0029). El teléfono del líder la
   * guarda y, sin señal, calcula un código nuevo cada 10 minutos. Se reusa mientras le queden más de 7 días.
   */
  @Post('offline-key')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.dailyCodeShow, { site: 'siteId' })
  @ZodResponse({ type: OfflineKeyDto })
  offlineKey(@Param('siteId') _siteId: string) {
    return this.attendance.issueOfflineKey();
  }

  /** El código vigente, para volver a mostrarlo. 404 si no hay. */
  @Get()
  @RequirePermission(PERMISSIONS.dailyCodeShow, { site: 'siteId' })
  @ZodResponse({ type: DailyCodeDto })
  async current(@Param('siteId') _siteId: string) {
    const code = await this.attendance.currentDailyCode();
    if (!code) throw new NotFoundException('No hay un código vigente en esta sede');
    return toCodeDto(code);
  }
}

/** El trabajador marca su propia entrada y salida en su sede. */
@ApiTags('jornada')
@Controller('sites/:siteId/attendance')
class AttendanceController {
  constructor(private readonly attendance: AttendanceService) {}

  @Post('check-in')
  @RequirePermission(PERMISSIONS.attendanceMark, { site: 'siteId' })
  @UseGuards(PrivacyAcceptedGuard, PerUserThrottlerGuard)
  @Throttle({ 'check-in': { limit: CHECK_IN_LIMIT, ttl: 60_000 } })
  @ZodResponse({ status: 201, type: AttendanceRecordDto })
  checkIn(@Param('siteId') _siteId: string, @Body() body: CheckInDto) {
    return this.attendance.checkIn(body.code, body.location);
  }

  /**
   * "Registrar entrada tardía" (regla 10): con un código de hoy que ya venció. Queda marcada
   * (`checkInCodeExpired`) y, con horario, como retardo si pasó de la tolerancia. Comparte el tope
   * de intentos con la entrada normal.
   */
  @Post('late-check-in')
  @RequirePermission(PERMISSIONS.attendanceMark, { site: 'siteId' })
  @UseGuards(PrivacyAcceptedGuard, PerUserThrottlerGuard)
  @Throttle({ 'check-in': { limit: CHECK_IN_LIMIT, ttl: 60_000 } })
  @ZodResponse({ status: 201, type: AttendanceRecordDto })
  lateCheckIn(@Param('siteId') _siteId: string, @Body() body: CheckInDto) {
    return this.attendance.lateCheckIn(body.code, body.location);
  }

  @Post('check-out')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.attendanceMark, { site: 'siteId' })
  @UseGuards(PrivacyAcceptedGuard)
  @ZodResponse({ type: AttendanceRecordDto })
  checkOut(@Param('siteId') _siteId: string, @Body() body: CheckOutDto) {
    return this.attendance.checkOut(body.location, body.reason);
  }

  /**
   * Entrada que el teléfono guardó sin conexión y envía al volver la señal (ADR 0029). La hora es la del
   * teléfono (`capturedAt`) y debe caer en la ventana del código. Queda "por revisar, sin conexión". Más de
   * 72 horas después, 422: la registra el líder a mano. Comparte el tope de intentos con la entrada.
   */
  @Post('offline/check-in')
  @RequirePermission(PERMISSIONS.attendanceMark, { site: 'siteId' })
  @UseGuards(PrivacyAcceptedGuard, PerUserThrottlerGuard)
  @Throttle({ 'check-in': { limit: CHECK_IN_LIMIT, ttl: 60_000 } })
  @ZodResponse({ status: 201, type: AttendanceRecordDto })
  offlineCheckIn(@Param('siteId') _siteId: string, @Body() body: OfflineCheckInDto) {
    return this.attendance.offlineCheckIn(body.code, body.location, {
      capturedAt: new Date(body.capturedAt),
      clock: {
        elapsedMs: body.clock.elapsedMs,
        lastServerAt: body.clock.lastServerAt ? new Date(body.clock.lastServerAt) : null,
        clockJumped: body.clock.clockJumped,
      },
    });
  }

  /** Salida que el teléfono guardó sin conexión (ADR 0029). Mismas reglas que la salida, a esa hora. */
  @Post('offline/check-out')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.attendanceMark, { site: 'siteId' })
  @UseGuards(PrivacyAcceptedGuard)
  @ZodResponse({ type: AttendanceRecordDto })
  offlineCheckOut(@Param('siteId') _siteId: string, @Body() body: OfflineCheckOutDto) {
    return this.attendance.offlineCheckOut(body.location, body.reason, {
      capturedAt: new Date(body.capturedAt),
      clock: {
        elapsedMs: body.clock.elapsedMs,
        lastServerAt: body.clock.lastServerAt ? new Date(body.clock.lastServerAt) : null,
        clockJumped: body.clock.clockJumped,
      },
    });
  }

  /** Mi jornada de hoy en esta sede (para mostrar el botón de entrada o de salida). */
  @Get('me')
  @RequirePermission(PERMISSIONS.attendanceMark, { site: 'siteId' })
  @UseGuards(PrivacyAcceptedGuard)
  @ZodResponse({ type: MyAttendanceDto })
  mine(@Param('siteId') _siteId: string) {
    return this.attendance.mine();
  }
}

/**
 * Jornada: código diario, entrada con ubicación y salida (semana 2); panel del líder, marcado
 * manual, calendario y exportación a Excel (semana 3); retardos, entrada tardía, justificaciones,
 * horas extra, festivos y descansos (semanas 5 y 6); corrección de horas, revisión y avisos al líder
 * (semana 7); dobles y triples, semana de nómina y comisiones (semana 9). Las reglas viven en ./rules como funciones puras.
 */
@Module({
  imports: [
    AuditModule,
    PrivacyModule,
    // Los avisos nuevos salen también como notificación push (ADR 0021).
    PushModule,
    // Las pantallas abiertas se enteran de los cambios por señales en vivo (ADR 0033).
    LiveModule,
    // El tope se cuenta en la base (ADR 0020): vale con varias instancias de la API.
    ThrottlerModule.forRootAsync({
      imports: [AttemptCounterModule],
      inject: [DbThrottlerStorage],
      useFactory: (storage: DbThrottlerStorage) => ({
        throttlers: [{ name: 'check-in', limit: CHECK_IN_LIMIT, ttl: 60_000 }],
        storage,
      }),
    }),
    SitesModule,
  ],
  controllers: [
    DailyCodeController,
    AttendanceController,
    ...LEADER_CONTROLLERS,
    ...RULES_CONTROLLERS,
    ...REVIEW_CONTROLLERS,
    ...OVERVIEW_CONTROLLERS,
    ...CERTIFICATE_CONTROLLERS,
  ],
  providers: [
    AttendanceService,
    LeaderService,
    ExportService,
    CertificateService,
    OvertimeService,
    OvertimeWeekService,
    SettingsService,
    CommissionService,
    SiteTransferService,
    CrewService,
    ActingLeaderService,
    JustificationService,
    HolidaysService,
    CorrectionService,
    NoticeService,
    PayrollExportService,
    HoursService,
    // Avisos de RH y del administrador que no nacen de un evento (ADR 0031).
    NoticeSweep,
    OverviewService,
    PeopleDirectory,
    PerUserThrottlerGuard,
  ],
})
export class AttendanceModule {}
