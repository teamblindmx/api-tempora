import { describe, expect, it } from 'vitest';
import { nameRule } from './profile-name.js';

const invalid = expect.objectContaining({
  body: expect.objectContaining({ code: 'TEMPORA_INVALID_NAME' }),
});

describe('El nombre en Mi perfil', () => {
  it('acepta un nombre escrito', () => {
    expect(() => nameRule({ name: 'Rosa Martínez' })).not.toThrow();
    expect(() => nameRule({ name: 'x'.repeat(100) })).not.toThrow();
  });

  it('rechaza un nombre vacío, solo con espacios o demasiado largo', () => {
    expect(() => nameRule({ name: '' })).toThrow(invalid);
    expect(() => nameRule({ name: '   ' })).toThrow(invalid);
    expect(() => nameRule({ name: 'x'.repeat(101) })).toThrow(invalid);
    expect(() => nameRule({ name: 42 })).toThrow(invalid);
  });

  it('no revisa nada si no se cambia el nombre', () => {
    expect(() => nameRule({ image: null })).not.toThrow();
    expect(() => nameRule(undefined)).not.toThrow();
  });
});
