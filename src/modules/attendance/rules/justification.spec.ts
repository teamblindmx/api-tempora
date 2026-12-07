import { describe, expect, it } from 'vitest';
import { authorOf, disputeProblem, isParty, justificationProblem } from './justification.js';

const base = { workDate: '2026-12-01', today: '2026-12-02', workday: true };

describe('justificationProblem (regla 12, versión simple)', () => {
  it('un retardo se justifica si la jornada es retardo', () => {
    expect(
      justificationProblem({ ...base, kind: 'late', record: { late: true, checkOutKind: null } }),
    ).toBeNull();
    expect(justificationProblem({ ...base, kind: 'late', record: { late: false, checkOutKind: null } })).toBe(
      'not-late',
    );
    expect(justificationProblem({ ...base, kind: 'late', record: null })).toBe('no-record');
  });

  it('una salida anticipada, si la salida fue anticipada', () => {
    expect(
      justificationProblem({ ...base, kind: 'early-exit', record: { late: false, checkOutKind: 'early' } }),
    ).toBeNull();
    expect(
      justificationProblem({ ...base, kind: 'early-exit', record: { late: false, checkOutKind: 'regular' } }),
    ).toBe('not-early-exit');
  });

  it('una falta: día laborable ya pasado y sin jornada', () => {
    expect(justificationProblem({ ...base, kind: 'absence', record: null })).toBeNull();
    expect(
      justificationProblem({ ...base, kind: 'absence', record: { late: false, checkOutKind: null } }),
    ).toBe('has-record');
    expect(justificationProblem({ ...base, kind: 'absence', record: null, workday: false })).toBe(
      'not-workday',
    );
    expect(justificationProblem({ ...base, kind: 'absence', record: null, workDate: '2026-12-02' })).toBe(
      'future',
    );
  });

  it('ni en el futuro ni de hace más de 31 días', () => {
    const rec = { late: true, checkOutKind: null };
    expect(justificationProblem({ ...base, kind: 'late', record: rec, workDate: '2026-12-03' })).toBe(
      'future',
    );
    expect(justificationProblem({ ...base, kind: 'late', record: rec, workDate: '2026-10-31' })).toBe(
      'too-old',
    );
    expect(justificationProblem({ ...base, kind: 'late', record: rec, workDate: '2026-11-01' })).toBeNull();
  });
});

describe('disputa (regla 12, ADR 0019)', () => {
  const now = new Date('2026-12-10T12:00:00Z');
  const parties = {
    userId: 'w',
    submittedAt: new Date('2026-12-09T12:00:00Z'),
    resolvedBy: null,
    resolvedAt: null,
  };
  it('la del líder, pendiente, la disputa el trabajador (y nadie más)', () => {
    const j = { ...parties, status: 'pending' as const, submittedBy: 'l' };
    expect(authorOf(j)).toBe('leader');
    expect(disputeProblem(j, 'w', now)).toBeNull();
    expect(disputeProblem(j, 'l', now)).toBe('not-yours');
  });
  it('la del trabajador solo se disputa si el líder la rechazó', () => {
    const j = { ...parties, submittedBy: 'w' };
    expect(disputeProblem({ ...j, status: 'pending' }, 'w', now)).toBe('not-disputable');
    expect(disputeProblem({ ...j, status: 'approved', resolvedBy: 'l', resolvedAt: now }, 'w', now)).toBe(
      'not-disputable',
    );
    expect(
      disputeProblem({ ...j, status: 'rejected', resolvedBy: 'l', resolvedAt: now }, 'w', now),
    ).toBeNull();
  });
  it('hasta 7 días', () => {
    const j = { ...parties, status: 'pending' as const, submittedBy: 'l' };
    expect(disputeProblem(j, 'w', new Date('2026-12-16T12:00:00Z'))).toBeNull();
    expect(disputeProblem(j, 'w', new Date('2026-12-16T12:00:01Z'))).toBe('too-late');
  });
  it('Recursos Humanos no decide si es parte', () => {
    const j = { ...parties, status: 'disputed' as const, submittedBy: 'w', resolvedBy: 'l', resolvedAt: now };
    expect(isParty(j, 'w')).toBe(true);
    expect(isParty(j, 'l')).toBe(true);
    expect(isParty(j, 'rh')).toBe(false);
  });
});
