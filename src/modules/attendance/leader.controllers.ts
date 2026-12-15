import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import { ApiOkResponse, ApiProduces, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { PERMISSIONS } from '../../auth/permissions.js';
import { RequirePermission } from '../../auth/require-permission.decorator.js';
import { PrivacyAcceptedGuard } from '../privacy/privacy.module.js';
import {
  AttendanceRecordDto,
  CalendarDto,
  CalendarQueryDto,
  DayQueryDto,
  ExportPreviewDto,
  ExportQueryDto,
  HoursSummaryDto,
  PayrollExportQueryDto,
  ManualCheckInDto,
  ManualCheckOutDto,
  SiteDayDto,
} from './attendance.schemas.js';
import { ExportService, PDF_TYPE, XLSX_TYPE } from './export.service.js';
import { HoursService } from './hours.service.js';
import { LeaderService } from './leader.service.js';
import { PayrollExportService } from './payroll-export.service.js';

const fileResponse = (type: string) => (file: { buffer: Buffer; fileName: string }) =>
  new StreamableFile(file.buffer, {
    type,
    disposition: `attachment; filename="${file.fileName}"`,
    length: file.buffer.length,
  });
const xlsxResponse = fileResponse(XLSX_TYPE);
const pdfResponse = fileResponse(PDF_TYPE);

const PdfDocs = () => (target: object, key: string | symbol, descriptor: PropertyDescriptor) => {
  ApiProduces(PDF_TYPE)(target, key, descriptor);
  ApiOkResponse({
    description: 'PDF carta horizontal: resumen por persona y detalle de sus días, con lugar para firmar',
    content: { [PDF_TYPE]: { schema: { type: 'string', format: 'binary' } } },
  })(target, key, descriptor);
};

const XlsxDocs = () => (target: object, key: string | symbol, descriptor: PropertyDescriptor) => {
  ApiProduces(XLSX_TYPE)(target, key, descriptor);
  ApiOkResponse({
    description: 'Libro de Excel con las hojas "Jornadas" y "Resumen"',
    content: { [XLSX_TYPE]: { schema: { type: 'string', format: 'binary' } } },
  })(target, key, descriptor);
};

/**
 * El líder en su sede: panel del día, marcado manual y calendario de cada trabajador. El encargado
 * entra con los permisos que le preste el líder (ADR 0007); el trabajador solo ve su calendario.
 */
@ApiTags('jornada')
@Controller('sites/:siteId/attendance')
class LeaderController {
  constructor(
    private readonly leader: LeaderService,
    private readonly exports: ExportService,
    private readonly payroll: PayrollExportService,
    private readonly hoursSummary: HoursService,
  ) {}

  /** Quién llegó y quién falta en la sede (hoy, o `?date=YYYY-MM-DD`), con las salidas pendientes. */
  @Get('day')
  @RequirePermission(PERMISSIONS.attendanceRead, { site: 'siteId' })
  @ZodResponse({ type: SiteDayDto })
  day(@Param('siteId') _siteId: string, @Query() query: DayQueryDto) {
    return this.leader.day(query.date);
  }

  /** Entrada registrada por el líder por un trabajador de la sede, con comentario obligatorio. */
  @Post('manual/check-in')
  @RequirePermission(PERMISSIONS.attendanceMarkManual, { site: 'siteId' })
  @ZodResponse({ status: 201, type: AttendanceRecordDto })
  manualCheckIn(@Param('siteId') _siteId: string, @Body() body: ManualCheckInDto) {
    return this.leader.manualCheckIn(body.userId, body.comment, body.at);
  }

  /** Salida registrada por el líder: cierra la jornada abierta o una salida pendiente (con su hora). */
  @Post('manual/check-out')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.attendanceMarkManual, { site: 'siteId' })
  @ZodResponse({ type: AttendanceRecordDto })
  manualCheckOut(@Param('siteId') _siteId: string, @Body() body: ManualCheckOutDto) {
    return this.leader.manualCheckOut(body.userId, body.comment, body.at, body.workDate);
  }

  /** Mi calendario del mes en esta sede (`?month=YYYY-MM`). */
  @Get('me/calendar')
  @RequirePermission(PERMISSIONS.attendanceMark, { site: 'siteId' })
  @UseGuards(PrivacyAcceptedGuard)
  @ZodResponse({ type: CalendarDto })
  myCalendar(@Param('siteId') _siteId: string, @Query() query: CalendarQueryDto) {
    return this.leader.calendar(null, query.month);
  }

  /** Calendario de un trabajador en la sede, para el líder. */
  @Get('users/:userId/calendar')
  @RequirePermission(PERMISSIONS.attendanceRead, { site: 'siteId' })
  @ZodResponse({ type: CalendarDto })
  userCalendar(
    @Param('siteId') _siteId: string,
    @Param('userId') userId: string,
    @Query() query: CalendarQueryDto,
  ) {
    return this.leader.calendar(userId, query.month);
  }

  /** Excel para nómina de la sede (`?from=YYYY-MM-DD&to=YYYY-MM-DD`, hasta 62 días). */
  @Get('export')
  @RequirePermission(PERMISSIONS.reportExport, { site: 'siteId' })
  @XlsxDocs()
  async export(@Param('siteId') _siteId: string, @Query() query: ExportQueryDto) {
    return xlsxResponse(await this.exports.xlsx(query.from, query.to));
  }

  /** El periodo antes de descargar: personas, jornadas, incidencias sumadas y lo que falta revisar. */
  @Get('export/preview')
  @RequirePermission(PERMISSIONS.reportExport, { site: 'siteId' })
  @ZodResponse({ type: ExportPreviewDto })
  preview(@Param('siteId') _siteId: string, @Query() query: ExportQueryDto) {
    return this.payroll.preview(query.from, query.to);
  }

  /** Horas del periodo en la sede: trabajadas, normales y extra, por equipo y por persona. */
  @Get('hours')
  @RequirePermission(PERMISSIONS.reportExport, { site: 'siteId' })
  @ZodResponse({ type: HoursSummaryDto })
  hours(@Param('siteId') _siteId: string, @Query() query: ExportQueryDto) {
    return this.hoursSummary.summary(query.from, query.to);
  }

  /** Incidencias para CONTPAQi Nóminas o Aspel NOI (ADR 0032). */
  @Get('export/payroll')
  @RequirePermission(PERMISSIONS.reportExport, { site: 'siteId' })
  @XlsxDocs()
  async exportPayroll(@Param('siteId') _siteId: string, @Query() query: PayrollExportQueryDto) {
    return xlsxResponse(await this.payroll.file(query.system, query.from, query.to));
  }

  @Get('export/pdf')
  @RequirePermission(PERMISSIONS.reportExport, { site: 'siteId' })
  @PdfDocs()
  async exportPdf(@Param('siteId') _siteId: string, @Query() query: ExportQueryDto) {
    return pdfResponse(await this.exports.pdf(query.from, query.to));
  }
}

