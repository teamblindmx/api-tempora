import { Body, Controller, Get, Module, Param, Post, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { PERMISSIONS } from '../../auth/permissions.js';
import { RequirePermission } from '../../auth/require-permission.decorator.js';
import { AuditModule } from '../audit/audit.module.js';
import { StaffDirectory } from '../employees/staff.directory.js';
import {
  BusinessCreatedDto,
  BusinessHeadsDto,
  NewBusinessDto,
  NewSiteDto,
  SetHeadDto,
  SetHrDto,
  SiteCreatedDto,
  SiteHeadsDto,
} from './structure.schemas.js';
import { StructureService } from './structure.service.js';

/**
 * Negocios y sedes con su responsable (ADR 0033). Crear un negocio o una sede se hace aquí y no en las rutas
 * de Axeda (que lo rechazan), porque nacen con su administrador o su líder en el mismo paso. Renombrar,
 * desactivar, eliminar y restaurar siguen en Axeda.
 */
@ApiTags('estructura')
@Controller()
class StructureController {
  constructor(private readonly structure: StructureService) {}

  /** Crea un negocio con su administrador (obligatorio) y RH (opcional). Solo el propietario. */
  @Post('companies/:companyId/businesses')
  @RequirePermission(PERMISSIONS.siteManage, { company: 'companyId' })
  @ZodResponse({ status: 201, type: BusinessCreatedDto })
  createBusiness(@Param('companyId') _companyId: string, @Body() body: NewBusinessDto) {
    return this.structure.createBusiness(body);
  }

  /** Quién administra el negocio y quién es su RH. */
  @Get('businesses/:businessId/heads')
  @RequirePermission(PERMISSIONS.siteRead, { business: 'businessId' })
  @ZodResponse({ type: BusinessHeadsDto })
  businessHeads(@Param('businessId') _businessId: string) {
    return this.structure.businessHeads();
  }

  /** Nombra o cambia al administrador del negocio (queda uno). Solo el propietario. */
  @Put('businesses/:businessId/admin')
  @RequirePermission(PERMISSIONS.employeeManage, { business: 'businessId' })
  @ZodResponse({ type: BusinessHeadsDto })
  setBusinessAdmin(@Param('businessId') _businessId: string, @Body() body: SetHeadDto) {
    return this.structure.setBusinessAdmin(body.userId, body.reason);
  }

  /** Nombra, cambia o quita (`userId: null`) a RH del negocio. Solo el propietario. */
  @Put('businesses/:businessId/hr')
  @RequirePermission(PERMISSIONS.employeeManage, { business: 'businessId' })
  @ZodResponse({ type: BusinessHeadsDto })
  setBusinessHr(@Param('businessId') _businessId: string, @Body() body: SetHrDto) {
    return this.structure.setBusinessHr(body.userId, body.reason);
  }

  /** Crea una sede del negocio con su líder (obligatorio). El administrador del negocio o el propietario. */
  @Post('businesses/:businessId/sites')
  @RequirePermission(PERMISSIONS.siteManage, { business: 'businessId' })
  @ZodResponse({ status: 201, type: SiteCreatedDto })
  createSite(@Param('businessId') _businessId: string, @Body() body: NewSiteDto) {
    return this.structure.createSite(body);
  }

  /** Quién lidera la sede. */
  @Get('sites/:siteId/heads')
  @RequirePermission(PERMISSIONS.siteRead, { site: 'siteId' })
  @ZodResponse({ type: SiteHeadsDto })
  siteHeads(@Param('siteId') _siteId: string) {
    return this.structure.siteHeads();
  }

  /** Nombra o cambia al líder de la sede (queda uno; el anterior sigue como trabajador). */
  @Put('sites/:siteId/leader')
  @RequirePermission(PERMISSIONS.employeeManage, { site: 'siteId' })
  @ZodResponse({ type: SiteHeadsDto })
  setSiteLeader(@Param('siteId') _siteId: string, @Body() body: SetHeadDto) {
    return this.structure.setSiteLeader(body.userId, body.reason);
  }
}

@Module({
  imports: [AuditModule],
  controllers: [StructureController],
  providers: [StructureService, StaffDirectory],
})
export class StructureModule {}
