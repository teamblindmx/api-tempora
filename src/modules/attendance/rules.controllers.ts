import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { PERMISSIONS } from '../../auth/permissions.js';
import { RequirePermission } from '../../auth/require-permission.decorator.js';
import { PrivacyAcceptedGuard } from '../privacy/privacy.module.js';
import {
  ApproveJustificationDto,
  ActingLeaderDto,
  CrewDto,
  CrewListDto,
  CrewMemberDto,
  SaveCrewDto,
  ActingLeaderListDto,
  ArbitrateJustificationDto,
  DesignateActingLeaderDto,
  RevokeActingLeaderDto,
  SiteTransferDto,
  SiteTransferListDto,
  SiteTransferQueryDto,
  TransferEmployeeDto,
  DisputeJustificationDto,
  DisputedListDto,
  SubmitForWorkerDto,
  AuthorizeOvertimeDto,
  CreateHolidayDto,
  DayQueryDto,
  HolidayDto,
  HolidayListDto,
  HolidayQueryDto,
  JustificationDto,
  JustificationListDto,
  JustificationQueryDto,
  OvertimeAuthorizationDto,
  OvertimeDayDto,
  OvertimeWeekDto,
  CompanySettingsDto,
  AssignCommissionDto,
  CancelCommissionDto,
  CommissionDto,
  CommissionListDto,
  UpdateCompanySettingsDto,
  RejectJustificationDto,
  StatutoryHolidaysDto,
  SubmitJustificationDto,
} from './attendance.schemas.js';
import { HolidaysService } from './holidays.service.js';
import { JustificationService } from './justification.service.js';
import { OvertimeService } from './overtime.service.js';
import { OvertimeWeekService } from './overtime-week.service.js';
import { SettingsService } from './settings.service.js';
import { CommissionService } from './commission.service.js';
import { CrewService } from './crew.service.js';
import { ActingLeaderService } from './acting-leader.service.js';
import { SiteTransferService } from './site-transfer.service.js';

/** Horas extra (regla 9): el líder autoriza antes o en vivo, y cierra la jornada abierta. */
@ApiTags('horas extra')
@Controller('sites/:siteId/overtime')
class OvertimeController {
  constructor(
    private readonly overtime: OvertimeService,
    private readonly overtimeWeek: OvertimeWeekService,
  ) {}

  /**
   * Autoriza horas extra a un trabajador de la sede para un día (hoy por omisión): hasta `until`, o
   * jornada abierta con `until: null`. Si ya había una sin cerrar, la reemplaza.
   */
  @Post()
  @RequirePermission(PERMISSIONS.overtimeAuthorize, { site: 'siteId' })
  @ZodResponse({ status: 201, type: OvertimeAuthorizationDto })
  authorize(@Param('siteId') _siteId: string, @Body() body: AuthorizeOvertimeDto) {
    return this.overtime.authorize(body);
  }

  /** Cierra la autorización ahora: lo trabajado después es "tiempo no autorizado". */
  @Post(':id/close')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.overtimeAuthorize, { site: 'siteId' })
  @ZodResponse({ type: OvertimeAuthorizationDto })
  close(@Param('siteId') _siteId: string, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.overtime.close(id);
  }

  /**
   * Horas extra de la semana de nómina que contiene `?date=` (hoy por omisión), separadas en dobles
   * y triples (regla 15), de quienes tienen jornada en la sede. Sirve para ver, antes de autorizar,
   * cuántas dobles le quedan a alguien.
   */
  @Get('week')
  @RequirePermission(PERMISSIONS.attendanceRead, { site: 'siteId' })
  @ZodResponse({ type: OvertimeWeekDto })
  week(@Param('siteId') _siteId: string, @Query() query: DayQueryDto) {
    return this.overtimeWeek.week(query.date);
  }

  /** Autorizaciones del día (`?date=`), con la jornada y sus minutos. */
  @Get()
  @RequirePermission(PERMISSIONS.attendanceRead, { site: 'siteId' })
  @ZodResponse({ type: OvertimeDayDto })
  list(@Param('siteId') _siteId: string, @Query() query: DayQueryDto) {
    return this.overtime.list(query.date);
  }
}

