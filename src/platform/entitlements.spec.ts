import { derechosDePrueba } from '@teamblindmx/gestor-global-contrato/testing';
import { describe, expect, it } from 'vitest';
import { type Permission, PERMISSIONS } from '../auth/permissions.js';
import { decideAccess, fitsLimit, fromContract, LIMITS, limitOf } from './entitlements.js';

const write = (permission: Permission = PERMISSIONS.siteManage) => ({ method: 'PUT', permission }) as const;

describe('acceso según la foto de GestorGlobal (ADR 0022)', () => {
  it('sin foto (compañía fuera de la plataforma, como el piloto) o completo: todo', () => {
    expect(decideAccess(null, write())).toEqual({ allowed: true });
    expect(decideAccess('completo', write())).toEqual({ allowed: true });
  });

  it('solo lectura: lee, pero las escrituras dan 402', () => {
    expect(decideAccess('solo_lectura', { method: 'GET', permission: PERMISSIONS.attendanceRead })).toEqual({
      allowed: true,
    });
    expect(decideAccess('solo_lectura', write())).toEqual({
      allowed: false,
      status: 402,
      code: 'TEMPORA_READ_ONLY',
    });
    expect(decideAccess('solo_lectura', write(PERMISSIONS.attendanceCorrect)).allowed).toBe(false);
  });

  it('solo lectura: los trabajadores siguen marcando y el líder genera el código (decisión 2026-12-04)', () => {
    expect(
      decideAccess('solo_lectura', { method: 'POST', permission: PERMISSIONS.attendanceMark }).allowed,
    ).toBe(true);
    expect(
      decideAccess('solo_lectura', { method: 'POST', permission: PERMISSIONS.dailyCodeShow }).allowed,
    ).toBe(true);
    expect(decideAccess('solo_lectura', { ...write(), allowWhenReadOnly: true }).allowed).toBe(true);
  });

  it('bloqueado: nada, ni marcar ni leer, salvo las rutas marcadas', () => {
    const blocked = { allowed: false, status: 403, code: 'TEMPORA_ACCESS_BLOCKED' };
    expect(decideAccess('bloqueado', { method: 'GET', permission: PERMISSIONS.attendanceRead })).toEqual(
      blocked,
    );
    expect(decideAccess('bloqueado', { method: 'POST', permission: PERMISSIONS.attendanceMark })).toEqual(
      blocked,
    );
    expect(decideAccess('bloqueado', { ...write(), allowWhenReadOnly: true })).toEqual(blocked);
    expect(
      decideAccess('bloqueado', {
        method: 'GET',
        permission: PERMISSIONS.subscriptionRead,
        allowWhenBlocked: true,
      }).allowed,
    ).toBe(true);
  });
});

describe('límites del plan', () => {
  it('null o ausente no limita; un número sí, contando lo que se agrega', () => {
    expect(limitOf(null, LIMITS.activeWorkers)).toBeNull();
    expect(limitOf({ limits: { [LIMITS.activeWorkers]: null } }, LIMITS.activeWorkers)).toBeNull();
    expect(limitOf({ limits: {} }, LIMITS.activeSites)).toBeNull();
    expect(limitOf({ limits: { [LIMITS.activeSites]: 3 } }, LIMITS.activeSites)).toBe(3);
    expect(fitsLimit(null, 1000, 1)).toBe(true);
    expect(fitsLimit(3, 2, 1)).toBe(true);
    expect(fitsLimit(3, 3, 1)).toBe(false);
    // Asignar a quien ya cuenta no suma, aunque ya se haya pasado el límite (p. ej. al bajar de plan).
    expect(fitsLimit(3, 5, 0)).toBe(true);
  });

  it('la foto del contrato pasa completa a la forma de Tempora', () => {
    const d = derechosDePrueba({ version: 7, acceso: 'solo_lectura', limites: { trabajadores_activos: 25 } });
    const e = fromContract('ten_X', 'company-1', d);
    expect(e).toMatchObject({
      tenantId: 'ten_X',
      companyId: 'company-1',
      version: 7,
      access: 'solo_lectura',
    });
    expect(e.limits).toEqual({ trabajadores_activos: 25 });
    expect(e.issuedAt).toBeInstanceOf(Date);
  });
});
