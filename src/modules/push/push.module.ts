import { Body, Controller, Delete, Get, HttpCode, Inject, Module, Param, Post, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { createZodDto, ZodResponse } from 'nestjs-zod';
import { z } from 'zod';
import { PERMISSIONS } from '../../auth/permissions.js';
import { Public, RequirePermission } from '../../auth/require-permission.decorator.js';
import { APP_CONFIG, type AppConfig } from '../../config/config.js';
import { NoticeAudience } from './notice-audience.js';
import { PushDispatcher, PushSubscriptions } from './push.service.js';

/** base64url sin relleno. */
const b64url = z.string().regex(/^[A-Za-z0-9_-]+$/, 'base64url');

class SavePushSubscriptionDto extends createZodDto(
  z.object({
    /** Lo que da `PushSubscription.toJSON()` en el navegador. */
    endpoint: z.url({ protocol: /^https$/ }).max(1024),
    /** `expirationTime` y otros campos del navegador se ignoran. */
    keys: z.object({
      /** Llave pública P-256 del navegador (65 bytes: 87 caracteres). */
      p256dh: b64url.min(86).max(88),
      /** Secreto de 16 bytes (22 caracteres). */
      auth: b64url.min(21).max(24),
    }),
  }),
) {}

class RemovePushSubscriptionDto extends createZodDto(z.object({ endpoint: z.string().max(1024) })) {}

class PushSubscriptionDto extends createZodDto(
  z.object({ id: z.uuid(), createdAt: z.iso.datetime(), updatedAt: z.iso.datetime() }),
) {}

class PushPublicKeyDto extends createZodDto(
  z.object({
    /** false en desarrollo con PUSH_PROVIDER=console: el frontend no pide permiso para notificar. */
    enabled: z.boolean(),
    /** applicationServerKey para `pushManager.subscribe`. */
    publicKey: z.string().nullable(),
  }),
) {}

class PushTestDto extends createZodDto(
  z.object({ sent: z.number().int(), removed: z.number().int(), failed: z.number().int() }),
) {}

@ApiTags('notificaciones')
@Controller('push')
class PushKeyController {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  /** Llave pública VAPID (es pública: no pide sesión). */
  @Get('public-key')
  @Public()
  @ZodResponse({ type: PushPublicKeyDto })
  publicKey() {
    const enabled = this.config.PUSH_PROVIDER === 'webpush';
    return { enabled, publicKey: enabled ? this.config.VAPID_PUBLIC_KEY! : null };
  }
}

/**
 * Notificaciones push de los avisos (ADR 0021). La suscripción vale para toda la compañía de la sede:
 * quien atiende varias sedes de la compañía la registra una vez, en cualquiera de ellas.
 */
@ApiTags('notificaciones')
@Controller('sites/:siteId/push-subscriptions')
class PushSubscriptionsController {
  constructor(private readonly subscriptions: PushSubscriptions) {}

  /** Registra la suscripción de este navegador (idempotente: llamarla en cada inicio de sesión). */
  @Put()
  @RequirePermission(PERMISSIONS.attendanceRead, { site: 'siteId' })
  @ZodResponse({ type: PushSubscriptionDto })
  save(@Param('siteId') _siteId: string, @Body() body: SavePushSubscriptionDto) {
    return this.subscriptions.save(body);
  }

  /** Quita la suscripción de este navegador (al cerrar sesión). */
  @Delete()
  @HttpCode(204)
  @RequirePermission(PERMISSIONS.attendanceRead, { site: 'siteId' })
  async remove(@Param('siteId') _siteId: string, @Body() body: RemovePushSubscriptionDto) {
    await this.subscriptions.remove(body.endpoint);
  }

  /** Manda una notificación de prueba a mis navegadores. */
  @Post('test')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.attendanceRead, { site: 'siteId' })
  @ZodResponse({ type: PushTestDto })
  test(@Param('siteId') _siteId: string) {
    return this.subscriptions.test();
  }
}

/** El PUSH_SENDER lo registra AppModule.forRoot (las pruebas ponen uno falso). */
@Module({
  controllers: [PushKeyController, PushSubscriptionsController],
  providers: [PushSubscriptions, PushDispatcher, NoticeAudience],
  exports: [PushDispatcher, NoticeAudience],
})
export class PushModule {}
