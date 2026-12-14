import { describe, expect, it } from 'vitest';
import { GRANT_POLICY, PERMISSIONS, ROLE_PLACES, ROLES } from './permissions.js';

describe('roles', () => {
  it('hay seis roles de Tempora (el dueño de la plataforma es el administrador global de Axeda)', () => {
    expect(Object.keys(ROLES).toSorted()).toEqual([
      'acting-leader',
      'business-admin',
      'hr',
      'leader',
      'owner',
      'worker',
    ]);
  });

  it('solo el propietario paga la suscripción y solo la plataforma lo otorga (ADR 0022)', () => {
    const owner: readonly string[] = ROLES.owner.permissions;
    const admin: readonly string[] = ROLES['business-admin'].permissions;
    expect(owner).toContain('subscription:manage');
    expect(admin).not.toContain('subscription:manage');
    for (const p of admin) expect(owner, p).toContain(p);
    expect(ROLES['business-admin'].permissions as readonly string[]).not.toContain('subscription:read');
    expect(GRANT_POLICY.owner).toBe('global');
  });

  it('Recursos Humanos decide disputas pero no resuelve, marca ni designa (ADR 0019)', () => {
    const hr: readonly string[] = ROLES.hr.permissions;
    expect(hr).toContain(PERMISSIONS.justificationArbitrate);
    for (const p of [
      PERMISSIONS.justificationResolve,
      PERMISSIONS.attendanceMarkManual,
      PERMISSIONS.actingLeaderDesignate,
    ])
      expect(hr).not.toContain(p);
    const leader: readonly string[] = ROLES.leader.permissions;
    expect(leader).not.toContain(PERMISSIONS.justificationArbitrate);
    const acting: readonly string[] = ROLES['acting-leader'].permissions;
    expect(acting).not.toContain(PERMISSIONS.actingLeaderDesignate);
  });

  it('el líder arma las cuadrillas de su sede; el encargado no (ADR 0020)', () => {
    expect(ROLES.leader.permissions as readonly string[]).toContain(PERMISSIONS.crewManage);
    expect(ROLES['acting-leader'].permissions as readonly string[]).not.toContain(PERMISSIONS.crewManage);
    expect(ROLES.worker.permissions as readonly string[]).not.toContain(PERMISSIONS.crewManage);
  });

  it('el encargado solo tiene permisos que el líder ya tiene', () => {
    const leader = new Set<string>(ROLES.leader.permissions);
    for (const p of ROLES['acting-leader'].permissions) expect(leader.has(p), p).toBe(true);
  });

  it('el trabajador no ve asistencia de otros ni autoriza horas extra', () => {
    const worker: readonly string[] = ROLES.worker.permissions;
    expect(worker).not.toContain(PERMISSIONS.attendanceRead);
    expect(worker).not.toContain(PERMISSIONS.overtimeAuthorize);
  });

  it('ni el encargado ni el trabajador pueden otorgar roles', () => {
    for (const role of [ROLES['acting-leader'], ROLES.worker]) {
      expect(role.permissions.some((p: string) => p.startsWith('axeda:'))).toBe(false);
    }
  });

  it('el líder cubre los permisos del trabajador y del encargado (Axeda lo exige para otorgarlos)', () => {
    const leader = new Set<string>(ROLES.leader.permissions);
    for (const p of [...ROLES.worker.permissions, ...ROLES['acting-leader'].permissions])
      expect(leader.has(p), p).toBe(true);
  });

  it('todo rol tiene una regla de quién lo otorga', () => {
    expect(Object.keys(GRANT_POLICY).toSorted()).toEqual(Object.keys(ROLES).toSorted());
    expect(Object.keys(ROLE_PLACES).toSorted()).toEqual(Object.keys(ROLES).toSorted());
  });
});

describe('jerarquía (ADR 0033)', () => {
  it('cada rol vive en su nivel y lo otorga o lo quita solo un nivel más alto', () => {
    expect(ROLE_PLACES).toEqual({
      owner: ['company'],
      'business-admin': ['business'],
      hr: ['business'],
      leader: ['site'],
      worker: ['site'],
      'acting-leader': ['site'],
    });
    // El trabajador y el encargado son de la sede y los nombra el líder, que también es de la sede.
    expect(GRANT_POLICY).toEqual({
      owner: 'global',
      'business-admin': 'company',
      hr: 'company',
      leader: 'business',
      worker: 'site',
      'acting-leader': 'site',
    });
  });
});
