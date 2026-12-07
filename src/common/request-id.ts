import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

export const REQUEST_ID_HEADER = 'x-request-id';
const VALID = /^[\w.-]{8,64}$/;

/** Identificador de la petición, para cruzar un error que ve la persona con lo que quedó en los registros. */
export const requestIdOf = (res: Response): string | undefined => {
  const id: unknown = res.locals['requestId'];
  return typeof id === 'string' ? id : undefined;
};

/**
 * Cada petición lleva un identificador: el que mande un proxy de confianza en `X-Request-Id` (si tiene
 * una forma segura) o uno nuevo. Se devuelve en la respuesta. Va antes de todo para cubrir también
 * /api/auth; nunca se confía en su contenido más que como texto de correlación.
 */
export function requestIdMiddleware(req: Request, res: Response, next: NextFunction) {
  const incoming = req.headers[REQUEST_ID_HEADER];
  const id = typeof incoming === 'string' && VALID.test(incoming) ? incoming : randomUUID();
  res.locals['requestId'] = id;
  res.setHeader('X-Request-Id', id);
  next();
}
