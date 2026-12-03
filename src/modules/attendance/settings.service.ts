import { Injectable } from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import { TenantDb } from '../../database/tenant-db.service.js';
import type { RequestContext } from '../../tenancy/request-context.js';
import { AuditService } from '../audit/audit.service.js';
import { DEFAULT_PAYROLL_WEEK_START } from './rules/overtime.js';

/**
 * Ajustes de nómina de la compañía (ADR 0018). Por ahora, el primer día de la semana de nómina, con
 * el que se topan las horas extra dobles (9 por semana). Sin fila, valen los de omisión.
 */
@Injectable()
export class SettingsService {
  constructor(
    private readonly db: TenantDb,
    private readonly audit: AuditService,
    private readonly cls: ClsService<RequestContext>,
  ) {}

  get() {
    return this.db.run(async (tx, companyId) => {
      const s = await tx.companySettings.findFirst({ where: { companyId } });
      return {
        companyId,
        payrollWeekStart: s?.payrollWeekStart ?? DEFAULT_PAYROLL_WEEK_START,
        updatedAt: s?.updatedAt.toISOString() ?? null,
        updatedBy: s?.updatedBy ?? null,
      };
    });
  }

  /**
   * Cambiar el inicio de la semana cambia cómo se separan las dobles y triples de las semanas que se
   * consulten o exporten después (también las pasadas): se calcula, no se guarda.
   */
  update(input: { payrollWeekStart: number }) {
    const actorId = this.cls.get('actor')?.userId;
    if (!actorId) throw new Error('Esta operación necesita una sesión');
    return this.db.run(async (tx, companyId) => {
      const before = await tx.companySettings.findFirst({ where: { companyId } });
      const saved = await tx.companySettings.upsert({
        where: { companyId },
        create: { companyId, payrollWeekStart: input.payrollWeekStart, updatedBy: actorId },
        update: { payrollWeekStart: input.payrollWeekStart, updatedBy: actorId },
      });
      await this.audit.record(tx, companyId, {
        action: 'settings.update',
        targetType: 'company',
        targetId: companyId,
        before: { payrollWeekStart: before?.payrollWeekStart ?? DEFAULT_PAYROLL_WEEK_START },
        after: { payrollWeekStart: saved.payrollWeekStart },
      });
      return {
        companyId,
        payrollWeekStart: saved.payrollWeekStart,
        updatedAt: saved.updatedAt.toISOString(),
        updatedBy: saved.updatedBy,
      };
    });
  }
}
