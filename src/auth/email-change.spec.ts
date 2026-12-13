import { describe, expect, it } from 'vitest';
import { confirmEmailOnLink, newEmailLink } from './email-change.js';

describe('El enlace al correo nuevo al cambiarlo', () => {
  const api = 'https://api.tempora.mx/api/auth/verify-email?token=t';
  const linkWith = (callback: string) => `${api}&callbackURL=${encodeURIComponent(callback)}`;
  const callbackOf = (url: string) => new URL(url).searchParams.get('callbackURL');

  it('tras aprobar desde el correo actual, vuelve diciendo que el cambio quedó hecho', () => {
    expect(callbackOf(newEmailLink(linkWith('https://app.tempora.mx/cuenta?correo=aprobado')))).toBe(
      'https://app.tempora.mx/cuenta?correo=confirmado',
    );
    expect(callbackOf(newEmailLink(linkWith('/cuenta?correo=aprobado')))).toBe('/cuenta?correo=confirmado');
  });

  it('deja igual cualquier otro enlace', () => {
    const add = linkWith('/cuenta?correo=confirmado');
    expect(newEmailLink(add)).toBe(add);
    expect(newEmailLink(linkWith('/'))).toBe(linkWith('/'));
    expect(newEmailLink(api)).toBe(api);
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
