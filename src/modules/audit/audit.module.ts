import { Controller, Get, Inject, Module, Param, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { AUTH, type AuthService } from '../../auth/auth.js';
import { RequirePermission } from '../../auth/require-permission.decorator.js';
import { PERMISSIONS } from '../../auth/permissions.js';
import { TenantDb } from '../../database/tenant-db.service.js';
import { AuditService } from './audit.service.js';

const Text = z.string().trim().min(1).max(200);

class AuditQueryDto extends createZodDto(
  z.object({
    limit: z.coerce.number().int().min(1).max(200).default(50),
    /** Acción exacta o su prefijo, por ejemplo `attendance.` trae todas las de jornada. */
    action: Text.optional(),
    targetType: Text.optional(),
    targetId: Text.optional(),
    actorUserId: Text.optional(),
    from: z.iso.datetime({ offset: true }).optional(),
    to: z.iso.datetime({ offset: true }).optional(),
    /** Paginación: el `id` de la última entrada recibida; devuelve las anteriores a esa. */
    before: z
      .string()
      .regex(/^\d{1,18}$/)
      .optional(),
  }),
) {}

/**
 * Bitácora de la compañía, de la más reciente a la más antigua. Se puede filtrar y paginar con `before`;
 * cada entrada trae el nombre de quien la hizo (`actorName`, nulo si fue el sistema o ya no existe).
 */
@ApiTags('auditoría')
@Controller('companies/:companyId/audit')
class AuditController {
  constructor(
    private readonly db: TenantDb,
    @Inject(AUTH) private readonly auth: AuthService,
  ) {}

  @Get()
  @RequirePermission(PERMISSIONS.auditRead, { company: 'companyId' })
  async list(@Param('companyId') _companyId: string, @Query() q: AuditQueryDto) {
    const rows = await this.db.run((tx, companyId) =>
      tx.auditLog.findMany({
        where: {
          companyId,
          ...(q.action ? { action: { startsWith: q.action } } : {}),
          ...(q.targetType ? { targetType: q.targetType } : {}),
          ...(q.targetId ? { targetId: q.targetId } : {}),
          ...(q.actorUserId ? { actorUserId: q.actorUserId } : {}),
          ...(q.from || q.to
            ? {
                occurredAt: {
                  gte: q.from ? new Date(q.from) : undefined,
                  lte: q.to ? new Date(q.to) : undefined,
                },
              }
            : {}),
          ...(q.before ? { id: { lt: BigInt(q.before) } } : {}),
        },
        orderBy: { id: 'desc' },
        take: q.limit,
      }),
    );
    const names = await this.actorNames(rows.flatMap((r) => (r.actorUserId ? [r.actorUserId] : [])));
    return rows.map((r) => ({
      ...r,
      id: r.id.toString(),
      actorName: (r.actorUserId && names.get(r.actorUserId)) || null,
    }));
  }

  private async actorNames(ids: string[]) {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return new Map<string, string>();
    const { rows } = await this.auth.pool.query<{ id: string; name: string }>(
      `SELECT id, name FROM "user" WHERE id = ANY($1)`,
      [unique],
    );
    return new Map(rows.map((r) => [r.id, r.name]));
  }
}

@Module({ controllers: [AuditController], providers: [AuditService], exports: [AuditService] })
export class AuditModule {}
