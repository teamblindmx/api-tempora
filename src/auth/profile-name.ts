import { APIError } from 'better-auth/api';

const MAX = 100;

/**
 * El nombre que se edita en Mi perfil (`/update-user` de Better Auth, ADR 0034). Better Auth lo guarda tal
 * cual: aquí se pide que tenga algo escrito y no más de 100 caracteres. Si el cuerpo no trae nombre, no se
 * revisa nada (Better Auth responde).
 */
export function nameRule(body: unknown) {
  if (typeof body !== 'object' || body === null || !('name' in body)) return;
  const { name } = body as { name: unknown };
  const length = typeof name === 'string' ? name.trim().length : 0;
  if (length === 0 || length > MAX) {
    throw new APIError('BAD_REQUEST', {
      code: 'TEMPORA_INVALID_NAME',
      message: `Escribe tu nombre, con máximo ${MAX} caracteres.`,
    });
  }
}
