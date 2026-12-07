import { Injectable, Module } from '@nestjs/common';
import type { ThrottlerStorage } from '@nestjs/throttler';
import { Clock } from '../../common/clock.js';
import { TenantDb } from '../../database/tenant-db.service.js';

type ThrottlerStorageRecord = Awaited<ReturnType<ThrottlerStorage['increment']>>;

/**
 * Tope de intentos guardado en la base (ADR 0020), en lugar de la memoria del proceso: con varias
 * instancias de la API, el tope sigue siendo uno por persona. Ventana fija de `ttl`: el primer intento
 * la abre, y al pasar el tope se bloquea hasta que termina. Un solo `INSERT ... ON CONFLICT` por
 * intento: es atómico aunque lleguen dos a la vez. Es por compañía (RLS), como todo lo demás.
 */
@Injectable()
export class DbThrottlerStorage implements ThrottlerStorage {
  constructor(
    private readonly db: TenantDb,
    private readonly clock: Clock,
  ) {}

  async increment(
    key: string,
    ttl: number,
    limit: number,
    _blockDuration: number,
    throttlerName: string,
  ): Promise<ThrottlerStorageRecord> {
    const now = this.clock.now();
    const opened = new Date(now.getTime() - ttl);
    const id = `${throttlerName}:${key}`;
    const [row] = await this.db.run(
      (tx, companyId) => tx.$queryRaw<{ count: number; window_starts_at: Date }[]>`
        INSERT INTO app.attempt_counter AS c (company_id, key, count, window_starts_at)
        VALUES (${companyId}, ${id}, 1, ${now})
        ON CONFLICT (company_id, key) DO UPDATE SET
          count = CASE WHEN c.window_starts_at > ${opened} THEN c.count + 1 ELSE 1 END,
          window_starts_at = CASE WHEN c.window_starts_at > ${opened} THEN c.window_starts_at ELSE ${now} END
        RETURNING count, window_starts_at`,
    );
    const count = row!.count;
    const left = Math.max(0, Math.ceil((row!.window_starts_at.getTime() + ttl - now.getTime()) / 1000));
    const isBlocked = count > limit;
    return { totalHits: count, timeToExpire: left, isBlocked, timeToBlockExpire: isBlocked ? left : 0 };
  }
}

@Module({ providers: [DbThrottlerStorage], exports: [DbThrottlerStorage] })
export class AttemptCounterModule {}
