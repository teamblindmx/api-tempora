import { isPhoneOnlyEmail } from '@teamblind/axeda-better-auth';

/**
 * El correo de la cuenta desde Mi perfil, con `/change-email` de Better Auth sin
 * `updateEmailWithoutVerification`: el correo no cambia al pedirlo, sino al abrir los enlaces, así nadie se
 * queda con un correo ajeno.
 *
 * - Quien entra por teléfono tiene un correo de relleno (`<número>@phone.invalid`, de Axeda) y sin verificar:
 *   lo agrega con un enlace que llega al correo nuevo (ADR 0025).
 * - Quien ya tiene un correo confirmado lo cambia en dos pasos (ADR 0034): aprueba desde el actual
 *   (`sendChangeEmailConfirmation`) y Better Auth manda entonces el enlace al nuevo; al abrirlo, cambia.
 */

/**
 * Al abrir el enlace, Better Auth cambia el correo pero conserva el `emailVerified` de antes (falso en
 * quien entra por teléfono), y con eso no podría entrar con su correo. Abrir el enlace que llegó al
 * correo nuevo ya prueba que es suyo: se marca confirmado. Solo en `/verify-email` y solo cuando el
 * cambio trae el correo nuevo.
 */
export function confirmEmailOnLink(
  data: { email?: unknown; emailVerified?: unknown },
  path: string | undefined,
): { data: { emailVerified: true } } | undefined {
  if (path !== '/verify-email') return undefined;
  if (typeof data.email !== 'string' || isPhoneOnlyEmail(data.email)) return undefined;
  if (data.emailVerified !== false) return undefined;
  return { data: { emailVerified: true } };
}

/** Lo que el frontend lee en `?correo=` al volver: aprobó desde el correo actual, o el cambio quedó hecho. */
const APPROVED = 'aprobado';
const CONFIRMED = 'confirmado';

/**
 * Better Auth manda el enlace al correo nuevo con el mismo `callbackURL` que el de aprobar. El frontend pide
 * volver a `/cuenta?correo=aprobado` tras aprobar; en el enlace del correo nuevo eso se cambia a
 * `correo=confirmado`, la misma vuelta que al agregar un correo, para que diga que el cambio quedó hecho.
 * Cualquier otro enlace queda igual.
 */
export function newEmailLink(url: string): string {
  const link = new URL(url);
  const callback = link.searchParams.get('callbackURL');
  if (!callback) return url;
  const absolute = /^https?:\/\//i.test(callback);
  const target = new URL(callback, 'http://relativo.invalid');
  if (target.searchParams.get('correo') !== APPROVED) return url;
  target.searchParams.set('correo', CONFIRMED);
  link.searchParams.set(
    'callbackURL',
    absolute ? target.toString() : `${target.pathname}${target.search}${target.hash}`,
  );
  return link.toString();
}
