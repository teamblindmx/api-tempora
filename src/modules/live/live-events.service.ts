import { randomUUID } from 'node:crypto';
import { Injectable, Logger, type BeforeApplicationShutdown, type MessageEvent } from '@nestjs/common';
import { Observable } from 'rxjs';
import { TenantDb } from '../../database/tenant-db.service.js';

/**
 * Qué cambió en una sede (ADR 0033). Cada tema es un grupo de pantallas del frontend que se vuelve a pedir:
 * - `notices`: la lista de avisos y su número.
 * - `attendance`: las jornadas del día (Mi equipo, actividad del día, resumen, por revisar).
 * - `dailyCode`: el código del día.
 * - `justifications`: las justificaciones y disputas.
 */
export const LIVE_TOPICS = ['notices', 'attendance', 'dailyCode', 'justifications'] as const;
export type LiveTopic = (typeof LIVE_TOPICS)[number];

export type SiteVersions = Partial<Record<LiveTopic, number>>;

/** Señal de cambio: sin datos, solo qué volver a pedir. */
export interface LiveChange {
  siteId: string;
  topic: LiveTopic;
  version: number;
}

/** Qué sedes ve una conexión. */
export type LiveMatch = (companyId: string, siteId: string) => boolean;

/** Latido: una línea de comentario para que el proxy no cierre la conexión por inactiva (Railway, ~60 s). */
export const HEARTBEAT_MS = 25_000;
/** La conexión se cierra a propósito antes que el proxy (Railway: 5 a 15 min); al reconectar se revalida la sesión. */
export const LIFETIME_MS = 10 * 60_000;
/** Cuánto espera el navegador para reconectar. */
export const RETRY_MS = 5_000;
/** Conexiones abiertas por persona; al pasarse se cierra la más vieja. */
export const MAX_STREAMS_PER_USER = 5;

interface Stream {
  userId: string;
  match: LiveMatch;
  send: (change: LiveChange) => void;
  close: () => void;
}

/**
 * Señales en vivo para las pantallas abiertas (ADR 0033). Se publican después del commit de la transacción
 * que hizo el cambio y van a las conexiones que ven esa sede. Lleva una versión por sede y tema: al
 * reconectar, el frontend compara y solo vuelve a pedir lo que cambió. Todo vive en memoria de esta
 * instancia (una sola réplica, ADR 0016); `epoch` cambia en cada arranque para que el frontend sepa que
 * las versiones empezaron de nuevo.
 */
@Injectable()
export class LiveEvents implements BeforeApplicationShutdown {
  private readonly log = new Logger('live');
  readonly epoch = randomUUID().slice(0, 8);
  private readonly versions = new Map<string, { companyId: string; v: SiteVersions }>();
  private readonly streams = new Set<Stream>();

  constructor(private readonly db: TenantDb) {}

  /**
   * Avisa que cambiaron estos temas de la sede cuando la transacción en curso haga commit (si se revierte,
   * nada sale). Se llama dentro de `TenantDb.run`.
   */
  changed(companyId: string, siteId: string, ...topics: LiveTopic[]) {
    this.db.afterCommit(() => this.publish(companyId, siteId, topics));
  }

  /** Publica ya (para lo que no corre en `TenantDb.run`, como la revisión periódica). Nunca lanza. */
  publish(companyId: string, siteId: string, topics: readonly LiveTopic[]) {
    const entry = this.versions.get(siteId) ?? { companyId, v: {} };
    this.versions.set(siteId, entry);
    for (const topic of new Set(topics)) {
      const version = (entry.v[topic] ?? 0) + 1;
      entry.v[topic] = version;
      for (const s of this.streams) {
        if (!s.match(companyId, siteId)) continue;
        try {
          s.send({ siteId, topic, version });
        } catch (err) {
          this.log.warn(`No se pudo mandar una señal: ${String(err)}`);
        }
      }
    }
  }

  /** Versiones de las sedes que ve una conexión (solo las que cambiaron desde que arrancó la API). */
  versionsFor(match: LiveMatch): Record<string, SiteVersions> {
    const out: Record<string, SiteVersions> = {};
    for (const [siteId, { companyId, v }] of this.versions) {
      if (match(companyId, siteId)) out[siteId] = { ...v };
    }
    return out;
  }

  /** Conexiones abiertas (pruebas y diagnóstico). */
  get open(): number {
    return this.streams.size;
  }

  /**
   * La conexión de una persona: primero `hello` con las versiones, luego un `change` por cada cambio y un
   * latido cada `HEARTBEAT_MS`. Se cierra sola a los `LIFETIME_MS`.
   */
  stream(userId: string, match: LiveMatch): Observable<MessageEvent> {
    return new Observable<MessageEvent>((sub) => {
      const stream: Stream = {
        userId,
        match,
        send: (change) => sub.next({ type: 'change', data: change }),
        close: () => sub.complete(),
      };
      sub.next({
        type: 'hello',
        retry: RETRY_MS,
        data: { epoch: this.epoch, versions: this.versionsFor(match) },
      });
      this.streams.add(stream);
      this.trim(userId);
      const heartbeat = setInterval(() => sub.next({ comment: 'ping' }), HEARTBEAT_MS);
      const lifetime = setTimeout(() => sub.complete(), LIFETIME_MS);
      return () => {
        clearInterval(heartbeat);
        clearTimeout(lifetime);
        this.streams.delete(stream);
      };
    });
  }

  /** Cierra las conexiones más viejas de la persona si tiene más de `MAX_STREAMS_PER_USER`. */
  private trim(userId: string) {
    const mine = [...this.streams].filter((s) => s.userId === userId);
    for (const s of mine.slice(0, Math.max(0, mine.length - MAX_STREAMS_PER_USER))) s.close();
  }

  /** Al apagar, se cierran las conexiones para que el servidor HTTP pueda cerrar y los navegadores reconecten. */
  beforeApplicationShutdown() {
    // Cerrar una conexión la quita del Set; borrar durante for…of es seguro.
    for (const s of this.streams) s.close();
  }
}
