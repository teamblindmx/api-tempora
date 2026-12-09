import { describe, expect, it } from 'vitest';
import { verificationLink } from './verification-link.js';

const API = 'https://api.tempora.mx/api/auth/verify-email?token=abc';
const APP = 'https://app.tempora.mx';
const callbackOf = (url: string) => new URL(url).searchParams.get('callbackURL');

describe('Enlace de confirmación de correo', () => {
  it('sin callbackURL, o con "/", lleva a la pantalla de correo confirmado del frontend', () => {
    expect(callbackOf(verificationLink(`${API}&callbackURL=%2F`, APP))).toBe(`${APP}/correo-verificado`);
    expect(callbackOf(verificationLink(API, `${APP}/`))).toBe(`${APP}/correo-verificado`);
  });

  it('una ruta relativa va a esa ruta del frontend', () => {
    expect(callbackOf(verificationLink(`${API}&callbackURL=%2Fcuenta`, APP))).toBe(`${APP}/cuenta`);
  });

  it('respeta un callbackURL absoluto y conserva el token', () => {
    const url = verificationLink(`${API}&callbackURL=${encodeURIComponent(`${APP}/correo-verificado`)}`, APP);
    expect(callbackOf(url)).toBe(`${APP}/correo-verificado`);
    expect(new URL(url).searchParams.get('token')).toBe('abc');
    expect(callbackOf(verificationLink(`${API}&callbackURL=%2F%2Fotro.mx`, APP))).toBe('//otro.mx');
  });
});
