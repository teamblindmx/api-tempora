import { describe, expect, it } from 'vitest';
import {
  audiencesOfUser,
  kindsFor,
  recipientsOf,
  splitAudience,
  type SiteAudience,
} from './notice-audience.js';

const row = (
  userId: string,
  o: Partial<{ atSite: boolean; reads: boolean; arbiter: boolean; manager: boolean }>,
) => ({
  userId,
  atSite: false,
  reads: false,
  arbiter: false,
  manager: false,
  ...o,
});

describe('splitAudience', () => {
  it('reparte líder, encargado, RH y administrador en un solo grupo cada uno', () => {
    const a = splitAudience([
      row('lider', { atSite: true, reads: true }),
      row('encargado', { atSite: true, reads: true }),
      row('rh', { reads: true, arbiter: true }),
      row('rh-sede', { atSite: true, reads: true, arbiter: true }),
      row('dueño', { reads: true, arbiter: true, manager: true }),
      row('trabajador', { atSite: true }),
    ]);
    expect([...a.site]).toEqual(['lider', 'encargado']);
    expect([...a.hr]).toEqual(['rh', 'rh-sede']);
    expect([...a.admin]).toEqual(['dueño']);
  });

  it('sin Recursos Humanos, lo suyo le llega al administrador', () => {
    const a = splitAudience([row('dueño', { manager: true }), row('lider', { atSite: true, reads: true })]);
    expect([...a.hr]).toEqual(['dueño']);
  });
});

describe('recipientsOf y kindsFor', () => {
  const a: SiteAudience = {
    name: 'Centro',
    companyId: 'c',
    businessId: null,
    site: new Set(['lider', 'encargado']),
    hr: new Set(['rh']),
    admin: new Set(['dueño']),
  };

  it('los retardos y las justificaciones del día son solo del líder y su encargado', () => {
    expect([...recipientsOf('attendance-review', a, 'w')]).toEqual(['lider', 'encargado']);
    expect([...recipientsOf('justification', a, 'w')]).toEqual(['lider', 'encargado']);
  });

  it('las disputas son de RH; el tope de horas y el desacuerdo, del líder y de RH', () => {
    expect([...recipientsOf('justification-dispute', a, 'w')]).toEqual(['rh']);
    expect([...recipientsOf('overtime-limit', a, 'w')]).toEqual(['lider', 'encargado', 'rh']);
    expect([...recipientsOf('record-disagreement', a, 'w')]).toEqual(['lider', 'encargado', 'rh']);
  });

  it('los avisos de operación y del plan son del administrador', () => {
    expect([...recipientsOf('daily-summary', a, null)]).toEqual(['dueño']);
    expect([...recipientsOf('plan-limit', a, null)]).toEqual(['dueño']);
  });

  it('nadie recibe el aviso que trata de sí mismo', () => {
    expect([...recipientsOf('site-change', a, 'lider')]).toEqual(['encargado']);
  });

  it('cada quien ve los tipos de su grupo', () => {
    expect(kindsFor(audiencesOfUser(a, 'rh'))).toEqual([
      'overtime-limit',
      'justification-dispute',
      'record-disagreement',
      'absence-streak',
      'payroll-close',
      'pending-consent',
      'stale-invitation',
    ]);
    expect(kindsFor(audiencesOfUser(a, 'dueño'))).not.toContain('attendance-review');
    expect(kindsFor(audiencesOfUser(a, 'lider'))).not.toContain('daily-summary');
  });
});