/**
 * Justificaciones (regla 12, ADR 0019): el trabajador escribe y el líder resuelve, o el líder escribe y
 * el trabajador confirma. Si no están de acuerdo, el trabajador la lleva a Recursos Humanos.
 */
@ApiTags('justificaciones')
@Controller('sites/:siteId/justifications')
class JustificationController {
  constructor(private readonly justifications: JustificationService) {}

  /** El trabajador justifica un retardo, una salida anticipada o una falta suya en esta sede. */
  @Post()
  @RequirePermission(PERMISSIONS.justificationWrite, { site: 'siteId' })
  @UseGuards(PrivacyAcceptedGuard)
  @ZodResponse({ status: 201, type: JustificationDto })
  submit(@Param('siteId') _siteId: string, @Body() body: SubmitJustificationDto) {
    return this.justifications.submit(body);
  }

  /** Mis justificaciones en esta sede. */
  @Get('me')
  @RequirePermission(PERMISSIONS.justificationWrite, { site: 'siteId' })
  @UseGuards(PrivacyAcceptedGuard)
  @ZodResponse({ type: [JustificationDto] })
  mine(@Param('siteId') _siteId: string) {
    return this.justifications.mine();
  }

  /** Para el líder: las de la sede (`?status=pending`), del último mes por omisión. */
  @Get()
  @RequirePermission(PERMISSIONS.justificationResolve, { site: 'siteId' })
  @ZodResponse({ type: JustificationListDto })
  list(@Param('siteId') _siteId: string, @Query() query: JustificationQueryDto) {
    return this.justifications.list(query);
  }

  @Post(':id/approve')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.justificationResolve, { site: 'siteId' })
  @ZodResponse({ type: JustificationDto })
  approve(
    @Param('siteId') _siteId: string,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: ApproveJustificationDto,
  ) {
    return this.justifications.resolve(id, 'approved', body.comment);
  }

  /** Rechazo con comentario obligatorio. Es final hasta que exista la disputa con RH. */
  @Post(':id/reject')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.justificationResolve, { site: 'siteId' })
  @ZodResponse({ type: JustificationDto })
  reject(
    @Param('siteId') _siteId: string,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: RejectJustificationDto,
  ) {
    return this.justifications.resolve(id, 'rejected', body.comment);
  }

  /** El líder escribe la justificación de un trabajador de su sede; el trabajador la confirma o la disputa. */
  @Post('for-worker')
  @RequirePermission(PERMISSIONS.justificationResolve, { site: 'siteId' })
  @ZodResponse({ status: 201, type: JustificationDto })
  submitFor(@Param('siteId') _siteId: string, @Body() body: SubmitForWorkerDto) {
    return this.justifications.submitFor(body);
  }

  /** El trabajador está de acuerdo con la justificación que escribió su líder: queda aprobada. */
  @Post(':id/confirm')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.justificationWrite, { site: 'siteId' })
  @UseGuards(PrivacyAcceptedGuard)
  @ZodResponse({ type: JustificationDto })
  confirm(@Param('siteId') _siteId: string, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.justifications.confirm(id);
  }

  /** El trabajador no está de acuerdo (un rechazo, o lo que escribió su líder): pasa a Recursos Humanos. */
  @Post(':id/dispute')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.justificationWrite, { site: 'siteId' })
  @UseGuards(PrivacyAcceptedGuard)
  @ZodResponse({ type: JustificationDto })
  dispute(
    @Param('siteId') _siteId: string,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: DisputeJustificationDto,
  ) {
    return this.justifications.dispute(id, body.comment);
  }

  /** Recursos Humanos decide una disputa. Su decisión es final. */
  @Post(':id/arbitrate')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.justificationArbitrate, { site: 'siteId' })
  @ZodResponse({ type: JustificationDto })
  arbitrate(
    @Param('siteId') _siteId: string,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: ArbitrateJustificationDto,
  ) {
    return this.justifications.arbitrate(id, body.decision, body.comment);
  }
}

/** Bandeja de Recursos Humanos: las disputas pendientes de la compañía o de un negocio. */
@ApiTags('justificaciones')
@Controller()
class DisputesController {
  constructor(private readonly justifications: JustificationService) {}

