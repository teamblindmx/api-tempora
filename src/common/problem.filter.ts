import { type ArgumentsHost, Catch, type ExceptionFilter, Logger, NotFoundException } from '@nestjs/common';
import type { Request, Response } from 'express';
import { toProblem } from './problem.js';
import { requestIdOf } from './request-id.js';

/**
 * Filtro global: toda respuesta de error de la API sale como `application/problem+json` con el mismo
 * formato y el `requestId`. Un 5xx se registra con ese id y nunca muestra el detalle a quien llama.
 * (El controlador de GestorGlobal tiene su propio filtro, con el formato de su contrato.)
 */
@Catch()
export class ProblemFilter implements ExceptionFilter {
  private readonly logger = new Logger('Http');

  catch(exception: unknown, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse<Response>();
    const requestId = requestIdOf(res);
    const problem = toProblem(exception, requestId);
    if (problem.status >= 500) {
      const err = exception instanceof Error ? exception : new Error(String(exception));
      this.logger.error(`[${requestId ?? '-'}] ${err.message}`, err.stack);
    }
    if (res.headersSent) return;
    // Las cabeceras que puso el limitador (Retry-After) ya están en `res` y se conservan.
    res.status(problem.status).type('application/problem+json').send(JSON.stringify(problem));
  }
}

/**
 * Último manejador de Express: una ruta que ningún controlador conoce (fuera del prefijo de la API Nest
 * ya no la ve) responde el mismo 404 en problem+json, no la página HTML por defecto.
 */
export function notFoundHandler(_req: Request, res: Response) {
  res
    .status(404)
    .type('application/problem+json')
    .send(JSON.stringify(toProblem(new NotFoundException(), requestIdOf(res))));
}
