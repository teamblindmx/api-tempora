import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  Param,
  Post,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { ClienteDePlataforma } from '@teamblindmx/gestor-global-contrato';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { AUTH, type AuthService } from '../auth/auth.js';
import { PERMISSIONS } from '../auth/permissions.js';
import { PlatformAccess, RequirePermission } from '../auth/require-permission.decorator.js';
import { Clock } from '../common/clock.js';
import { APP_CONFIG, type AppConfig, appUrl } from '../config/config.js';
import { LIMITS } from './entitlements.js';
import { PLATFORM_CLIENT } from './platform-client.js';
import { PlatformStore } from './platform-store.js';
import { countActiveSites, countActiveWorkers } from './usage.js';

export const SUBSCRIPTION_ERRORS = {
  /** La compañía no está en GestorGlobal (como el piloto): no hay plan que pagar. */
  notInPlatform: 'TEMPORA_NOT_IN_PLATFORM',
  /** La integración está apagada (sin GG_URL) o la plataforma no respondió. */
  platformUnavailable: 'TEMPORA_PLATFORM_UNAVAILABLE',
} as const;

class CheckoutDto extends createZodDto(
  z
    .object({
      /** "pago": Stripe Checkout para contratar `plan`; "portal": el portal de Stripe (tarjeta, facturas, cancelar). */
      kind: z.enum(['payment', 'portal']),
      plan: z.string().min(1).max(50).optional(),
    })
    .refine((v) => v.kind !== 'payment' || v.plan !== undefined, {
      message: 'El pago necesita el plan',
      path: ['plan'],
    }),
) {}

const fail = (status: number, code: string, message: string) =>
  new HttpException({ statusCode: status, code, message }, status);

/**
 * "Mi suscripción" (ADR 0022): el plan, su estado y el uso contra los límites, y el enlace de pago.
 * Tempora nunca habla con Stripe: pide el enlace a GestorGlobal. Se ve aunque la compañía esté
 * bloqueada (para saber por qué) y se paga aunque esté en solo lectura.
 */
@ApiTags('suscripción')
@Controller('companies/:companyId/subscription')
export class SubscriptionController {
  constructor(
    private readonly store: PlatformStore,
    @Inject(AUTH) private readonly auth: AuthService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(PLATFORM_CLIENT) private readonly client: ClienteDePlataforma | null,
    private readonly clock: Clock,
  ) {}

  @Get()
  @RequirePermission(PERMISSIONS.subscriptionRead, { company: 'companyId' })
  @PlatformAccess({ allowWhenBlocked: true })
  async get(@Param('companyId') companyId: string) {
    const e = await this.store.byCompany(companyId);
    if (!e) return { inPlatform: false as const };
    const workers = await countActiveWorkers(this.auth.pool, companyId, this.clock.now());
    return {
      inPlatform: true as const,
      plan: { code: e.planCode, name: e.planName },
      status: e.status,
      access: e.access,
      reason: e.reason,
      limits: e.limits,
      usage: {
        [LIMITS.activeWorkers]: workers.total,
        [LIMITS.activeSites]: await countActiveSites(this.auth.pool, companyId),
      },
      trialEndsAt: e.trialEndsAt?.toISOString() ?? null,
      periodEndsAt: e.periodEndsAt?.toISOString() ?? null,
      cancelAtPeriodEnd: e.cancelAtPeriodEnd,
    };
  }

  @Post('checkout')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.subscriptionManage, { company: 'companyId' })
  @PlatformAccess({ allowWhenReadOnly: true })
  async checkout(@Param('companyId') companyId: string, @Body() body: CheckoutDto) {
    const e = await this.store.byCompany(companyId);
    if (!e) throw fail(404, SUBSCRIPTION_ERRORS.notInPlatform, 'La compañía no tiene plan en la plataforma');
    if (!this.client)
      throw fail(503, SUBSCRIPTION_ERRORS.platformUnavailable, 'La plataforma no está configurada');
    try {
      const url = await this.client.sesionDeFacturacion(e.tenantId, {
        tipo: body.kind === 'payment' ? 'pago' : 'portal',
        ...(body.plan ? { plan: body.plan } : {}),
        volverA: `${appUrl(this.config)}/suscripcion`,
      });
      return { url };
    } catch {
      throw fail(
        HttpStatus.BAD_GATEWAY,
        SUBSCRIPTION_ERRORS.platformUnavailable,
        'La plataforma no respondió; intenta de nuevo',
      );
    }
  }
}
