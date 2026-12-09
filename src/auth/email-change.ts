import { APIError } from 'better-auth/api';
import { isPhoneOnlyEmail } from '@teamblind/axeda-better-auth';

/**
 * Agregar un correo a una cuenta que entra por teléfono (Mi cuenta en el frontend). Quien entra por
 * teléfono tiene un correo de relleno (`<número>@phone.invalid`, de Axeda) y sin verificar.
 *
 * Se usa `/change-email` de Better Auth sin `updateEmailWithoutVerification`: el correo se guarda hasta
 * que la persona abre el enlace que llega al correo nuevo, así nadie se queda con un correo ajeno.
 */

/**
 * Por ahora solo se agrega un correo; cambiar uno ya confirmado pediría confirmar también desde el
 * anterior (ADR 0025). Sin sesión responde Better Auth (401).
 */
export function emailChangeRule(currentEmail: string) {
  if (isPhoneOnlyEmail(currentEmail)) return;
  throw new APIError('FORBIDDEN', {
    code: 'TEMPORA_EMAIL_ALREADY_SET',
    message: 'Tu cuenta ya tiene un correo. Para cambiarlo, pide ayuda a soporte.',
  });
}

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
