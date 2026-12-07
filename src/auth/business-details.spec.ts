import { describe, expect, it } from 'vitest';
import { businessDetailsProblems } from './business-details.js';

describe('Datos de un negocio', () => {
  it('acepta los campos de Tempora, todos opcionales', () => {
    expect(businessDetailsProblems({})).toEqual([]);
    expect(
      businessDetailsProblems({
        description: 'Planta de ensamble en el Bajío',
        code: 'MFG-01',
        contact: { name: 'Laura Pérez', phone: '+523312345678', email: 'laura@empresa.mx' },
      }),
    ).toEqual([]);
    expect(businessDetailsProblems({ contact: { email: 'laura@empresa.mx' } })).toEqual([]);
  });

  it('rechaza campos que Tempora no conoce, también dentro del contacto', () => {
    expect(businessDetailsProblems({ color: 'rojo' })).toEqual(['color']);
    expect(businessDetailsProblems({ contact: { fax: '123' } })).toEqual(['contact.fax']);
  });

  it('dice qué campo no sirve', () => {
    expect(businessDetailsProblems({ description: 'x'.repeat(301) })).toEqual(['description']);
    expect(businessDetailsProblems({ code: '' })).toEqual(['code']);
    expect(businessDetailsProblems({ code: ' MFG ' })).toEqual(['code']);
    expect(businessDetailsProblems({ contact: { phone: '3312345678' } })).toEqual(['contact.phone']);
    expect(businessDetailsProblems({ contact: { email: 'laura' } })).toEqual(['contact.email']);
    expect(businessDetailsProblems({ contact: { email: 'Laura@Empresa.mx' } })).toEqual(['contact.email']);
    expect(businessDetailsProblems({ description: 42 })).toEqual(['description']);
  });

  it('el metadata debe ser un objeto', () => {
    expect(businessDetailsProblems('hola')).toEqual(['(metadata)']);
    expect(businessDetailsProblems(null)).toEqual(['(metadata)']);
  });
});
