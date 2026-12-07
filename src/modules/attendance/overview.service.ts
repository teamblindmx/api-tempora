import { Injectable } from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import { TenantDb } from '../../database/tenant-db.service.js';
import type { RequestContext } from '../../tenancy/request-context.js';
import { SitesDirectory } from '../sites/sites.directory.js';
import { LeaderService } from './leader.service.js';

type Totals = Record<(typeof KEYS)[number], number>;
const KEYS = [
  'expected',
  'arrived',
  'missing',
  'commission',
  'dayOff',
  'open',
  'closed',
  'pendingExit',
  'needsReview',
  'manual',
  'late',
] as const;
const emptyTotals = (): Totals => ({
  expected: 0,
  arrived: 0,
  missing: 0,
  commission: 0,
  dayOff: 0,
  open: 0,
  closed: 0,
  pendingExit: 0,
  needsReview: 0,
  manual: 0,
  late: 0,
});
const addTo = (totals: Totals, summary: Totals) => {
  for (const key of KEYS) totals[key] += summary[key];
};

/**
 * Vista del gestor: el resumen del día de cada sede de la compañía (o de un negocio) y su total. Reusa el
 * panel del líder sede por sede, así que las cifras coinciden con las que ve cada líder. Las sedes sin
 * configurar no tienen jornada y se reportan aparte.
 */
@Injectable()
export class OverviewService {
  constructor(
    private readonly db: TenantDb,
    private readonly sites: SitesDirectory,
    private readonly leader: LeaderService,
    private readonly cls: ClsService<RequestContext>,
  ) {}

  async summary(date: string | undefined) {
    const companyId = this.cls.get('companyId');
    if (!companyId) throw new Error('El resumen necesita una ruta de compañía o negocio');
    const [axeda, configured] = await Promise.all([
      this.sites.list({ companyId, businessId: this.cls.get('businessId') }),
      this.db.run((tx) => tx.site.findMany({ select: { id: true } })),
    ]);
    const known = new Set(configured.map((s) => s.id));
    const active = axeda.filter((s) => s.status === 'active');

    const sites = [];
    const totals = emptyTotals();
    // Una por una: cada sede abre su propia transacción y no hay por qué agotar el pool.
    for (const s of active.filter((a) => known.has(a.id))) {
      const d = await this.leader.dayFor(s.id, date);
      sites.push({
        site: { id: s.id, name: s.name, businessId: s.businessId, businessName: s.businessName },
        date: d.date,
        today: d.today,
        timezone: d.timezone,
        shift: d.shift,
        day: d.day,
        summary: d.summary,
      });
      addTo(totals, d.summary);
    }
    return {
      sites,
      totals,
      notConfigured: active
        .filter((a) => !known.has(a.id))
        .map((s) => ({ id: s.id, name: s.name, businessId: s.businessId, businessName: s.businessName })),
    };
  }
}
