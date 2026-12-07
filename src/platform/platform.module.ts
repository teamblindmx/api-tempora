import { Module } from '@nestjs/common';
import {
  FirmaDelContratoGuard,
  OPCIONES_DE_FIRMA,
  type OpcionesDeFirma,
} from '@teamblindmx/gestor-global-contrato/nest';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { AuditModule } from '../modules/audit/audit.module.js';
import { incomingKeys, PLATFORM_CLIENT, platformClientFromConfig } from './platform-client.js';
import { PlatformController } from './platform.controller.js';
import { PlatformService } from './platform.service.js';
import { Reconciliation } from './reconciliation.js';
import { SubscriptionController } from './subscription.controller.js';
import { SubscriptionService } from './subscription.service.js';

/**
 * Integración con GestorGlobal, la plataforma del dueño (contrato v1, ADR 0022): las rutas internas
 * que firma la plataforma, "Mi suscripción" y la reconciliación. PlatformStore (la foto) lo da
 * AppModule, porque también la lee PermissionGuard.
 */
@Module({
  imports: [AuditModule],
  controllers: [PlatformController, SubscriptionController],
  providers: [
    {
      provide: OPCIONES_DE_FIRMA,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig): OpcionesDeFirma => {
        const keys = incomingKeys(config);
        // Sin GG_URL no hay llaves: toda firma da 401.
        return {
          producto: config.GG_PRODUCTO,
          obtenerLlaves: (who) => (who === config.GG_PRODUCTO ? keys : []),
        };
      },
    },
    FirmaDelContratoGuard,
    { provide: PLATFORM_CLIENT, inject: [APP_CONFIG], useFactory: platformClientFromConfig },
    PlatformService,
    SubscriptionService,
    Reconciliation,
  ],
  exports: [Reconciliation],
})
export class PlatformModule {}
