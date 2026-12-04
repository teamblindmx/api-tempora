import { Inject, Injectable } from '@nestjs/common';
import type { BasePrisma } from '../database/prisma-client.js';
import { PRISMA_BASE } from '../database/tenant-db.service.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { z } from 'zod';
import type { Entitlements } from './entitlements.js';

type Row = Prisma.PlatformInstanceGetPayload<object>;

// La base solo tiene lo que escribió esta misma clase con una foto ya validada; se valida igual al leer.
const accessSchema = z.enum(['completo', 'solo_lectura', 'bloqueado']);
const limitsSchema = z.record(z.string(), z.number().int().nullable());
const featuresSchema = z.record(z.string(), z.boolean());

const toEntitlements = (r: Row): Entitlements => ({
  tenantId: r.tenantId,
  companyId: r.companyId,
  version: r.version,
  access: accessSchema.parse(r.access),
  status: r.status,
  reason: r.reason,
  planCode: r.planCode,
  planName: r.planName,
  limits: limitsSchema.parse(r.limits),
  features: featuresSchema.parse(r.features),
  trialEndsAt: r.trialEndsAt,
  periodEndsAt: r.periodEndsAt,
  cancelAtPeriodEnd: r.cancelAtPeriodEnd,
  issuedAt: r.issuedAt,
});

const toData = (e: Entitlements) => ({
  version: e.version,
  access: e.access,
  status: e.status,
  reason: e.reason,
  planCode: e.planCode,
  planName: e.planName,
  limits: e.limits,
  features: e.features,
  trialEndsAt: e.trialEndsAt,
  periodEndsAt: e.periodEndsAt,
  cancelAtPeriodEnd: e.cancelAtPeriodEnd,
  issuedAt: e.issuedAt,
});

export type ApplyResult = 'aplicado' | 'obsoleto';

/**
 * Esquema platform (ADR 0022): la foto de derechos de cada compañía de GestorGlobal y los eventos ya
 * recibidos. No lleva RLS (no es de una compañía); la usan el guard de acceso, el contrato y la
 * reconciliación. Nunca guarda datos de nómina.
 */
@Injectable()
export class PlatformStore {
  constructor(@Inject(PRISMA_BASE) private readonly db: BasePrisma) {}

  async byCompany(companyId: string): Promise<Entitlements | null> {
    const r = await this.db.platformInstance.findUnique({ where: { companyId } });
    return r ? toEntitlements(r) : null;
  }

  async byTenant(tenantId: string): Promise<Entitlements | null> {
    const r = await this.db.platformInstance.findUnique({ where: { tenantId } });
    return r ? toEntitlements(r) : null;
  }

  async all(): Promise<Entitlements[]> {
    return (await this.db.platformInstance.findMany({ orderBy: { createdAt: 'asc' } })).map(toEntitlements);
  }

  async create(e: Entitlements): Promise<void> {
    await this.db.platformInstance.create({
      data: { tenantId: e.tenantId, companyId: e.companyId, ...toData(e) },
    });
  }

  /**
   * Guarda la foto solo si su versión es mayor que la guardada (en una sola sentencia, sin carrera
   * entre dos entregas del mismo evento).
   */
  async apply(e: Entitlements): Promise<ApplyResult> {
    const { count } = await this.db.platformInstance.updateMany({
      where: { tenantId: e.tenantId, version: { lt: e.version } },
      data: toData(e),
    });
    return count > 0 ? 'aplicado' : 'obsoleto';
  }

  async eventResult(id: string): Promise<string | null> {
    return (await this.db.platformReceivedEvent.findUnique({ where: { id } }))?.result ?? null;
  }

  async recordEvent(event: { id: string; type: string; tenantId: string | null; result: string }) {
    await this.db.platformReceivedEvent.upsert({
      where: { id: event.id },
      create: { id: event.id, type: event.type, tenantId: event.tenantId, result: event.result },
      update: {},
    });
  }
}