  @Get('companies/:companyId/justifications/disputed')
  @RequirePermission(PERMISSIONS.justificationArbitrate, { company: 'companyId' })
  @ZodResponse({ type: DisputedListDto })
  byCompany(@Param('companyId') _companyId: string) {
    return this.justifications.disputed();
  }

  @Get('businesses/:businessId/justifications/disputed')
  @RequirePermission(PERMISSIONS.justificationArbitrate, { business: 'businessId' })
  @ZodResponse({ type: DisputedListDto })
  byBusiness(@Param('businessId') _businessId: string) {
    return this.justifications.disputed();
  }
}

/** Días festivos de la compañía (todas sus sedes) o de una sede (regla 15). */
@ApiTags('festivos')
@Controller()
class HolidaysController {
  constructor(private readonly holidays: HolidaysService) {}

  /** Festivos de la compañía y de todas sus sedes (`?year=`). */
  @Get('companies/:companyId/holidays')
  @RequirePermission(PERMISSIONS.siteRead, { company: 'companyId' })
  @ZodResponse({ type: HolidayListDto })
  companyList(@Param('companyId') _companyId: string, @Query() query: HolidayQueryDto) {
    return this.holidays.list(query.year);
  }

  /** Festivo para todas las sedes de la compañía. */
  @Post('companies/:companyId/holidays')
  @RequirePermission(PERMISSIONS.holidayManage, { company: 'companyId' })
  @ZodResponse({ status: 201, type: HolidayDto })
  companyCreate(@Param('companyId') _companyId: string, @Body() body: CreateHolidayDto) {
    return this.holidays.create(body.date, body.name);
  }

  /** Carga los festivos del art. 74 de la LFT de un año (los que falten). No incluye día de elecciones. */
  @Post('companies/:companyId/holidays/statutory')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.holidayManage, { company: 'companyId' })
  @ZodResponse({ type: HolidayListDto })
  statutory(@Param('companyId') _companyId: string, @Body() body: StatutoryHolidaysDto) {
    return this.holidays.statutory(body.year);
  }

  @Delete('companies/:companyId/holidays/:id')
  @HttpCode(204)
  @RequirePermission(PERMISSIONS.holidayManage, { company: 'companyId' })
  async remove(@Param('companyId') _companyId: string, @Param('id', new ParseUUIDPipe()) id: string) {
    await this.holidays.remove(id);
  }

  /** Los festivos que valen en la sede: los de la compañía y los suyos. */
  @Get('sites/:siteId/holidays')
  @RequirePermission(PERMISSIONS.siteRead, { site: 'siteId' })
  @ZodResponse({ type: HolidayListDto })
  siteList(@Param('siteId') _siteId: string, @Query() query: HolidayQueryDto) {
    return this.holidays.list(query.year);
  }

  /** Festivo solo de esta sede (fiesta local). */
  @Post('sites/:siteId/holidays')
  @RequirePermission(PERMISSIONS.holidayManage, { site: 'siteId' })
  @ZodResponse({ status: 201, type: HolidayDto })
  siteCreate(@Param('siteId') _siteId: string, @Body() body: CreateHolidayDto) {
    return this.holidays.create(body.date, body.name);
  }

  /** Borra un festivo propio de la sede; los de la compañía se borran en la ruta de la compañía. */
  @Delete('sites/:siteId/holidays/:id')
  @HttpCode(204)
  @RequirePermission(PERMISSIONS.holidayManage, { site: 'siteId' })
  async siteRemove(@Param('siteId') _siteId: string, @Param('id', new ParseUUIDPipe()) id: string) {
    await this.holidays.remove(id);
  }
}

/** Comisiones (regla 11, ADR 0018): el líder marca a alguien "en comisión" con motivo y hora. */
@ApiTags('comisiones')
@Controller('sites/:siteId/commissions')
class CommissionController {
  constructor(private readonly commissions: CommissionService) {}

