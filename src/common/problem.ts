import { STATUS_CODES } from 'node:http';
import { HttpException, HttpStatus } from '@nestjs/common';

/** Cuerpo de un error de la API: Problem Details (RFC 9457) más `code` y `message`, que el frontend ya lee. */
export interface Problem {
  type: 'about:blank';
  title: string;
  status: number;
  detail: string;
  /** Igual que `detail`: el nombre que usan Better Auth y las rutas de Tempora desde el principio. */
  message: string;
  /** Código estable para programas (`TEMPORA_*`); el texto es para personas. */
  code: string;
  requestId?: string;
  /** Errores por campo cuando falla la validación del cuerpo o de los parámetros. */
  errors?: unknown[];
  /** Datos extra que el error lleva a propósito (por ejemplo `version` del aviso de privacidad). */
  [extension: string]: unknown;
}

/** Miembros que arma `toProblem`; un error no puede pisarlos con sus datos extra. */
const RESERVED = new Set([
  'type',
  'title',
  'status',
  'statusCode',
  'detail',
  'message',
  'code',
  'requestId',
  'errors',
  'error',
]);

/** Texto y código cuando quien lanzó el error no puso los suyos (un `ForbiddenException()` a secas). */
const DEFAULTS: Partial<Record<number, { code: string; detail: string }>> = {
  400: { code: 'TEMPORA_BAD_REQUEST', detail: 'La petición no es válida.' },
  401: { code: 'TEMPORA_UNAUTHENTICATED', detail: 'Inicia sesión para continuar.' },
  403: { code: 'TEMPORA_FORBIDDEN', detail: 'No tienes permiso para hacer esto.' },
  404: { code: 'TEMPORA_NOT_FOUND', detail: 'No se encontró lo que buscas.' },
  405: { code: 'TEMPORA_METHOD_NOT_ALLOWED', detail: 'Ese método no está permitido aquí.' },
  409: { code: 'TEMPORA_CONFLICT', detail: 'La operación choca con el estado actual.' },
  413: { code: 'TEMPORA_BODY_TOO_LARGE', detail: 'La petición es demasiado grande.' },
  415: { code: 'TEMPORA_UNSUPPORTED_MEDIA_TYPE', detail: 'El formato de la petición no es compatible.' },
  422: { code: 'TEMPORA_UNPROCESSABLE', detail: 'No se pudo procesar la petición.' },
  429: { code: 'TEMPORA_RATE_LIMITED', detail: 'Demasiados intentos. Espera un momento.' },
};
const INTERNAL = { code: 'TEMPORA_INTERNAL', detail: 'Ocurrió un error inesperado. Intenta de nuevo.' };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

/** Errores de librerías de Express (body-parser: cuerpo muy grande o JSON roto) traen `status` y `expose`. */
function statusOfForeign(e: unknown): number | null {
  if (!isRecord(e)) return null;
  const s = e['status'] ?? e['statusCode'];
  return typeof s === 'number' && s >= 400 && s < 500 && e['expose'] === true ? s : null;
}

/**
 * Traduce cualquier excepción al problema que se responde. Lo que lanza Tempora con `code` y `message`
 * se respeta; lo genérico recibe un texto en español; lo inesperado nunca filtra detalles (500).
 */
export function toProblem(exception: unknown, requestId?: string): Problem {
  let status: number = HttpStatus.INTERNAL_SERVER_ERROR;
  let code: string | undefined;
  let detail: string | undefined;
  let errors: unknown[] | undefined;
  let extra: Record<string, unknown> = {};

  if (exception instanceof HttpException) {
    status = exception.getStatus();
    const body = exception.getResponse();
    if (isRecord(body)) {
      if (typeof body['code'] === 'string') code = body['code'];
      // Solo el texto que Tempora puso a propósito (con `code`); el de Nest ("Forbidden") es en inglés.
      if (code && typeof body['message'] === 'string') detail = body['message'];
      if (status < 500) {
        extra = Object.fromEntries(Object.entries(body).filter(([k]) => !RESERVED.has(k)));
      }
      if (Array.isArray(body['errors'])) {
        errors = body['errors'];
        code ??= 'TEMPORA_VALIDATION';
        detail ??= 'Hay datos que no son válidos.';
      }
    }
  } else {
    const foreign = statusOfForeign(exception);
    if (foreign) {
      status = foreign;
      if (foreign === 400) detail = 'El cuerpo de la petición no es un JSON válido.';
    }
  }

  const fallback =
    status >= 500
      ? INTERNAL
      : (DEFAULTS[status] ?? { code: 'TEMPORA_ERROR', detail: 'La petición no se pudo completar.' });
  const text = status >= 500 ? fallback.detail : (detail ?? fallback.detail);
  return {
    ...extra,
    type: 'about:blank',
    title: STATUS_CODES[status] ?? 'Error',
    status,
    detail: text,
    message: text,
    code: status >= 500 ? fallback.code : (code ?? fallback.code),
    ...(requestId ? { requestId } : {}),
    ...(errors ? { errors } : {}),
  };
}
