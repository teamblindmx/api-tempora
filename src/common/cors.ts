import type { NextFunction, Request, Response } from 'express';

/** Métodos que usa la API. */
const METHODS = 'GET, POST, PUT, PATCH, DELETE, OPTIONS';
/** Cabeceras que el frontend necesita leer: el tiempo de espera de un 429, el nombre del Excel y el id de la petición. */
const EXPOSED = 'x-retry-after, retry-after, content-disposition, x-request-id';
/** Cuánto puede recordar el navegador una respuesta de preflight, en segundos. */
const MAX_AGE_S = 600;

/**
 * CORS con credenciales para los orígenes de confianza (TRUSTED_ORIGINS), para cuando frontend y API
 * están en subdominios distintos (app.tempora.mx y api.tempora.mx). Con un solo origen (proxy) no
 * hace falta, y tampoco estorba: solo contesta a los orígenes de la lista.
 *
 * - Un origen que no está en la lista no recibe ninguna cabecera: el navegador bloquea la respuesta.
 * - Nunca se usa `*` (no es válido con cookies) ni se refleja un origen sin comprobarlo.
 * - El preflight (OPTIONS con `Origin` y `Access-Control-Request-Method`) se contesta aquí con 204, antes
 *   del guard de permisos y de Better Auth, que no lo conocen.
 * - Es complemento de la defensa CSRF, no sustituto: PermissionGuard sigue rechazando una escritura con
 *   cookie desde un origen ajeno.
 */
export function corsMiddleware(trusted: ReadonlySet<string>) {
  return (req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    if (!origin || !trusted.has(origin)) return next();

    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Expose-Headers', EXPOSED);
    // La respuesta depende del origen: las cachés no deben servir la de uno a otro.
    res.vary('Origin');

    const isPreflight = req.method === 'OPTIONS' && req.headers['access-control-request-method'];
    if (!isPreflight) return next();

    res.setHeader('Access-Control-Allow-Methods', METHODS);
    res.setHeader(
      'Access-Control-Allow-Headers',
      req.headers['access-control-request-headers'] ?? 'content-type, accept',
    );
    res.setHeader('Access-Control-Max-Age', String(MAX_AGE_S));
    res.vary('Access-Control-Request-Headers');
    res.status(204).end();
  };
}

/** Orígenes de confianza como `origin` normalizados (sin ruta ni barra final). */
export function trustedOrigins(origins: readonly string[]): ReadonlySet<string> {
  return new Set(origins.map((o) => new URL(o).origin));
}
