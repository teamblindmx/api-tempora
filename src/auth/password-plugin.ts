import type { BetterAuthPlugin } from 'better-auth';
import { APIError, createAuthEndpoint, sensitiveSessionMiddleware } from 'better-auth/api';
import { z } from 'zod';

/**
 * Crear la contraseña desde Mi cuenta (ADR 0026). Quien entró por teléfono (registro, invitación por
 * WhatsApp o acceso con código) no tiene contraseña y nunca se le pidió una; sin ella no puede entrar con
 * correo aunque ya lo haya agregado y confirmado. Better Auth solo trae `setPassword` para el servidor y
 * `/change-password`, que pide la actual: estas dos rutas cubren el hueco.
 *
 * - `GET /api/auth/tempora/password-status`: `{ hasPassword }`, para que el frontend ofrezca crear o cambiar.
 * - `POST /api/auth/tempora/password` `{ newPassword }`: la crea, con las mismas reglas de longitud que el
 *   registro. Si ya tiene una, 400 `PASSWORD_ALREADY_SET`: para cambiarla está `/change-password`.
 */
export const passwordPlugin = () =>
  ({
    id: 'tempora-password',
    endpoints: {
      passwordStatus: createAuthEndpoint(
        '/tempora/password-status',
        { method: 'GET', use: [sensitiveSessionMiddleware] },
        async (ctx) => {
          const account = await ctx.context.internalAdapter.findCredentialAccount(
            ctx.context.session.user.id,
          );
          return ctx.json({ hasPassword: Boolean(account?.password) });
        },
      ),
      createPassword: createAuthEndpoint(
        '/tempora/password',
        {
          method: 'POST',
          body: z.object({ newPassword: z.string() }),
          use: [sensitiveSessionMiddleware],
        },
        async (ctx) => {
          const { newPassword } = ctx.body;
          const { minPasswordLength, maxPasswordLength } = ctx.context.password.config;
          if (newPassword.length < minPasswordLength) {
            throw new APIError('BAD_REQUEST', { code: 'PASSWORD_TOO_SHORT', message: 'Password too short' });
          }
          if (newPassword.length > maxPasswordLength) {
            throw new APIError('BAD_REQUEST', { code: 'PASSWORD_TOO_LONG', message: 'Password too long' });
          }
          const userId = ctx.context.session.user.id;
          const account = await ctx.context.internalAdapter.findCredentialAccount(userId);
          if (account?.password) {
            throw new APIError('BAD_REQUEST', {
              code: 'PASSWORD_ALREADY_SET',
              message: 'Tu cuenta ya tiene contraseña. Para cambiarla, escribe primero la actual.',
            });
          }
          const password = await ctx.context.password.hash(newPassword);
          if (account) await ctx.context.internalAdapter.updateAccount(account.id, { password });
          else
            await ctx.context.internalAdapter.linkAccount({
              userId,
              providerId: 'credential',
              accountId: userId,
              password,
            });
          return ctx.json({ status: true });
        },
      ),
    },
    // Solo crearla cuenta en el tope (5 cada 5 minutos por IP); consultar el estado no.
    rateLimit: [{ pathMatcher: (path: string) => path === '/tempora/password', window: 300, max: 5 }],
  }) satisfies BetterAuthPlugin;
