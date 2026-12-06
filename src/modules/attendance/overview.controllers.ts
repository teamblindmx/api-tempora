import { Controller, Get, Param, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { PERMISSIONS } from '../../auth/permissions.js';
import { RequirePermission } from '../../auth/require-permission.decorator.js';
import { AttendanceOverviewDto, DayQueryDto } from './attendance.schemas.js';
import { OverviewService } from './overview.service.js';

/**
 * Resumen de jornada para quien administra varias sedes. `?date=YYYY-MM-DD` es el día en la zona de cada
 * sede (sin él, hoy en cada una); el detalle de personas se pide por sede con `sites/:siteId/attendance/day`.
 */
@ApiTags('jornada')
@Controller()
class OverviewController {
  constructor(private readonly overview: OverviewService) {}

  @Get('companies/:companyId/attendance/summary')
  @RequirePermission(PERMISSIONS.attendanceRead, { company: 'companyId' })
  @ZodResponse({ type: AttendanceOverviewDto })
  forCompany(@Param('companyId') _companyId: string, @Query() query: DayQueryDto) {
    return this.overview.summary(query.date);
  }

  @Get('businesses/:businessId/attendance/summary')
  @RequirePermission(PERMISSIONS.attendanceRead, { business: 'businessId' })
  @ZodResponse({ type: AttendanceOverviewDto })
  forBusiness(@Param('businessId') _businessId: string, @Query() query: DayQueryDto) {
    return this.overview.summary(query.date);
  }
}

export const OVERVIEW_CONTROLLERS = [OverviewController];
