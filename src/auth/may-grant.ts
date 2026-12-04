import type { Axeda, AssignmentScope } from '@teamblind/axeda-core';
import { canGrant, grantorLevel } from './grant-policy.js';

/**
 * ¿Puede `userId` otorgar (o quitar) estos roles en `scope`? Es la misma regla que el gancho de
 * Better Auth aplica a las rutas de Axeda (GRANT_POLICY), para cuando Tempora otorga desde el servidor.
 */
export async function mayGrant(
  axeda: Axeda,
  userId: string,
  scope: AssignmentScope,
  roleKeys: readonly string[],
): Promise<boolean> {
  const target = await axeda.resolveTarget(scope);
  if (!target) return false;
  const scopes = await axeda.scopesFor({ userId }, 'axeda:assignment:manage');
  return canGrant(grantorLevel(scopes, target), roleKeys);
}
