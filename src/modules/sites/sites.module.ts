import { Body, Controller, Get, Module, NotFoundException, Param, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { ClsService } from 'nestjs-cls';
import { ZodResponse } from 'nestjs-zod';
import { PERMISSIONS } from '../../auth/permissions.js';
import { RequirePermission } from '../../auth/require-permission.decorator.js';
import type { RequestContext } from '../../tenancy/request-context.js';
import { AuditModule } from '../audit/audit.module.js';
import { SiteDto, SiteOverviewListDto, SiteSettingsDto } from './sites.schemas.js';
import { SitesDirectory } from './sites.directory.js';
import { SitesRepository } from './sites.repository.js';

type SiteRow = NonNullable<Awaited<ReturnType<SitesRepository['findById']>>>;
const toDto = (s: SiteRow) => ({
  ...s,
  latitude: s.latitude.toNumber(),
  longitude: s.longitude.toNumber(),
  createdAt: s.createdAt.toISOString(),
  updatedAt: s.updatedAt.toISOString(),
});

/**
 * Datos de Tempora de las sedes. La sede se crea con su líder (POST /businesses/:businessId/sites, ADR
 * 0033) y aquí se le pone ubicación y radio. Un líder de sede ve solo la suya; ajustar su ubicación, radio u horario
 * (`site:manage`) es de los administradores, porque de eso depende la validez del registro de jornada.
 */
@ApiTags('sedes')
@Controller()
class SitesController {
  constructor(
    private readonly sites: SitesRepository,
    private readonly directory: SitesDirectory,
    private readonly cls: ClsService<RequestContext>,
  ) {}

  @Get('companies/:companyId/sites')
  @RequirePermission(PERMISSIONS.siteRead, { company: 'companyId' })
  @ZodResponse({ type: [SiteDto] })
  async list(@Param('companyId') _companyId: string) {
    return (await this.sites.list()).map(toDto);
  }

  /**
   * Todas las sedes de la compañía en Axeda, con nombre y estado, y si ya tienen ubicación en Tempora.
   * Es la lista del gestor: `GET companies/:companyId/sites` solo trae las ya configuradas.
   */
  @Get('companies/:companyId/sites/overview')
  @RequirePermission(PERMISSIONS.siteRead, { company: 'companyId' })
  @ZodResponse({ type: SiteOverviewListDto })
  overviewForCompany(@Param('companyId') _companyId: string) {
    return this.overview();
  }

  /** Lo mismo, solo las sedes de un negocio. */
  @Get('businesses/:businessId/sites/overview')
  @RequirePermission(PERMISSIONS.siteRead, { business: 'businessId' })
  @ZodResponse({ type: SiteOverviewListDto })
  overviewForBusiness(@Param('businessId') _businessId: string) {
    return this.overview();
  }

  private async overview() {
    const companyId = this.cls.get('companyId');
    if (!companyId) throw new Error('La lista de sedes necesita una ruta de compañía o negocio');
    const [axeda, settings] = await Promise.all([
      this.directory.list({ companyId, businessId: this.cls.get('businessId') }),
      this.sites.list(),
    ]);
    const byId = new Map(settings.map((s) => [s.id, s]));
    const items = axeda.map((a) => {
      const s = byId.get(a.id);
      return {
        ...a,
        configured: !!s,
        settings: s
          ? {
              latitude: s.latitude.toNumber(),
              longitude: s.longitude.toNumber(),
              radiusM: s.radiusM,
              timezone: s.timezone,
              shiftStart: s.shiftStart,
              shiftEnd: s.shiftEnd,
              lateToleranceMin: s.lateToleranceMin,
              restDays: s.restDays,
              updatedAt: s.updatedAt.toISOString(),
            }
          : null,
      };
    });
    return { items, total: items.length };
  }

  @Get('sites/:siteId')
  @RequirePermission(PERMISSIONS.siteRead, { site: 'siteId' })
  @ZodResponse({ type: SiteDto })
  async get(@Param('siteId') siteId: string) {
    const site = await this.sites.findById(siteId);
    if (!site) throw new NotFoundException('La sede no tiene ubicación configurada');
    return toDto(site);
  }

  @Put('sites/:siteId')
  @RequirePermission(PERMISSIONS.siteManage, { site: 'siteId' })
  @ZodResponse({ type: SiteDto })
  async save(@Param('siteId') _siteId: string, @Body() body: SiteSettingsDto) {
    return toDto(await this.sites.save(body));
  }
}

@Module({
  imports: [AuditModule],
  controllers: [SitesController],
  providers: [SitesRepository, SitesDirectory],
  exports: [SitesDirectory],
})
export class SitesModule {}
