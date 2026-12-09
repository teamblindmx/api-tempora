import { describe, expect, it } from 'vitest';
import { confirmEmailOnLink, emailChangeRule } from './email-change.js';

describe('Agregar un correo a una cuenta de teléfono', () => {
  it('se permite cuando la cuenta tiene el correo de relleno', () => {
    expect(() => emailChangeRule('523312345678@phone.invalid')).not.toThrow();
  });

  it('no cambia un correo que la cuenta ya tiene', () => {
    expect(() => emailChangeRule('rosa@taller.mx')).toThrow(
      expect.objectContaining({ body: expect.objectContaining({ code: 'TEMPORA_EMAIL_ALREADY_SET' }) }),
    );
  });
});

describe('Correo confirmado al abrir el enlace', () => {
  it('marca confirmado el correo nuevo al abrir el enlace', () => {
    expect(confirmEmailOnLink({ email: 'rosa@taller.mx', emailVerified: false }, '/verify-email')).toEqual({
      data: { emailVerified: true },
    });
  });

  it('no toca nada fuera del enlace ni otros cambios', () => {
    expect(
      confirmEmailOnLink({ email: 'rosa@taller.mx', emailVerified: false }, '/update-user'),
    ).toBeUndefined();
    expect(confirmEmailOnLink({ email: 'rosa@taller.mx', emailVerified: false }, undefined)).toBeUndefined();
    expect(confirmEmailOnLink({ emailVerified: true }, '/verify-email')).toBeUndefined();
    expect(
      confirmEmailOnLink({ email: '523312345678@phone.invalid', emailVerified: false }, '/verify-email'),
    ).toBeUndefined();
    expect(
      confirmEmailOnLink({ email: 'rosa@taller.mx', emailVerified: true }, '/verify-email'),
    ).toBeUndefined();
  });
});
