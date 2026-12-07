import type { NextFunction, Request, Response } from 'express';

/** Tope del cuerpo de una petición: lo que el servidor acepta antes de leerlo. */
export const BODY_LIMIT_BYTES = 100 * 1024;

/**
 * Better Auth lee el cuerpo crudo, antes de cualquier parser, así que no tiene el tope de 100 kB del JSON
 * del resto de la API. Esto lo pone en `/api/auth/*`: un cuerpo declarado más grande se rechaza con 413
 * sin leerlo, y uno sin longitud declarada (chunked) con 411, porque no se puede acotar sin consumirlo.
 * Los clientes y los proxies normales mandan `Content-Length` en cada JSON.
 */
export function bodyLimit(maxBytes: number = BODY_LIMIT_BYTES) {
  return (req: Request, res: Response, next: NextFunction) => {
    const declared = req.headers['content-length'];
    if (declared !== undefined) {
      if (!/^\d+$/.test(declared) || Number(declared) > maxBytes) return reject(res, 413);
    } else if (req.headers['transfer-encoding'] !== undefined) {
      return reject(res, 411);
    }
    next();
  };
}

const MESSAGES = {
  411: 'La petición debe indicar el tamaño de su cuerpo.',
  413: 'La petición es demasiado grande.',
} as const;

function reject(res: Response, status: keyof typeof MESSAGES) {
  res.setHeader('Connection', 'close');
  res.status(status).json({
    statusCode: status,
    code: status === 413 ? 'TEMPORA_BODY_TOO_LARGE' : 'TEMPORA_LENGTH_REQUIRED',
    message: MESSAGES[status],
  });
}
