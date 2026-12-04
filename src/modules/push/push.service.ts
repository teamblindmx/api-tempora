import { Inject, Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { HttpStatus } from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import { AUTH, type AuthService } from '../../auth/auth.js';
import { PERMISSIONS } from '../../auth/permissions.js';
import { Clock } from '../../common/clock.js';
import { type BasePrisma, withCompany } from '../../database/prisma-client.js';
import { PRISMA_BASE, TenantDb } from '../../database/tenant-db.service.js';
import type { RequestContext } from '../../tenancy/request-context.js';
import { fail } from '../attendance/attendance.records.js';
import { PUSH_SENDER, type PushSender, type PushTarget } from './push.sender.js';
import { isPushEndpoint, noticePayload, type PushPayload, topicOf } from './push.rules.js';

export const PUSH_ERRORS = {
  /** La URL de la suscripción no es de un servicio de push conocido. */
  endpointNotAllowed: 'TEMPORA_PUSH_ENDPOINT_NOT_ALLOWED',
} as const;

/** Suscripciones por persona y compañía; al pasarse, se borra la que lleva más tiempo sin usarse. */
export const MAX_SUBSCRIPTIONS = 10;
/** Un aviso que lleva más de esto esperando ya no se notifica (p. ej. si la API se cayó). */
const FRESH_MS = 60 * 60_000;
/** El servicio de push guarda el mensaje un día si el teléfono está apagado. */
const TTL_SECONDS = 24 * 3600;

interface ClaimedNotice {
  id: string;
  siteId: string;
  kind: string;
  userId: string;
  workDate: Date;
  detail: string[];
  readAt: Date | null;
  pendingSince: Date;
}

interface SendStats {
  sent: number;
  removed: number;
  failed: number;
}

/**
 * Las suscripciones de cada persona: el frontend registra la del navegador (con la llave pública
 * VAPID) y la quita al cerrar sesión. Son por compañía, porque los avisos y RLS son por compañía.
 */
@Injectable()
export class PushSubscriptions {
  constructor(
    private readonly db: TenantDb,
    private readonly cls: ClsService<RequestContext>,
    private readonly clock: Clock,
    @Inject(PUSH_SENDER) private readonly sender: PushSender,
  ) {}

  private actor() {
    const actor = this.cls.get('actor');
    if (!actor) throw new Error('Esta operación necesita una sesión');
    return actor;
  }

  /** Registra (o renueva) la suscripción de este navegador. Idempotente por endpoint. */
  async save(input: { endpoint: string; keys: { p256dh: string; auth: string } }) {
    if (!isPushEndpoint(input.endpoint)) {
      fail(
        HttpStatus.UNPROCESSABLE_ENTITY,
        PUSH_ERRORS.endpointNotAllowed,
        'Esa suscripción no es de un servicio de push conocido',
      );
    }
    const actor = this.actor();
    const now = this.clock.now();
    return this.db.run(async (tx, companyId) => {
      const data = {
        userId: actor.userId,
        p256dh: input.keys.p256dh,
        auth: input.keys.auth,
        userAgent: actor.userAgent?.slice(0, 300) ?? null,
      };
      // Si el navegador pasó a otra persona (otra sesión en el mismo teléfono), la suscripción es de
      // la nueva: un endpoint es de un solo navegador.
      const s = await tx.pushSubscription.upsert({
        where: { companyId_endpoint: { companyId, endpoint: input.endpoint } },
        create: { companyId, endpoint: input.endpoint, createdAt: now, ...data },
        update: data,
      });
      const mine = await tx.pushSubscription.findMany({
        where: { companyId, userId: actor.userId },
        orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
        select: { id: true },
      });
      const extra = mine.slice(MAX_SUBSCRIPTIONS).map((x) => x.id);
      if (extra.length > 0) await tx.pushSubscription.deleteMany({ where: { companyId, id: { in: extra } } });
      return { id: s.id, createdAt: s.createdAt.toISOString(), updatedAt: s.updatedAt.toISOString() };
    });
  }

  /** Quita la suscripción de este navegador (al cerrar sesión o al apagar las notificaciones). */
  async remove(endpoint: string) {
    const actor = this.actor();
    await this.db.run((tx, companyId) =>
      tx.pushSubscription.deleteMany({ where: { companyId, userId: actor.userId, endpoint } }),
    );
  }

  /** Manda una notificación de prueba a los navegadores de quien la pide. */
  async test(): Promise<SendStats> {
    const actor = this.actor();
    const subs = await this.db.run((tx, companyId) =>
      tx.pushSubscription.findMany({ where: { companyId, userId: actor.userId } }),
    );
    const payload: PushPayload = {
      title: 'Tempora',
      body: 'Las notificaciones de avisos están activas en este teléfono.',
      tag: 'tempora-test',
      data: { type: 'test' },
    };
    const results = await sendAll(this.sender, subs, JSON.stringify(payload), { ttl: 60 });
    await this.db.run(async (tx, companyId) => {
      if (results.gone.length > 0) {
        await tx.pushSubscription.deleteMany({ where: { companyId, id: { in: results.gone } } });
      }
      if (results.sent.length > 0) {
        await tx.pushSubscription.updateMany({
          where: { companyId, id: { in: results.sent } },
          data: { lastSentAt: this.clock.now() },
        });
      }
    });
    return { sent: results.sent.length, removed: results.gone.length, failed: results.failed };
  }
}

/** Manda un mensaje a varias suscripciones a la vez; nunca lanza. */
async function sendAll(
  sender: PushSender,
  subs: readonly (PushTarget & { id: string })[],
  payload: string,
  options: Parameters<PushSender['send']>[2],
  log?: Logger,
) {
  const sent: string[] = [];
  const gone: string[] = [];
  let failed = 0;
  await Promise.all(
    subs.map(async (s) => {
      try {
        if ((await sender.send(s, payload, options)) === 'gone') gone.push(s.id);
        else sent.push(s.id);
      } catch (err) {
        failed++;
        log?.warn(err instanceof Error ? err.message : String(err));
      }
    }),
  );
  return { sent, gone, failed };
}

/**
 * Manda las notificaciones push de los avisos (ADR 0021). Un aviso nace con `push_pending_since`;
 * después del commit de la transacción que lo creó, este despachador lo reclama (lo pone en null en
 * un solo UPDATE, así dos instancias de la API no lo mandan dos veces) y lo manda a quien atiende los
 * avisos de esa sede. Si la API se cae entre el commit y el envío, el aviso sale con el siguiente de
 * la misma compañía, salvo que lleve más de una hora: entonces solo queda en la lista de avisos.
 */
@Injectable()
export class PushDispatcher implements OnApplicationShutdown {
  private readonly log = new Logger('push');
  private readonly running = new Map<string, Promise<void>>();
  private readonly again = new Set<string>();

  constructor(
    @Inject(PRISMA_BASE) private readonly base: BasePrisma,
    @Inject(AUTH) private readonly auth: AuthService,
    @Inject(PUSH_SENDER) private readonly sender: PushSender,
    private readonly db: TenantDb,
  ) {}

  /** Programa el envío para cuando la transacción en curso haga commit. */
  afterCommit(companyId: string) {
    this.db.afterCommit(() => this.schedule(companyId));
  }

  /** Despacha en segundo plano, uno a la vez por compañía. Nunca lanza. */
  schedule(companyId: string) {
    if (this.running.has(companyId)) {
      this.again.add(companyId);
      return;
    }
    const p = this.dispatch(companyId)
      .then(() => undefined)
      .catch((err: unknown) => this.log.error(`No se pudieron mandar los push: ${String(err)}`))
      .finally(() => {
        this.running.delete(companyId);
        if (this.again.delete(companyId)) this.schedule(companyId);
      });
    this.running.set(companyId, p);
  }

  /** Espera a que terminen los envíos en curso (pruebas y apagado). */
  async idle() {
    while (this.running.size > 0) await Promise.all(this.running.values());
  }

  async onApplicationShutdown() {
    await this.idle();
  }

  /** Reclama y manda los avisos pendientes de la compañía. Devuelve cuántos mensajes salieron. */
  async dispatch(companyId: string): Promise<SendStats> {
    const claimed = await withCompany(
      this.base,
      companyId,
      (tx) => tx.$queryRaw<ClaimedNotice[]>`
        WITH c AS (
          SELECT id, push_pending_since FROM app.notice
           WHERE company_id = ${companyId} AND push_pending_since IS NOT NULL
           FOR UPDATE SKIP LOCKED
        )
        UPDATE app.notice n SET push_pending_since = NULL
          FROM c WHERE n.id = c.id
        RETURNING n.id, n.site_id AS "siteId", n.kind, n.user_id AS "userId", n.work_date AS "workDate",
                  n.detail, n.read_at AS "readAt", c.push_pending_since AS "pendingSince"`,
    );
    const now = Date.now();
    const notices = claimed.filter((n) => !n.readAt && now - n.pendingSince.getTime() <= FRESH_MS);
    const stats: SendStats = { sent: 0, removed: 0, failed: 0 };
    if (notices.length === 0) return stats;

    const at = new Date();
    const sites = new Map<string, { name: string; recipients: Set<string>; arbiters: Set<string> }>();
    for (const siteId of new Set(notices.map((n) => n.siteId))) {
      const site = await this.siteRecipients(siteId, at);
      if (site) sites.set(siteId, site);
    }
    const everyone = [...sites.values()].flatMap((s) => [...s.recipients, ...s.arbiters]);
    if (everyone.length === 0) return stats;
    const subs = await withCompany(this.base, companyId, (tx) =>
      tx.pushSubscription.findMany({ where: { companyId, userId: { in: [...new Set(everyone)] } } }),
    );

    const sent: string[] = [];
    const gone = new Set<string>();
    for (const n of notices) {
      const site = sites.get(n.siteId);
      if (!site) continue;
      const to = new Set(site.recipients);
      if (n.kind === 'justification-dispute') for (const u of site.arbiters) to.add(u);
      // Quien es el tema del aviso no recibe su propio aviso (p. ej. un líder que cambió de sede).
      to.delete(n.userId);
      const targets = subs.filter((s) => to.has(s.userId) && !gone.has(s.id));
      if (targets.length === 0) continue;
      const payload = noticePayload({ ...n, workDate: n.workDate.toISOString().slice(0, 10) }, site.name);
      const r = await sendAll(
        this.sender,
        targets,
        JSON.stringify(payload),
        { ttl: TTL_SECONDS, topic: topicOf(n.id), urgency: 'normal' },
        this.log,
      );
      sent.push(...r.sent);
      for (const id of r.gone) gone.add(id);
      stats.sent += r.sent.length;
      stats.failed += r.failed;
    }
    stats.removed = gone.size;
    if (sent.length > 0 || gone.size > 0) {
      await withCompany(this.base, companyId, async (tx) => {
        if (gone.size > 0)
          await tx.pushSubscription.deleteMany({ where: { companyId, id: { in: [...gone] } } });
        const ok = [...new Set(sent)].filter((id) => !gone.has(id));
        if (ok.length > 0) {
          await tx.pushSubscription.updateMany({
            where: { companyId, id: { in: ok } },
            data: { lastSentAt: new Date() },
          });
        }
      });
    }
    return stats;
  }

  /**
   * Quién recibe los avisos de una sede: quien tiene una asignación vigente **en la sede** con un rol
   * que ve la asistencia (líder, encargado). Los administradores de compañía o negocio ven los avisos
   * en la app, pero no reciben push de cada sede. En una disputa, también Recursos Humanos (quien
   * puede decidirla en la sede, su negocio o su compañía).
   */
  private async siteRecipients(siteId: string, at: Date) {
    const { rows: siteRows } = await this.auth.pool.query<{
      name: string;
      companyId: string;
      businessId: string | null;
    }>(`SELECT name, "companyId", "businessId" FROM "axedaSite" WHERE id = $1 AND "deletedAt" IS NULL`, [
      siteId,
    ]);
    const site = siteRows[0];
    if (!site) return null;
    const { rows } = await this.auth.pool.query<{ userId: string; arbiter: boolean }>(
      `SELECT DISTINCT a."userId",
              NOT (a."scopeType" = 'site' AND r.permissions ? $5) AS arbiter
         FROM "axedaAssignment" a
         JOIN "axedaRole" r ON r.id = a."roleId"
         JOIN "user" u ON u.id = a."userId"
        WHERE (a."expiresAt" IS NULL OR a."expiresAt" > $4)
          AND r.status = 'active' AND u.banned IS NOT TRUE
          AND (
            (a."scopeType" = 'site' AND a."scopeId" = $1 AND r.permissions ? $5)
            OR (r.permissions ? $6 AND (
                  (a."scopeType" = 'site' AND a."scopeId" = $1)
               OR (a."scopeType" = 'business' AND a."scopeId" = $2)
               OR (a."scopeType" = 'company' AND a."scopeId" = $3)))
          )`,
      [
        siteId,
        site.businessId,
        site.companyId,
        at,
        PERMISSIONS.attendanceRead,
        PERMISSIONS.justificationArbitrate,
      ],
    );
    return {
      name: site.name,
      recipients: new Set(rows.filter((r) => !r.arbiter).map((r) => r.userId)),
      arbiters: new Set(rows.filter((r) => r.arbiter).map((r) => r.userId)),
    };
  }
}
