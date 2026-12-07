import type { Derechos } from '@teamblindmx/gestor-global-contrato';
import { type Permission, PERMISSIONS } from '../auth/permissions.js';

/**
 * Reglas puras de la foto de derechos de GestorGlobal (ADR 0022): qué deja hacer cada acceso y cuándo
 * se alcanza un límite del plan. Sin Nest ni base de datos.
 */

export type Access = 'completo' | 'solo_lectura' | 'bloqueado';

/** Límites que Tempora declara en su manifiesto. */
export const LIMITS = {
  /** Personas con un rol que marca asistencia (attendance:mark) en la compañía, más invitaciones pendientes. */
  activeWorkers: 'trabajadores_activos',
  /** Sedes de Axeda de la compañía que no están borradas. */
  activeSites: 'sedes_activas',
} as const;
export type LimitKey = (typeof LIMITS)[keyof typeof LIMITS];

/** La foto como la guarda Tempora (platform.instance). */
export interface Entitlements {
  tenantId: string;
  companyId: string;
  version: number;
  access: Access;
  status: string;
  reason: string | null;
  planCode: string;
  planName: string;
  limits: Record<string, number | null>;
  features: Record<string, boolean>;
  trialEndsAt: Date | null;
  periodEndsAt: Date | null;
  cancelAtPeriodEnd: boolean;
  issuedAt: Date;
}

/** Foto del contrato (JSON validado) → forma de Tempora. */
export function fromContract(tenantId: string, companyId: string, d: Derechos): Entitlements {
  return {
    tenantId,
    companyId,
    version: d.version,
    access: d.acceso,
    status: d.estado,
    reason: d.motivo,
    planCode: d.plan.codigo,
    planName: d.plan.nombre,
    limits: { ...d.limites },
    features: { ...d.funciones },
    trialEndsAt: d.pruebaHasta ? new Date(d.pruebaHasta) : null,
    periodEndsAt: d.periodoFin ? new Date(d.periodoFin) : null,
    cancelAtPeriodEnd: d.cancelarAlFinal,
    issuedAt: new Date(d.emitidoEn),
  };
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Permisos con los que se sigue trabajando en solo lectura (decisión de Noel, 2026-12-04): el registro
 * de jornada es obligación legal, así que con el pago vencido los trabajadores siguen marcando (y
 * aceptando el aviso de privacidad) y el líder sigue generando el código del día. Bloqueada, nada.
 */
export const READ_ONLY_ALLOWED: ReadonlySet<Permission> = new Set([
  PERMISSIONS.attendanceMark,
  PERMISSIONS.dailyCodeShow,
]);

export type AccessDecision =
  | { allowed: true }
  | { allowed: false; status: 402 | 403; code: 'TEMPORA_READ_ONLY' | 'TEMPORA_ACCESS_BLOCKED' };

export interface AccessRequest {
  method: string;
  permission: Permission;
  /** La ruta se permite aunque la compañía esté en solo lectura (p. ej. pagar la suscripción). */
  allowWhenReadOnly?: boolean;
  /** La ruta se permite aunque esté bloqueada (ver la suscripción y por qué está bloqueada). */
  allowWhenBlocked?: boolean;
}

/** ¿Deja la foto hacer esta petición? Sin foto (compañía fuera de la plataforma, como el piloto): sí. */
export function decideAccess(access: Access | null, req: AccessRequest): AccessDecision {
  if (access === null || access === 'completo') return { allowed: true };
  if (access === 'bloqueado') {
    return req.allowWhenBlocked
      ? { allowed: true }
      : { allowed: false, status: 403, code: 'TEMPORA_ACCESS_BLOCKED' };
  }
  if (SAFE_METHODS.has(req.method.toUpperCase())) return { allowed: true };
  if (req.allowWhenReadOnly || READ_ONLY_ALLOWED.has(req.permission)) return { allowed: true };
  return { allowed: false, status: 402, code: 'TEMPORA_READ_ONLY' };
}

/** El límite de la foto para `key`: null = sin límite (o sin foto, o la foto no lo trae). */
export function limitOf(e: Pick<Entitlements, 'limits'> | null, key: LimitKey): number | null {
  if (!e) return null;
  const v = e.limits[key];
  return typeof v === 'number' ? v : null;
}

/** ¿Cabe `adding` más sobre `current` sin pasar `limit`? Un límite null no limita. */
export function fitsLimit(limit: number | null, current: number, adding: number): boolean {
  if (adding <= 0 || limit === null) return true;
  return current + adding <= limit;
}