  /**
   * Marca a un trabajador de la sede en comisión desde `startsAt` (y hasta `endsAt`, o hasta el
   * cierre). Cuenta como jornada trabajada: sin retardo ni falta. Una vigente por persona y día.
   */
  @Post()
  @RequirePermission(PERMISSIONS.commissionAssign, { site: 'siteId' })
  @ZodResponse({ status: 201, type: CommissionDto })
  assign(@Param('siteId') _siteId: string, @Body() body: AssignCommissionDto) {
    return this.commissions.assign(body);
  }

  /** Cancela una comisión con motivo: deja de contar, pero se conserva. */
  @Post(':id/cancel')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.commissionAssign, { site: 'siteId' })
  @ZodResponse({ type: CommissionDto })
  cancel(
    @Param('siteId') _siteId: string,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: CancelCommissionDto,
  ) {
    return this.commissions.cancel(id, body.reason);
  }

  /** Comisiones del día (`?date=`), vigentes y canceladas. */
  @Get()
  @RequirePermission(PERMISSIONS.attendanceRead, { site: 'siteId' })
  @ZodResponse({ type: CommissionListDto })
  list(@Param('siteId') _siteId: string, @Query() query: DayQueryDto) {
    return this.commissions.list(query.date);
  }
}

/** Cambio de sede (regla 14, ADR 0019): mueve los roles de la persona y deja historial y aviso. */
@ApiTags('empleados')
@Controller('sites/:siteId')
class SiteTransferController {
  constructor(private readonly transfers: SiteTransferService) {}

  /** Pasa a la persona de esta sede a `toSiteId`. Quien la mueve necesita el permiso en las dos sedes. */
  @Post('employees/:userId/transfer')
  @RequirePermission(PERMISSIONS.employeeManage, { site: 'siteId' })
  @ZodResponse({ status: 201, type: SiteTransferDto })
  transfer(
    @Param('siteId') _siteId: string,
    @Param('userId') userId: string,
    @Body() body: TransferEmployeeDto,
  ) {
    return this.transfers.transfer(userId, body);
  }

  /** Quién llegó y quién se fue de esta sede; con `?userId=`, solo los cambios de esa persona. */
  @Get('transfers')
  @RequirePermission(PERMISSIONS.employeeRead, { site: 'siteId' })
  @ZodResponse({ type: SiteTransferListDto })
  history(@Param('siteId') _siteId: string, @Query() query: SiteTransferQueryDto) {
    return this.transfers.history(query.userId);
  }
}

/** Los cambios de sede de una persona, vistos desde la compañía o el negocio (la ficha de la persona). */
@ApiTags('empleados')
@Controller()
class EmployeeTransferController {
  constructor(private readonly transfers: SiteTransferService) {}

  @Get('companies/:companyId/employees/:userId/transfers')
  @RequirePermission(PERMISSIONS.employeeRead, { company: 'companyId' })
  @ZodResponse({ type: SiteTransferListDto })
  forCompany(@Param('companyId') _companyId: string, @Param('userId') userId: string) {
    return this.transfers.historyOfPerson(userId);
  }

  @Get('businesses/:businessId/employees/:userId/transfers')
  @RequirePermission(PERMISSIONS.employeeRead, { business: 'businessId' })
  @ZodResponse({ type: SiteTransferListDto })
  forBusiness(@Param('businessId') _businessId: string, @Param('userId') userId: string) {
    return this.transfers.historyOfPerson(userId);
  }
}

/** Encargado de la sede (ADR 0019): uno a la vez, de la misma sede, a lo más hasta el fin del día. */
@ApiTags('encargado')
@Controller('sites/:siteId/acting-leaders')
class ActingLeaderController {
  constructor(private readonly acting: ActingLeaderService) {}

  @Post()
  @RequirePermission(PERMISSIONS.actingLeaderDesignate, { site: 'siteId' })
  @ZodResponse({ status: 201, type: ActingLeaderDto })
  designate(@Param('siteId') _siteId: string, @Body() body: DesignateActingLeaderDto) {
    return this.acting.designate(body);
  }

