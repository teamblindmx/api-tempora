import type { NextFunction, Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { bodyLimit } from './body-limit.js';

function run(headers: Record<string, string>, max = 100) {
  const json = vi.fn<(body: unknown) => void>();
  const res = {
    setHeader: vi.fn<(k: string, v: string) => void>(),
    status: vi.fn<(code: number) => unknown>(() => res),
    json,
  } as unknown as Response & { status: ReturnType<typeof vi.fn<(code: number) => unknown>> };
  const next = vi.fn<() => void>() as unknown as NextFunction & ReturnType<typeof vi.fn<() => void>>;
  bodyLimit(max)({ headers } as Request, res, next);
  return { res, next, json };
}

describe('bodyLimit', () => {
  it('deja pasar un cuerpo dentro del tope y una petición sin cuerpo', () => {
    expect(run({ 'content-length': '100' }).next).toHaveBeenCalled();
    expect(run({}).next).toHaveBeenCalled();
  });

  it('rechaza con 413 un cuerpo declarado más grande, sin leerlo', () => {
    const { res, next, json } = run({ 'content-length': '101' });
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(413);
    expect(json).toHaveBeenCalledWith(expect.objectContaining({ code: 'TEMPORA_BODY_TOO_LARGE' }));
  });

  it('rechaza una longitud que no es un número', () => {
    expect(run({ 'content-length': '-1' }).res.status).toHaveBeenCalledWith(413);
    expect(run({ 'content-length': '1e9' }).res.status).toHaveBeenCalledWith(413);
  });

  it('rechaza con 411 un cuerpo por trozos, que no se puede acotar sin consumirlo', () => {
    const { res, next } = run({ 'transfer-encoding': 'chunked' });
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(411);
  });
});
