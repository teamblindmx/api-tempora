import { Injectable } from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import { TenantDb } from '../../database/tenant-db.service.js';
import type { RequestContext } from '../../tenancy/request-context.js';
import { AuditService } from '../audit/audit.service.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import { DEFAULT_PAYROLL_WEEK_START } from './rules/overtime.js';
import { type PayrollCodes, payrollCodesOf } from './rules/payroll-incidences.js';

/**
 * Ajustes de nómina de la compañía: el primer día de la semana de nómina, con el que se topan las horas
 * extra dobles (9 por semana; ADR 0018), y las claves de incidencia del sistema de nómina (ADR 0032).
 * Sin fila, valen los de omisión.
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
        payrollCodes: payrollCodesOf(s?.payrollCodes),
        updatedAt: s?.updatedAt.toISOString() ?? null,
        updatedBy: s?.updatedBy ?? null,
      };
    });
  }

  /**
   * Cambiar el inicio de la semana cambia cómo se separan las dobles y triples de las semanas que se
   * consulten o exporten después (también las pasadas): se calcula, no se guarda.
   */
  update(input: { payrollWeekStart?: number; payrollCodes?: Partial<PayrollCodes> }) {
    const actorId = this.cls.get('actor')?.userId;
    if (!actorId) throw new Error('Esta operación necesita una sesión');
    return this.db.run(async (tx, companyId) => {
      const before = await tx.companySettings.findFirst({ where: { companyId } });
      const codesBefore = payrollCodesOf(before?.payrollCodes);
      const codes = { ...codesBefore, ...input.payrollCodes } as Prisma.InputJsonObject;
      const weekStart = input.payrollWeekStart ?? before?.payrollWeekStart ?? DEFAULT_PAYROLL_WEEK_START;
      const saved = await tx.companySettings.upsert({
        where: { companyId },
        create: { companyId, payrollWeekStart: weekStart, payrollCodes: codes, updatedBy: actorId },
        update: { payrollWeekStart: weekStart, payrollCodes: codes, updatedBy: actorId },
      });
      await this.audit.record(tx, companyId, {
        action: 'settings.update',
        targetType: 'company',
        targetId: companyId,
        before: {
          payrollWeekStart: before?.payrollWeekStart ?? DEFAULT_PAYROLL_WEEK_START,
          payrollCodes: codesBefore,
        },
        after: { payrollWeekStart: saved.payrollWeekStart, payrollCodes: codes },
      });
      return {
        companyId,
        payrollWeekStart: saved.payrollWeekStart,
        payrollCodes: payrollCodesOf(saved.payrollCodes),
        updatedAt: saved.updatedAt.toISOString(),
        updatedBy: saved.updatedBy,
      };
    });
  }
}
