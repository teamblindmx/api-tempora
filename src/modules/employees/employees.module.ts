import { Body, Controller, Get, HttpCode, Module, Param, Post, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { PERMISSIONS } from '../../auth/permissions.js';
import { RequirePermission } from '../../auth/require-permission.decorator.js';
import { AuditModule } from '../audit/audit.module.js';
import {
  EmployeeDto,
  EmployeeListDto,
  EmployeeListQueryDto,
  EmployeeProfileInputDto,
  OffboardInputDto,
  OffboardResultDto,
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

  // Negocio ----------------------------------------------------------------------------------------

  @Get('businesses/:businessId/employees')
  @RequirePermission(PERMISSIONS.employeeRead, { business: 'businessId' })
  @ZodResponse({ type: EmployeeListDto })
  listForBusiness(@Param('businessId') _businessId: string, @Query() query: EmployeeListQueryDto) {
    return this.employees.list('business', query);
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

  // Sede (solo lectura: el líder ve a su equipo) ----------------------------------------------------

  @Get('sites/:siteId/employees')
  @RequirePermission(PERMISSIONS.employeeRead, { site: 'siteId' })
  @ZodResponse({ type: EmployeeListDto })
  listForSite(@Param('siteId') _siteId: string, @Query() query: EmployeeListQueryDto) {
    return this.employees.list('site', query);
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
