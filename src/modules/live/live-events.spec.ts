import type { MessageEvent } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TenantDb } from '../../database/tenant-db.service.js';
import { HEARTBEAT_MS, LIFETIME_MS, LiveEvents, MAX_STREAMS_PER_USER } from './live-events.service.js';

/** Un TenantDb falso: `afterCommit` guarda lo pendiente y `commit()` lo corre, como la transacción real. */
function fakeDb() {
  let pending: (() => void)[] = [];
  const db = { afterCommit: (f: () => void) => pending.push(f) } as unknown as TenantDb;
  return {
    db,
    commit: () => {
      for (const f of pending) f();
      pending = [];
    },
    rollback: () => {
      pending = [];
    },
  };
}

function listen(live: LiveEvents, userId: string, match: (c: string, s: string) => boolean) {
  const events: MessageEvent[] = [];
  let done = false;
  const sub = live.stream(userId, match).subscribe({
    next: (e) => events.push(e),
    complete: () => {
      done = true;
    },
  });
  return { events, sub, closed: () => done };
}

const changes = (events: MessageEvent[]) => events.filter((e) => e.type === 'change').map((e) => e.data);

describe('LiveEvents', () => {
  let tx: ReturnType<typeof fakeDb>;
  let live: LiveEvents;

  beforeEach(() => {
    vi.useFakeTimers();
    tx = fakeDb();
    live = new LiveEvents(tx.db);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('al conectarse manda hello con el epoch y las versiones de lo que ve', () => {
    live.publish('c1', 's1', ['notices', 'notices']);
    live.publish('c1', 's2', ['attendance']);
    live.publish('c2', 's9', ['notices']);
    const { events } = listen(live, 'u1', (c) => c === 'c1');
    expect(events[0]).toEqual({
      type: 'hello',
      retry: expect.any(Number),
      // Un tema repetido en la misma publicación cuenta una vez.
      data: { epoch: live.epoch, versions: { s1: { notices: 1 }, s2: { attendance: 1 } } },
    });
  });

  it('la señal sale solo después del commit y nunca si se revierte', () => {
    const { events } = listen(live, 'u1', (_c, s) => s === 's1');
    live.changed('c1', 's1', 'attendance');
    expect(changes(events)).toEqual([]);
    tx.commit();
    expect(changes(events)).toEqual([{ siteId: 's1', topic: 'attendance', version: 1 }]);

    live.changed('c1', 's1', 'attendance');
    tx.rollback();
    tx.commit();
    expect(changes(events)).toHaveLength(1);
  });

  it('cada conexión recibe solo las sedes que ve (otra sede, otra compañía: nada)', () => {
    const leader = listen(live, 'u1', (c, s) => c === 'c1' && s === 's1');
    const admin = listen(live, 'u2', (c) => c === 'c1');
    const other = listen(live, 'u3', (c) => c === 'c2');
    live.publish('c1', 's2', ['dailyCode']);
    expect(changes(leader.events)).toEqual([]);
    expect(changes(admin.events)).toEqual([{ siteId: 's2', topic: 'dailyCode', version: 1 }]);
    expect(changes(other.events)).toEqual([]);
  });

  it('manda un latido y se cierra sola al cumplir su tiempo', () => {
    const s = listen(live, 'u1', () => true);
    vi.advanceTimersByTime(HEARTBEAT_MS);
    expect(s.events.at(-1)).toEqual({ comment: 'ping' });
    expect(live.open).toBe(1);
    vi.advanceTimersByTime(LIFETIME_MS);
    expect(s.closed()).toBe(true);
    expect(live.open).toBe(0);
  });

  it('al pasarse del tope de conexiones por persona se cierra la más vieja', () => {
    const all = Array.from({ length: MAX_STREAMS_PER_USER + 1 }, () => listen(live, 'u1', () => true));
    expect(all[0]!.closed()).toBe(true);
    expect(all.slice(1).every((s) => !s.closed())).toBe(true);
    expect(live.open).toBe(MAX_STREAMS_PER_USER);
  });

  it('al apagar cierra todas las conexiones', () => {
    const a = listen(live, 'u1', () => true);
    const b = listen(live, 'u2', () => true);
    live.beforeApplicationShutdown();
    expect(a.closed() && b.closed()).toBe(true);
    expect(live.open).toBe(0);
  });

  it('si el navegador se va, deja de contar su conexión', () => {
    const s = listen(live, 'u1', () => true);
    s.sub.unsubscribe();
    expect(live.open).toBe(0);
    live.publish('c1', 's1', ['notices']);
    expect(changes(s.events)).toEqual([]);
  });
});
