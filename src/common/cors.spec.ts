import type { NextFunction, Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { corsMiddleware, trustedOrigins } from './cors.js';

const trusted = trustedOrigins(['https://app.tempora.mx/', 'http://localhost:5173']);

function run(method: string, headers: Record<string, string>) {
  const out = new Map<string, string>();
  const res = {
    setHeader: (k: string, v: string) => void out.set(k.toLowerCase(), v),
    vary: (v: string) => void out.set('vary', [out.get('vary'), v].filter(Boolean).join(', ')),
    status: vi.fn<(code: number) => unknown>(() => res),
    end: vi.fn<() => void>(),
  } as unknown as Response & {
    status: ReturnType<typeof vi.fn<(code: number) => unknown>>;
    end: ReturnType<typeof vi.fn<() => void>>;
  };
  const next = vi.fn<() => void>() as unknown as NextFunction & ReturnType<typeof vi.fn<() => void>>;
  corsMiddleware(trusted)({ method, headers } as Request, res, next);
  return { out, res, next };
}

describe('corsMiddleware', () => {
  it('normaliza los orígenes (quita la barra final)', () => {
    expect(trusted.has('https://app.tempora.mx')).toBe(true);
  });

  it('un origen de confianza recibe credenciales y las cabeceras que el frontend lee', () => {
    const { out, next } = run('GET', { origin: 'https://app.tempora.mx' });
    expect(out.get('access-control-allow-origin')).toBe('https://app.tempora.mx');
    expect(out.get('access-control-allow-credentials')).toBe('true');
    expect(out.get('access-control-expose-headers')).toContain('x-retry-after');
    expect(out.get('vary')).toContain('Origin');
    expect(next).toHaveBeenCalledOnce();
  });

  it('un origen ajeno no recibe ninguna cabecera', () => {
    const { out, next } = run('POST', { origin: 'https://malo.example' });
    expect(out.size).toBe(0);
    expect(next).toHaveBeenCalledOnce();
  });

  it('sin Origin (misma procedencia, curl, otro servidor) no hace nada', () => {
    const { out, next } = run('GET', {});
    expect(out.size).toBe(0);
    expect(next).toHaveBeenCalledOnce();
  });

  it('nunca usa comodín ni "null"', () => {
    for (const origin of ['*', 'null', 'https://app.tempora.mx.malo.example']) {
      expect(run('GET', { origin }).out.has('access-control-allow-origin')).toBe(false);
    }
  });

  it('contesta el preflight de un origen de confianza con 204 y no sigue al guard', () => {
    const { out, res, next } = run('OPTIONS', {
      origin: 'http://localhost:5173',
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'content-type',
    });
    expect(res.status).toHaveBeenCalledWith(204);
    expect(res.end).toHaveBeenCalledOnce();
    expect(next).not.toHaveBeenCalled();
    expect(out.get('access-control-allow-methods')).toContain('PUT');
    expect(out.get('access-control-allow-headers')).toBe('content-type');
    expect(out.get('access-control-max-age')).toBe('600');
  });

  it('el preflight de un origen ajeno no se contesta con permisos', () => {
    const { out, res, next } = run('OPTIONS', {
      origin: 'https://malo.example',
      'access-control-request-method': 'POST',
    });
    expect(out.size).toBe(0);
    expect(res.status).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledOnce();
  });

  it('un OPTIONS sin Access-Control-Request-Method no es preflight y sigue su camino', () => {
    const { res, next } = run('OPTIONS', { origin: 'https://app.tempora.mx' });
    expect(res.status).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledOnce();
  });
});
