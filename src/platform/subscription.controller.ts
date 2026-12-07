import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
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
import {
  CANCEL_REASONS,
  SUBSCRIPTION_ACTIONS,
  SUBSCRIPTION_ERRORS,
  SubscriptionService,
} from './subscription.service.js';
import { countActiveSites, countActiveWorkers } from './usage.js';

export { SUBSCRIPTION_ERRORS } from './subscription.service.js';

const planCode = z.string().min(1).max(50);

class CheckoutDto extends createZodDto(
  z
    .object({
      /** "pago": Stripe Checkout para contratar `plan`; "portal": el portal de Stripe (tarjeta, facturas, cancelar). */
      kind: z.enum(['payment', 'portal']),
      plan: planCode.optional(),
    })
    .refine((v) => v.kind !== 'payment' || v.plan !== undefined, {
      message: 'El pago necesita el plan',
      path: ['plan'],
    }),
) {}

class ActionDto extends createZodDto(
  z
    .strictObject({
      action: z.enum(SUBSCRIPTION_ACTIONS),
      /** Para `subscribe` y `change-plan`. */
      plan: planCode.optional(),
      /** Para `cancel`. */
      reason: z.enum(CANCEL_REASONS).optional(),
      comment: z.string().trim().max(500).optional(),
    })
    .refine((v) => !['subscribe', 'change-plan'].includes(v.action) || v.plan !== undefined, {
      message: 'Falta el plan',
      path: ['plan'],
    }),
) {}

/** `Idempotency-Key` opcional del frontend: repetir la misma acción (doble clic, reintento) no la duplica. */
const idempotencyKey = z
  .string()
  .regex(/^[A-Za-z0-9_-]{8,100}$/)
  .optional();
const invoiceCursor = z
  .string()
  .regex(/^in_[A-Za-z0-9]{1,100}$/)
  .optional();

const fail = (status: number, code: string, message: string) =>
  new HttpException({ statusCode: status, code, message }, status);

function parse<S extends z.ZodType>(schema: S, value: unknown, what: string): z.output<S> {
  const r = schema.safeParse(value);
  if (!r.success) throw new HttpException({ statusCode: 400, message: `${what} inválido` }, 400);
  return r.data;
}

/**
 * "Mi suscripción" (ADR 0022): el plan, su estado y el uso contra los límites; lo que la plataforma deja
 * hacer ahora (contratar, cambiar de plan, cancelar, reanudar, pagar lo pendiente, cambiar la tarjeta),
 * las facturas y la vista previa de un cambio. Tempora nunca habla con Stripe. Se ve aunque la compañía
 * esté bloqueada (para saber por qué) y se paga aunque esté en solo lectura. Solo el propietario actúa.
 */
@ApiTags('suscripción')
@Controller('companies/:companyId/subscription')
export class SubscriptionController {
  constructor(
    private readonly store: PlatformStore,
    private readonly subscriptions: SubscriptionService,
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

  /** Lo que se puede hacer ahora, el cambio de plan programado, el cobro pendiente y la tarjeta. */
  @Get('billing')
  @RequirePermission(PERMISSIONS.subscriptionRead, { company: 'companyId' })
  @PlatformAccess({ allowWhenBlocked: true })
  billing(@Param('companyId') companyId: string) {
    return this.subscriptions.billing(companyId);
  }

  @Get('plans')
  @RequirePermission(PERMISSIONS.subscriptionRead, { company: 'companyId' })
  @PlatformAccess({ allowWhenBlocked: true })
  async plans(@Param('companyId') companyId: string) {
    return { items: await this.subscriptions.plans(companyId) };
  }

  @Get('invoices')
  @RequirePermission(PERMISSIONS.subscriptionRead, { company: 'companyId' })
  @PlatformAccess({ allowWhenBlocked: true })
  invoices(@Param('companyId') companyId: string, @Query('after') after: unknown) {
    return this.subscriptions.invoices(companyId, parse(invoiceCursor, after, 'Cursor'));
  }

  /** Cuánto se cobraría al cambiar a `plan`, sin cambiar nada. */
  @Get('plan-change')
  @RequirePermission(PERMISSIONS.subscriptionManage, { company: 'companyId' })
  @PlatformAccess({ allowWhenReadOnly: true })
  previewChange(@Param('companyId') companyId: string, @Query('plan') plan: unknown) {
    return this.subscriptions.previewChange(companyId, parse(planCode, plan, 'Plan'));
  }

  @Post('actions')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.subscriptionManage, { company: 'companyId' })
  @PlatformAccess({ allowWhenReadOnly: true })
  act(
    @Param('companyId') companyId: string,
    @Body() body: ActionDto,
    @Headers('idempotency-key') key: unknown,
  ) {
    return this.subscriptions.act(companyId, body, parse(idempotencyKey, key, 'Idempotency-Key'));
  }

  /** Contrato v1: enlace a Stripe Checkout o al portal. Lo reemplaza `POST actions`. */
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
