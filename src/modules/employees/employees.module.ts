import { Body, Controller, Get, HttpCode, Module, Param, Post, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { PERMISSIONS } from '../../auth/permissions.js';
import { RequirePermission } from '../../auth/require-permission.decorator.js';
import { AuditModule } from '../audit/audit.module.js';
import {
  ChangeRoleInputDto,
  EmployeeDto,
  EmployeeListDto,
  EmployeeListQueryDto,
  EmployeeProfileInputDto,
  EmployeeSummaryDto,
  OffboardInputDto,
  OffboardResultDto,
  ResendVerificationResultDto,
} from './employees.schemas.js';
import { EmployeesService } from './employees.service.js';
import { StaffDirectory } from './staff.directory.js';

/**
 * Personas del lugar con sus datos de recursos humanos. Se consulta desde la compañía (administrador de
 * compañía), el negocio (administrador de negocio) o la sede (líder: solo la suya). La lista une a
 * Axeda (quién es y qué rol tiene) con Tempora (departamento, puesto, foto y sede base).
 *
 * Alta: se invita con `POST /api/auth/axeda/invitation/create` (pasa por la política de roles, ADR 0010).
 * Baja: `POST .../employees/:userId/offboard` quita de una vez los roles de la persona en el lugar, con la
 * misma política. Además se capturan los datos de recursos humanos; la asistencia ya registrada nunca se borra.
 */
@ApiTags('empleados')
@Controller()
class EmployeesController {
  constructor(private readonly employees: EmployeesService) {}

  // Compañía ---------------------------------------------------------------------------------------

  @Get('companies/:companyId/employees')
  @RequirePermission(PERMISSIONS.employeeRead, { company: 'companyId' })
  @ZodResponse({ type: EmployeeListDto })
  listForCompany(@Param('companyId') _companyId: string, @Query() query: EmployeeListQueryDto) {
    return this.employees.list('company', query);
  }

  /** Totales del lugar (personas, bloqueadas, sin confirmar, con datos laborales incompletos). */
  @Get('companies/:companyId/employees/summary')
  @RequirePermission(PERMISSIONS.employeeRead, { company: 'companyId' })
  @ZodResponse({ type: EmployeeSummaryDto })
  summaryForCompany(@Param('companyId') _companyId: string) {
    return this.employees.summary('company');
  }

  @Get('companies/:companyId/employees/:userId')
  @RequirePermission(PERMISSIONS.employeeRead, { company: 'companyId' })
  @ZodResponse({ type: EmployeeDto })
  getForCompany(@Param('companyId') _companyId: string, @Param('userId') userId: string) {
    return this.employees.get('company', userId);
  }

  /** Captura los datos de recursos humanos. Lo que no mandes se queda igual; `null` lo borra. */
  @Put('companies/:companyId/employees/:userId')
  @RequirePermission(PERMISSIONS.employeeManage, { company: 'companyId' })
  @ZodResponse({ type: EmployeeDto })
  updateForCompany(
    @Param('companyId') _companyId: string,
    @Param('userId') userId: string,
    @Body() body: EmployeeProfileInputDto,
  ) {
    return this.employees.updateProfile('company', userId, body);
  }

  /** Da de baja a la persona de la compañía: le quita sus roles (los que puedas quitar). */
  @Post('companies/:companyId/employees/:userId/offboard')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.employeeManage, { company: 'companyId' })
  @ZodResponse({ type: OffboardResultDto })
  offboardForCompany(
    @Param('companyId') _companyId: string,
    @Param('userId') userId: string,
    @Body() body: OffboardInputDto,
  ) {
    return this.employees.offboard('company', userId, body.reason);
  }

  /** Cambia el rol de la persona en uno de sus lugares (otorga el nuevo y quita el anterior). */
  @Post('companies/:companyId/employees/:userId/change-role')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.employeeManage, { company: 'companyId' })
  @ZodResponse({ type: EmployeeDto })
  changeRoleForCompany(
    @Param('companyId') _companyId: string,
    @Param('userId') userId: string,
    @Body() body: ChangeRoleInputDto,
  ) {
    return this.employees.changeRole('company', userId, body);
  }

  /** Vuelve a mandar el correo de confirmación de la persona (si tiene un correo sin confirmar). */
  @Post('companies/:companyId/employees/:userId/resend-verification')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.employeeManage, { company: 'companyId' })
  @ZodResponse({ type: ResendVerificationResultDto })
  resendVerificationForCompany(@Param('companyId') _companyId: string, @Param('userId') userId: string) {
    return this.employees.resendVerification('company', userId);
  }

  // Negocio ----------------------------------------------------------------------------------------

  @Get('businesses/:businessId/employees')
  @RequirePermission(PERMISSIONS.employeeRead, { business: 'businessId' })
  @ZodResponse({ type: EmployeeListDto })
  listForBusiness(@Param('businessId') _businessId: string, @Query() query: EmployeeListQueryDto) {
    return this.employees.list('business', query);
  }

  @Get('businesses/:businessId/employees/summary')
  @RequirePermission(PERMISSIONS.employeeRead, { business: 'businessId' })
  @ZodResponse({ type: EmployeeSummaryDto })
  summaryForBusiness(@Param('businessId') _businessId: string) {
    return this.employees.summary('business');
  }

  @Get('businesses/:businessId/employees/:userId')
  @RequirePermission(PERMISSIONS.employeeRead, { business: 'businessId' })
  @ZodResponse({ type: EmployeeDto })
  getForBusiness(@Param('businessId') _businessId: string, @Param('userId') userId: string) {
    return this.employees.get('business', userId);
  }

  @Put('businesses/:businessId/employees/:userId')
  @RequirePermission(PERMISSIONS.employeeManage, { business: 'businessId' })
  @ZodResponse({ type: EmployeeDto })
  updateForBusiness(
    @Param('businessId') _businessId: string,
    @Param('userId') userId: string,
    @Body() body: EmployeeProfileInputDto,
  ) {
    return this.employees.updateProfile('business', userId, body);
  }

  @Post('businesses/:businessId/employees/:userId/offboard')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.employeeManage, { business: 'businessId' })
  @ZodResponse({ type: OffboardResultDto })
  offboardForBusiness(
    @Param('businessId') _businessId: string,
    @Param('userId') userId: string,
    @Body() body: OffboardInputDto,
  ) {
    return this.employees.offboard('business', userId, body.reason);
  }

  /** Cambia el rol de la persona en uno de sus lugares del negocio (otorga el nuevo y quita el anterior). */
  @Post('businesses/:businessId/employees/:userId/change-role')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.employeeManage, { business: 'businessId' })
  @ZodResponse({ type: EmployeeDto })
  changeRoleForBusiness(
    @Param('businessId') _businessId: string,
    @Param('userId') userId: string,
    @Body() body: ChangeRoleInputDto,
  ) {
    return this.employees.changeRole('business', userId, body);
  }

  @Post('businesses/:businessId/employees/:userId/resend-verification')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.employeeManage, { business: 'businessId' })
  @ZodResponse({ type: ResendVerificationResultDto })
  resendVerificationForBusiness(@Param('businessId') _businessId: string, @Param('userId') userId: string) {
    return this.employees.resendVerification('business', userId);
  }

  // Sede (solo lectura: el líder ve a su equipo) ----------------------------------------------------

  @Get('sites/:siteId/employees')
  @RequirePermission(PERMISSIONS.employeeRead, { site: 'siteId' })
  @ZodResponse({ type: EmployeeListDto })
  listForSite(@Param('siteId') _siteId: string, @Query() query: EmployeeListQueryDto) {
    return this.employees.list('site', query);
  }

  @Get('sites/:siteId/employees/summary')
  @RequirePermission(PERMISSIONS.employeeRead, { site: 'siteId' })
  @ZodResponse({ type: EmployeeSummaryDto })
  summaryForSite(@Param('siteId') _siteId: string) {
    return this.employees.summary('site');
  }

  @Get('sites/:siteId/employees/:userId')
  @RequirePermission(PERMISSIONS.employeeRead, { site: 'siteId' })
  @ZodResponse({ type: EmployeeDto })
  getForSite(@Param('siteId') _siteId: string, @Param('userId') userId: string) {
    return this.employees.get('site', userId);
  }
}

@Module({
  imports: [AuditModule],
  controllers: [EmployeesController],
  providers: [EmployeesService, StaffDirectory],
  exports: [EmployeesService],
})
export class EmployeesModule {}
