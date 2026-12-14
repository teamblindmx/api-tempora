import { Controller, Inject, type MessageEvent, Module, Param, Sse } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { ClsService } from 'nestjs-cls';
import type { Observable } from 'rxjs';
import { PERMISSIONS } from '../../auth/permissions.js';
import { RequirePermission } from '../../auth/require-permission.decorator.js';
import { type BasePrisma, withCompany } from '../../database/prisma-client.js';
import { PRISMA_BASE } from '../../database/tenant-db.service.js';
import type { RequestContext } from '../../tenancy/request-context.js';
import { LiveEvents } from './live-events.service.js';

/**
 * Señales en vivo (ADR 0033), con el mismo permiso que las pantallas que actualizan. El frontend abre la de
 * lo que tiene en pantalla: la sede (líder, encargado), el negocio o la compañía (gestor). Solo dicen qué
 * cambió; los datos se piden por REST, con sus permisos de siempre.
 */
@ApiTags('señales en vivo')
@Controller()
class LiveController {
  constructor(
    private readonly live: LiveEvents,
    private readonly cls: ClsService<RequestContext>,
    @Inject(PRISMA_BASE) private readonly base: BasePrisma,
  ) {}

  private userId(): string {
    const userId = this.cls.get('actor')?.userId;
    if (!userId) throw new Error('Señales sin sesión');
    return userId;
  }

  private companyId(): string {
    const companyId = this.cls.get('companyId');
    if (!companyId) throw new Error('Señales sin compañía');
    return companyId;
  }

  @Sse('sites/:siteId/events')
  @RequirePermission(PERMISSIONS.attendanceRead, { site: 'siteId' })
  site(@Param('siteId') siteId: string): Observable<MessageEvent> {
    const companyId = this.companyId();
    return this.live.stream(this.userId(), (c, s) => c === companyId && s === siteId);
  }

  /** Las sedes del negocio se leen al conectarse; una sede nueva entra en la siguiente reconexión. */
  @Sse('businesses/:businessId/events')
  @RequirePermission(PERMISSIONS.attendanceRead, { business: 'businessId' })
  async business(@Param('businessId') businessId: string): Promise<Observable<MessageEvent>> {
    const companyId = this.companyId();
    const userId = this.userId();
    const sites = await withCompany(this.base, companyId, (tx) =>
      tx.site.findMany({ where: { companyId, businessId }, select: { id: true } }),
    );
    const ids = new Set(sites.map((s) => s.id));
    return this.live.stream(userId, (c, s) => c === companyId && ids.has(s));
  }

  @Sse('companies/:companyId/events')
  @RequirePermission(PERMISSIONS.attendanceRead, { company: 'companyId' })
  company(): Observable<MessageEvent> {
    const companyId = this.companyId();
    return this.live.stream(this.userId(), (c) => c === companyId);
  }
}

@Module({
  controllers: [LiveController],
  providers: [LiveEvents],
  exports: [LiveEvents],
})
export class LiveModule {}
