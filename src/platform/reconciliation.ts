import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import type { ClienteDePlataforma } from '@teamblindmx/gestor-global-contrato';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { fromContract } from './entitlements.js';
import { PLATFORM_CLIENT } from './platform-client.js';
import { PlatformStore } from './platform-store.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Reconciliación (§8.2): al arrancar y una vez al día pide a la plataforma la foto vigente de cada
 * compañía, por si se perdió un evento. Guarda solo las de versión mayor. Nunca tumba la API.
 */
@Injectable()
export class Reconciliation implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('GestorGlobal');
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly store: PlatformStore,
    @Inject(PLATFORM_CLIENT) private readonly client: ClienteDePlataforma | null,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  onApplicationBootstrap() {
    if (!this.client || this.config.NODE_ENV === 'test') return;
    void this.run();
    this.timer = setInterval(() => void this.run(), DAY_MS);
    this.timer.unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  /** Devuelve cuántas fotos cambiaron. */
  async run(): Promise<number> {
    if (!this.client) return 0;
    let changed = 0;
    for (const i of await this.store.all()) {
      try {
        const snapshot = await this.client.derechos(i.tenantId);
        if ((await this.store.apply(fromContract(i.tenantId, i.companyId, snapshot))) === 'aplicado')
          changed++;
      } catch (e) {
        this.logger.warn(
          `No se pudo reconciliar ${i.tenantId}: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
    if (changed > 0) this.logger.log(`Reconciliación: ${changed} foto(s) al día.`);
    return changed;
  }
}
