import { ClienteDePlataforma, type Llave } from '@teamblindmx/gestor-global-contrato';
import type { AppConfig } from '../config/config.js';

export const PLATFORM_CLIENT = Symbol('PLATFORM_CLIENT');

/** `k1:secreto` → `{ keyId, secreto }` (el formato lo valida la configuración). */
export function keyFromEnv(value: string | undefined): Llave | undefined {
  if (!value) return undefined;
  const cut = value.indexOf(':');
  return { keyId: value.slice(0, cut), secreto: value.slice(cut + 1) };
}

/** Llaves con que la plataforma firma lo que manda (la vigente y, al rotar, la anterior). */
export function incomingKeys(config: AppConfig): Llave[] {
  if (!config.GG_URL) return [];
  return [config.GG_SECRETO_ENTRANTE, config.GG_SECRETO_ENTRANTE_ANTERIOR]
    .map(keyFromEnv)
    .filter((k): k is Llave => k !== undefined);
}

/** Cliente firmado hacia GestorGlobal (§8), o null si la integración está apagada. */
export function platformClientFromConfig(config: AppConfig): ClienteDePlataforma | null {
  const llave = keyFromEnv(config.GG_SECRETO_SALIENTE);
  if (!config.GG_URL || !llave) return null;
  return new ClienteDePlataforma({ urlBase: config.GG_URL, producto: config.GG_PRODUCTO, llave });
}
