import { BadRequestException, ForbiddenException, HttpException, HttpStatus } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { toProblem } from './problem.js';

describe('toProblem', () => {
  it('respeta el código y el texto que puso Tempora', () => {
    const e = new HttpException(
      { statusCode: 422, code: 'TEMPORA_RANGE_INVALID', message: 'El rango está al revés' },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
    expect(toProblem(e, 'req-12345678')).toEqual({
      type: 'about:blank',
      title: 'Unprocessable Entity',
      status: 422,
      detail: 'El rango está al revés',
      message: 'El rango está al revés',
      code: 'TEMPORA_RANGE_INVALID',
      requestId: 'req-12345678',
    });
  });

  it('un error genérico de Nest recibe código y texto en español, no el "Forbidden" en inglés', () => {
    const p = toProblem(new ForbiddenException());
    expect(p).toMatchObject({
      status: 403,
      code: 'TEMPORA_FORBIDDEN',
      message: 'No tienes permiso para hacer esto.',
    });
    expect(p.requestId).toBeUndefined();
  });

  it('la validación conserva la lista de errores por campo', () => {
    const e = new BadRequestException({
      statusCode: 400,
      message: 'Validation failed',
      errors: [{ path: ['latitude'], message: 'Too big' }],
    });
    expect(toProblem(e)).toMatchObject({
      status: 400,
      code: 'TEMPORA_VALIDATION',
      errors: [{ path: ['latitude'], message: 'Too big' }],
    });
  });

  it('conserva los datos extra del error, sin dejar que pisen los miembros del problema', () => {
    const e = new HttpException(
      {
        statusCode: 403,
        code: 'TEMPORA_PRIVACY_NOT_ACCEPTED',
        message: 'Lee el aviso',
        version: '2026-11',
        status: 'hack',
      },
      HttpStatus.FORBIDDEN,
    );
    expect(toProblem(e)).toMatchObject({
      version: '2026-11',
      status: 403,
      code: 'TEMPORA_PRIVACY_NOT_ACCEPTED',
    });
  });

  it('lo inesperado es un 500 sin detalles internos', () => {
    const p = toProblem(new Error('connection to db at 10.0.0.5 refused'));
    expect(p).toMatchObject({ status: 500, code: 'TEMPORA_INTERNAL' });
    expect(JSON.stringify(p)).not.toMatch(/10\.0\.0\.5|refused/);
  });

  it('un 5xx dicho por HttpException tampoco muestra su texto', () => {
    const p = toProblem(new HttpException('boom: secreto', 503));
    expect(p).toMatchObject({ status: 503, code: 'TEMPORA_INTERNAL' });
    expect(p.detail).not.toMatch(/secreto/);
  });

  it('errores de body-parser (JSON roto o cuerpo grande) salen como 400 y 413', () => {
    expect(toProblem({ status: 400, expose: true, type: 'entity.parse.failed' })).toMatchObject({
      status: 400,
      message: 'El cuerpo de la petición no es un JSON válido.',
    });
    expect(toProblem({ status: 413, expose: true })).toMatchObject({
      status: 413,
      code: 'TEMPORA_BODY_TOO_LARGE',
    });
  });

  it('un objeto cualquiera con status que no se puede exponer no manda: 500', () => {
    expect(toProblem({ status: 418 }).status).toBe(500);
  });
});