/** Excel y PDF para nómina de un negocio o de toda la compañía (administradores). */
@ApiTags('jornada')
@Controller()
class ExportController {
  constructor(
    private readonly exports: ExportService,
    private readonly payroll: PayrollExportService,
    private readonly hoursSummary: HoursService,
  ) {}

  /**
   * Incidencias del periodo para el sistema de nómina (ADR 0032): `?system=contpaqi` (CONTPAQi Nóminas) o
   * `noi` (Aspel NOI), con el número de empleado y las claves de la compañía. Hasta 62 días.
   */
  @Get('businesses/:businessId/attendance/export/preview')
  @RequirePermission(PERMISSIONS.reportExport, { business: 'businessId' })
  @ZodResponse({ type: ExportPreviewDto })
  businessPreview(@Param('businessId') _businessId: string, @Query() query: ExportQueryDto) {
    return this.payroll.preview(query.from, query.to);
  }

  /** Horas del periodo en las sedes del negocio, por sede, equipo y persona. */
  @Get('businesses/:businessId/attendance/hours')
  @RequirePermission(PERMISSIONS.reportExport, { business: 'businessId' })
  @ZodResponse({ type: HoursSummaryDto })
  businessHours(@Param('businessId') _businessId: string, @Query() query: ExportQueryDto) {
    return this.hoursSummary.summary(query.from, query.to);
  }

  /** Horas del periodo en toda la compañía, por sede, equipo y persona. */
  @Get('companies/:companyId/attendance/hours')
  @RequirePermission(PERMISSIONS.reportExport, { company: 'companyId' })
  @ZodResponse({ type: HoursSummaryDto })
  companyHours(@Param('companyId') _companyId: string, @Query() query: ExportQueryDto) {
    return this.hoursSummary.summary(query.from, query.to);
  }

  /** El periodo antes de descargar, de toda la compañía. */
  @Get('companies/:companyId/attendance/export/preview')
  @RequirePermission(PERMISSIONS.reportExport, { company: 'companyId' })
  @ZodResponse({ type: ExportPreviewDto })
  companyPreview(@Param('companyId') _companyId: string, @Query() query: ExportQueryDto) {
    return this.payroll.preview(query.from, query.to);
  }

  @Get('businesses/:businessId/attendance/export/payroll')
  @RequirePermission(PERMISSIONS.reportExport, { business: 'businessId' })
  @XlsxDocs()
  async businessPayroll(@Param('businessId') _businessId: string, @Query() query: PayrollExportQueryDto) {
    return xlsxResponse(await this.payroll.file(query.system, query.from, query.to));
  }

  @Get('companies/:companyId/attendance/export/payroll')
  @RequirePermission(PERMISSIONS.reportExport, { company: 'companyId' })
  @XlsxDocs()
  async companyPayroll(@Param('companyId') _companyId: string, @Query() query: PayrollExportQueryDto) {
    return xlsxResponse(await this.payroll.file(query.system, query.from, query.to));
  }

  @Get('businesses/:businessId/attendance/export')
  @RequirePermission(PERMISSIONS.reportExport, { business: 'businessId' })
  @XlsxDocs()
  async business(@Param('businessId') _businessId: string, @Query() query: ExportQueryDto) {
    return xlsxResponse(await this.exports.xlsx(query.from, query.to));
  }

  @Get('companies/:companyId/attendance/export')
  @RequirePermission(PERMISSIONS.reportExport, { company: 'companyId' })
  @XlsxDocs()
  async company(@Param('companyId') _companyId: string, @Query() query: ExportQueryDto) {
    return xlsxResponse(await this.exports.xlsx(query.from, query.to));
  }

  @Get('businesses/:businessId/attendance/export/pdf')
  @RequirePermission(PERMISSIONS.reportExport, { business: 'businessId' })
  @PdfDocs()
  async businessPdf(@Param('businessId') _businessId: string, @Query() query: ExportQueryDto) {
    return pdfResponse(await this.exports.pdf(query.from, query.to));
  }

  @Get('companies/:companyId/attendance/export/pdf')
  @RequirePermission(PERMISSIONS.reportExport, { company: 'companyId' })
  @PdfDocs()
  async companyPdf(@Param('companyId') _companyId: string, @Query() query: ExportQueryDto) {
    return pdfResponse(await this.exports.pdf(query.from, query.to));
  }
}

export const LEADER_CONTROLLERS = [LeaderController, ExportController];
