import type { NextFunction, Request, Response } from 'express';

/**
 * La API nunca responde 502 ni 504: pasan a 503 con el mismo cuerpo.
 *
 * Detrás de Cloudflare, el proxy cambia un 502 o 504 del origen por su propia página de error, sin las
 * cabeceras CORS ni el `code`. El navegador lo reporta como error de CORS y el frontend dice "sin
 * conexión" aunque la API sí contestó. Pasó al invitar sin WhatsApp ni SMS configurados: Axeda responde
 * 502 `AXEDA_DELIVERY_FAILED` (la invitación se crea, pero no sale). Con 503 llega la respuesta de la API
 * y el frontend muestra el mensaje de ese código.
 *
 * Va en Express y no en un gancho de Better Auth porque un gancho `after` cambia el cuerpo pero no el
 * estado, y así cubre también las rutas de Nest (p. ej. la plataforma caída en Mi suscripción).
 */
const visible = (status: number) => (status === 502 || status === 504 ? 503 : status);

export function noGatewayStatus(_req: Request, res: Response, next: NextFunction) {
  const original = res.writeHead.bind(res);
  function writeHead(statusCode: number, ...rest: unknown[]): Response {
    // oxlint-disable-next-line typescript/no-unsafe-return -- writeHead devuelve la misma respuesta
    return Reflect.apply(original, res, [visible(statusCode), ...rest]);
  }
  res.writeHead = writeHead;
  next();
}