  @Post(':id/revoke')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.actingLeaderDesignate, { site: 'siteId' })
  @ZodResponse({ type: ActingLeaderDto })
  revoke(
    @Param('siteId') _siteId: string,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: RevokeActingLeaderDto,
  ) {
    return this.acting.revoke(id, body.reason);
  }

  /** El encargado vigente y los de los últimos 30 días. */
  @Get()
  @RequirePermission(PERMISSIONS.attendanceRead, { site: 'siteId' })
  @ZodResponse({ type: ActingLeaderListDto })
  list(@Param('siteId') _siteId: string) {
    return this.acting.list();
  }
}

/** Cuadrillas de la sede (regla 16, ADR 0020): grupos con sus propios días de descanso. */
@ApiTags('cuadrillas')
@Controller('sites/:siteId/crews')
class CrewController {
  constructor(private readonly crews: CrewService) {}

  /** Las cuadrillas con su gente, los descansos de la sede y quién no está en ninguna. */
  @Get()
  @RequirePermission(PERMISSIONS.attendanceRead, { site: 'siteId' })
  @ZodResponse({ type: CrewListDto })
  list(@Param('siteId') _siteId: string) {
    return this.crews.list();
  }

  @Post()
  @RequirePermission(PERMISSIONS.crewManage, { site: 'siteId' })
  @ZodResponse({ status: 201, type: CrewDto })
  create(@Param('siteId') _siteId: string, @Body() body: SaveCrewDto) {
    return this.crews.create(body);
  }

  /** Cambia el nombre o los días de descanso (vale también para cómo se ven los días pasados). */
  @Put(':id')
  @RequirePermission(PERMISSIONS.crewManage, { site: 'siteId' })
  @ZodResponse({ type: CrewDto })
  update(
    @Param('siteId') _siteId: string,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: SaveCrewDto,
  ) {
    return this.crews.update(id, body);
  }

  /** Borra una cuadrilla vacía. */
  @Delete(':id')
  @HttpCode(204)
  @RequirePermission(PERMISSIONS.crewManage, { site: 'siteId' })
  async remove(@Param('siteId') _siteId: string, @Param('id', new ParseUUIDPipe()) id: string) {
    await this.crews.remove(id);
  }

  /** Pone a alguien de la sede en la cuadrilla; si estaba en otra, lo mueve. */
  @Put(':id/members/:userId')
  @RequirePermission(PERMISSIONS.crewManage, { site: 'siteId' })
  @ZodResponse({ type: CrewMemberDto })
  addMember(
    @Param('siteId') _siteId: string,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('userId') userId: string,
  ) {
    return this.crews.addMember(id, userId);
  }

  /** Lo saca de la cuadrilla: vuelve a descansar los días de la sede. */
  @Delete(':id/members/:userId')
  @HttpCode(204)
  @RequirePermission(PERMISSIONS.crewManage, { site: 'siteId' })
  async removeMember(
    @Param('siteId') _siteId: string,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('userId') userId: string,
  ) {
    await this.crews.removeMember(id, userId);
  }
}

/** Ajustes de nómina de la compañía (ADR 0018 y 0032). */
@ApiTags('ajustes')
@Controller('companies/:companyId/settings')
class SettingsController {
  constructor(private readonly settings: SettingsService) {}

  /** Los ajustes vigentes (los de omisión si nunca se cambiaron). */
  @Get()
  @RequirePermission(PERMISSIONS.siteRead, { company: 'companyId' })
  @ZodResponse({ type: CompanySettingsDto })
  get(@Param('companyId') _companyId: string) {
    return this.settings.get();
  }

  /**
   * Cambia el primer día de la semana de nómina (0 = domingo ... 6 = sábado) o las claves de incidencia del
   * sistema de nómina (solo las que se manden).
   */
  @Put()
  @RequirePermission(PERMISSIONS.settingsManage, { company: 'companyId' })
  @ZodResponse({ type: CompanySettingsDto })
  update(@Param('companyId') _companyId: string, @Body() body: UpdateCompanySettingsDto) {
    return this.settings.update(body);
  }
}

export const RULES_CONTROLLERS = [
  OvertimeController,
  JustificationController,
  DisputesController,
  HolidaysController,
  SettingsController,
  CommissionController,
  SiteTransferController,
  EmployeeTransferController,
  ActingLeaderController,
  CrewController,
];
