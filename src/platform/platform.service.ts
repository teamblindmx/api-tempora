import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import {
  type AdminsDeInstancia,
  type AltaDeInstancia,
  datosDeInstanciaSchema,
  derechosSchema,
  type Evento,
  type InstanciaDadaDeAlta,
  type MetricasDeInstancia,
  type MetricasDelDia,
  type PropiedadTransferida,
  type RecuperacionHecha,
  type recuperacionDeAccesoSchema,
  type RespuestaDeEvento,
  TIPOS_DE_EVENTO,
} from '@teamblindmx/gestor-global-contrato';
import { ErrorHttpDelContrato } from '@teamblindmx/gestor-global-contrato/nest';
import { isAxedaError } from '@teamblind/axeda-core';
import type { z } from 'zod';
import type { Prisma } from '../../generated/prisma/client.js';
import { AUTH, type AuthService } from '../auth/auth.js';
import type { RoleKey } from '../auth/permissions.js';
import { Clock } from '../common/clock.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { type BasePrisma, withCompany } from '../database/prisma-client.js';
import { PRISMA_BASE } from '../database/tenant-db.service.js';
import { fromContract, LIMITS } from './entitlements.js';
import { PlatformStore } from './platform-store.js';
import { countActiveSites, countActiveWorkers } from './usage.js';

type Recovery = z.output<typeof recuperacionDeAccesoSchema>;
type RequestedBy = { usuario: string; motivo: string };

interface AdminRow {
  id: string;
  name: string;
  email: string;
  phoneNumber: string | null;
  banned: boolean | null;
  owner: boolean;
}

const PHONE_EMAIL_DOMAIN = 'phone.invalid';
const phoneEmail = (phone: string) => `${phone.replace(/\D/g, '')}@${PHONE_EMAIL_DOMAIN}`;

const notFound = (tenantId: string) =>
  new ErrorHttpDelContrato(
    HttpStatus.NOT_FOUND,
    'InstanciaNoEncontrada',
    `No existe la instancia ${tenantId}.`,
  );
const adminNotFound = () =>
  new ErrorHttpDelContrato(
    HttpStatus.NOT_FOUND,
    'AdminNoEncontrado',
    'No es administrador de esta instancia.',
  );

/**
 * Lo que GestorGlobal le pide a Tempora (contrato v1, ADR 0022). La instancia es una compañía de
 * Axeda; su admin principal es quien tiene el rol `owner` en ella. Todo lo que cambia Axeda se hace a
 * nombre del administrador global (el dueño de la plataforma), y lo que toca a una compañía queda en
 * su auditoría con quién lo pidió en la plataforma.
 */
@Injectable()
export class PlatformService {
  private readonly logger = new Logger('GestorGlobal');

  constructor(
    @Inject(AUTH) private readonly auth: AuthService,
    @Inject(PRISMA_BASE) private readonly db: BasePrisma,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly store: PlatformStore,
    private readonly clock: Clock,
  ) {}

  // --- Eventos (§4) ---

  async receiveEvent(event: Evento): Promise<RespuestaDeEvento['resultado']> {
    if (await this.store.eventResult(event.id)) return 'repetido';
    switch (event.tipo) {
      case TIPOS_DE_EVENTO.ping:
        await this.store.recordEvent({ id: event.id, type: event.tipo, tenantId: null, result: 'aplicado' });
        return 'aplicado';
      case TIPOS_DE_EVENTO.derechosActualizados: {
        const instance = await this.instance(event.tenantId);
        const snapshot = derechosSchema.safeParse(event.datos);
        if (!snapshot.success) throw invalid(snapshot.error.message);
        const result = await this.store.apply(
          fromContract(instance.tenantId, instance.companyId, snapshot.data),
        );
        await this.store.recordEvent({ id: event.id, type: event.tipo, tenantId: instance.tenantId, result });
        this.logger.log(
          `Derechos v${snapshot.data.version} de ${instance.companyId} (${snapshot.data.estado}, ${snapshot.data.acceso}): ${result}.`,
        );
        return result;
      }
      case TIPOS_DE_EVENTO.datosActualizados: {
        const instance = await this.instance(event.tenantId);
        const data = datosDeInstanciaSchema.safeParse(event.datos);
        if (!data.success) throw invalid(data.error.message);
        const actor = await this.platformActor();
        const company = await this.auth.axeda.companies.get(actor, instance.companyId);
        if (company.name !== data.data.nombre) {
          await this.auth.axeda.companies.update(actor, company.id, company.version, {
            name: data.data.nombre,
          });
        }
        await this.store.recordEvent({
          id: event.id,
          type: event.tipo,
          tenantId: instance.tenantId,
          result: 'aplicado',
        });
        return 'aplicado';
      }
      default:
        // Dentro de v1 la plataforma puede agregar tipos: uno desconocido no es un error.
        return 'ignorado';
    }
  }

  // --- Alta (§5.1) ---

  /**
   * Crea la compañía en Axeda y le da el rol de propietario a la persona del teléfono (si no tiene
   * cuenta, se le crea una sin sesión: entra pidiendo su código por WhatsApp o SMS). Idempotente por
   * `tenantId`. Si algo falla a medias, se borra la compañía creada.
   */
  async provision(alta: AltaDeInstancia): Promise<InstanciaDadaDeAlta> {
    const existing = await this.store.byTenant(alta.tenantId);
    if (existing) {
      const owner = (await this.companyAdmins(existing.companyId)).find((a) => a.owner);
      return provisioned(existing.companyId, owner?.id ?? '');
    }
    const actor = await this.platformActor();
    const { rows: taken } = await this.auth.pool.query(
      `SELECT 1 FROM "axedaCompany" WHERE slug = $1 AND "deletedAt" IS NULL`,
      [alta.slug],
    );
    if (taken.length > 0) {
      throw new ErrorHttpDelContrato(422, 'SlugDuplicado', 'Ya existe una compañía con ese slug.');
    }
    const company = await this.auth.axeda.companies.create(actor, { slug: alta.slug, name: alta.nombre });
    try {
      const userId = await this.userForPhone(alta.admin.telefono, alta.admin.nombre);
      await this.auth.axeda.assignments.assign(actor, {
        userId,
        roleId: await this.roleId('owner'),
        scope: { type: 'company', id: company.id },
      });
      await this.store.create(fromContract(alta.tenantId, company.id, alta.derechos));
      await this.audit(company.id, actor.userId, {
        action: 'platform.provision',
        targetId: company.id,
        after: { tenantId: alta.tenantId, owner: userId, plan: alta.derechos.plan.codigo },
      });
      return provisioned(company.id, userId);
    } catch (e) {
      await this.auth.axeda.companies
        .delete(actor, company.id, company.version, { immediate: true })
        .catch((err: unknown) =>
          this.logger.error(`No se pudo deshacer la compañía ${company.id}: ${String(err)}`),
        );
      throw e;
    }
  }

  // --- Soporte (§5.2, §5.3, §5.7) ---

  async recoverAccess(tenantId: string, body: Recovery): Promise<RecuperacionHecha> {
    const instance = await this.instance(tenantId);
    const admins = await this.companyAdmins(instance.companyId);
    const admin = body.admin
      ? admins.find((a) => a.id === body.admin!.externalId)
      : admins.find((a) => a.owner);
    if (!admin) throw adminNotFound();
    const actor = await this.platformActor();
    let channel: RecuperacionHecha['canal'];
    if (body.accion === 'contrasena_temporal') {
      throw new ErrorHttpDelContrato(
        422,
        'AccionNoSoportada',
        'Tempora entra con código por teléfono: no hay contraseña que restablecer.',
      );
    }
    if (body.accion === 'cambiar_telefono') {
      const phone = body.telefonoNuevo!;
      const { rows } = await this.auth.pool.query(
        `SELECT 1 FROM "user" WHERE "phoneNumber" = $1 AND id <> $2`,
        [phone, admin.id],
      );
      if (rows.length > 0)
        throw new ErrorHttpDelContrato(422, 'TelefonoEnUso', 'El teléfono ya pertenece a otra cuenta.');
      await this.setPhone(admin.id, phone, admin.email);
      channel = await this.sendCode(phone);
    } else {
      if (!admin.phoneNumber) {
        throw new ErrorHttpDelContrato(
          422,
          'SinTelefono',
          'El admin no tiene teléfono; usa cambiar_telefono.',
        );
      }
      channel = await this.sendCode(admin.phoneNumber);
    }
    if (body.cerrarSesiones) await this.auth.axeda.users.revokeSessions(actor, admin.id);
    await this.audit(instance.companyId, actor.userId, {
      action: 'platform.access-recovery',
      targetType: 'user',
      targetId: admin.id,
      after: {
        accion: body.accion,
        cerrarSesiones: body.cerrarSesiones,
        solicitadoPor: body.solicitadoPor.usuario,
      },
      reason: body.solicitadoPor.motivo,
    });
    return { canal: channel };
  }

  /** Cierra las sesiones de todas las personas con un rol en la compañía (sus negocios y sedes incluidos). */
  async closeSessions(tenantId: string, requestedBy: RequestedBy): Promise<void> {
    const instance = await this.instance(tenantId);
    const actor = await this.platformActor();
    const { rows } = await this.auth.pool.query<{ userId: string }>(
      `WITH scopes AS (
         SELECT 'company'::text AS t, $1::text AS id
         UNION ALL SELECT 'business', id FROM "axedaBusiness" WHERE "companyId" = $1
         UNION ALL SELECT 'site', id FROM "axedaSite" WHERE "companyId" = $1)
       SELECT DISTINCT a."userId" FROM "axedaAssignment" a JOIN scopes s ON s.t = a."scopeType" AND s.id = a."scopeId"`,
      [instance.companyId],
    );
    for (const r of rows) await this.auth.axeda.users.revokeSessions(actor, r.userId);
    await this.audit(instance.companyId, actor.userId, {
      action: 'platform.close-sessions',
      targetId: instance.companyId,
      after: { users: rows.length, solicitadoPor: requestedBy.usuario },
      reason: requestedBy.motivo,
    });
  }

  async admins(tenantId: string): Promise<AdminsDeInstancia> {
    const instance = await this.instance(tenantId);
    return {
      admins: (await this.companyAdmins(instance.companyId)).map((a) => ({
        externalId: a.id,
        nombre: a.name.slice(0, 100),
        telefono: a.phoneNumber ?? '',
        activo: a.banned !== true,
        propietario: a.owner,
      })),
    };
  }

  /**
   * Pasa el rol de propietario a un administrador de negocio de la compañía. El anterior deja la compañía y
   * conserva lo que tenga en negocios o sedes. Primero se otorga y luego se quita: si algo falla a medias, hay dos
   * propietarios y la orden repetida termina el trabajo.
   */
  async transferOwnership(
    tenantId: string,
    newOwnerId: string,
    requestedBy: RequestedBy,
  ): Promise<PropiedadTransferida> {
    const instance = await this.instance(tenantId);
    const admins = await this.companyAdmins(instance.companyId);
    const target = admins.find((a) => a.id === newOwnerId);
    if (!target) throw adminNotFound();
    if (target.banned === true) {
      throw new ErrorHttpDelContrato(422, 'NoPuedeSerPropietario', 'El admin está bloqueado.');
    }
    const nuevo = {
      externalId: target.id,
      nombre: target.name.slice(0, 100),
      telefono: target.phoneNumber ?? '',
    };
    const previous = admins.filter((a) => a.owner && a.id !== target.id);
    if (target.owner && previous.length === 0) return { anterior: null, nuevo };

    const actor = await this.platformActor();
    const scope = { type: 'company' as const, id: instance.companyId };
    const ownerRole = await this.roleId('owner');
    await this.assignOnce(actor, target.id, ownerRole, scope);
    // En la compañía solo existe el propietario (ADR 0033): el anterior conserva lo que tenga en negocios o
    // sedes, pero deja la compañía.
    for (const p of previous) {
      const { rows } = await this.auth.pool.query<{ id: string }>(
        `SELECT id FROM "axedaAssignment" WHERE "userId" = $1 AND "roleId" = $2 AND "scopeType" = 'company' AND "scopeId" = $3`,
        [p.id, ownerRole, instance.companyId],
      );
      for (const r of rows) await this.auth.axeda.assignments.revoke(actor, r.id);
    }
    await this.audit(instance.companyId, actor.userId, {
      action: 'platform.transfer-ownership',
      targetType: 'user',
      targetId: target.id,
      before: { owners: previous.map((p) => p.id) },
      after: { owner: target.id, solicitadoPor: requestedBy.usuario },
      reason: requestedBy.motivo,
    });
    return { anterior: previous[0] ? { externalId: previous[0].id } : null, nuevo };
  }

  // --- Métricas (§5.4): solo conteos de uso, nunca nombres, horas ni dinero ---

  async instanceMetrics(tenantId: string): Promise<MetricasDeInstancia> {
    const instance = await this.instance(tenantId);
    const now = this.clock.now();
    return {
      tenantId,
      medidoEn: now.toISOString(),
      valores: await this.measure(instance.companyId, now, now.toISOString().slice(0, 10)),
    };
  }

  async dayMetrics(date: string): Promise<MetricasDelDia> {
    const now = this.clock.now();
    const instancias = [];
    for (const i of await this.store.all()) {
      instancias.push({ tenantId: i.tenantId, valores: await this.measure(i.companyId, now, date) });
    }
    return { fecha: date, instancias };
  }

  private async measure(companyId: string, at: Date, date: string) {
    const workers = await countActiveWorkers(this.auth.pool, companyId, at);
    const sites = await countActiveSites(this.auth.pool, companyId);
    const { entries, last } = await withCompany(this.db, companyId, async (tx) => ({
      entries: await tx.attendanceRecord.count({
        where: { companyId, workDate: new Date(`${date}T00:00:00Z`) },
      }),
      last: await tx.attendanceRecord.findFirst({
        where: { companyId },
        orderBy: { checkInAt: 'desc' },
        select: { checkInAt: true },
      }),
    }));
    return {
      [LIMITS.activeWorkers]: workers.assigned,
      [LIMITS.activeSites]: sites,
      entradas_del_dia: entries,
      ultimo_uso: last?.checkInAt.toISOString() ?? null,
    };
  }

  // --- Ayudantes ---

  private async instance(tenantId: string | null) {
    const instance = tenantId ? await this.store.byTenant(tenantId) : null;
    if (!instance) throw notFound(tenantId ?? '(sin tenantId)');
    return instance;
  }

  /** El administrador global de Axeda (npm run bootstrap:admin): a su nombre actúa la plataforma. */
  private async platformActor(): Promise<{ userId: string }> {
    const { rows } = await this.auth.pool.query<{ userId: string }>(
      `SELECT a."userId" FROM "axedaAssignment" a JOIN "axedaRole" r ON r.id = a."roleId"
        WHERE r.key = 'super-admin' AND a."scopeType" = 'global'
          AND (a."expiresAt" IS NULL OR a."expiresAt" > now())
        ORDER BY a."createdAt" LIMIT 1`,
    );
    if (!rows[0]) {
      // 503: la plataforma reintenta; mientras, alguien corre bootstrap:admin.
      throw new ErrorHttpDelContrato(503, 'SinDuenoDeLaPlataforma', 'Tempora no tiene administrador global.');
    }
    return { userId: rows[0].userId };
  }

  private async roleId(key: RoleKey): Promise<string> {
    const { rows } = await this.auth.pool.query<{ id: string }>(`SELECT id FROM "axedaRole" WHERE key = $1`, [
      key,
    ]);
    if (!rows[0]) throw new Error(`El rol ${key} no está en Axeda`);
    return rows[0].id;
  }

  private async assignOnce(
    actor: { userId: string },
    userId: string,
    roleId: string,
    scope: { type: 'company'; id: string },
  ) {
    try {
      await this.auth.axeda.assignments.assign(actor, { userId, roleId, scope });
    } catch (e) {
      if (!isAxedaError(e, 'AXEDA_ASSIGNMENT_EXISTS')) throw e;
    }
  }

  /**
   * Quien puede recibir la propiedad: el propietario vigente y los administradores de los negocios de la
   * compañía (en la compañía solo existe el propietario, ADR 0033).
   */
  private async companyAdmins(companyId: string): Promise<AdminRow[]> {
    const { rows } = await this.auth.pool.query<AdminRow>(
      `SELECT u.id, u.name, u.email, u."phoneNumber", u.banned, bool_or(r.key = 'owner') AS owner
         FROM "axedaAssignment" a
         JOIN "axedaRole" r ON r.id = a."roleId"
         JOIN "user" u ON u.id = a."userId"
        WHERE ((a."scopeType" = 'company' AND a."scopeId" = $1 AND r.key = 'owner')
            OR (a."scopeType" = 'business' AND r.key = 'business-admin' AND a."scopeId" IN
                (SELECT id FROM "axedaBusiness" WHERE "companyId" = $1 AND "deletedAt" IS NULL)))
          AND (a."expiresAt" IS NULL OR a."expiresAt" > now())
        GROUP BY u.id
        ORDER BY bool_or(r.key = 'owner') DESC, u.name, u.id`,
      [companyId],
    );
    return rows;
  }

  /**
   * La cuenta con ese teléfono, o una nueva sin verificar (la verifica al entrar con su código). Si la
   * cuenta ya existía porque la persona entró antes con su código, su nombre es el número (Better Auth
   * lo pone así al crearla): se cambia por el nombre del alta. Un nombre que la persona ya tenía se respeta.
   */
  private async userForPhone(phone: string, name: string): Promise<string> {
    const { rows } = await this.auth.pool.query<{ id: string }>(
      `SELECT id FROM "user" WHERE "phoneNumber" = $1`,
      [phone],
    );
    if (rows[0]) {
      await this.auth.pool.query(
        `UPDATE "user" SET name = $2, "updatedAt" = now()
          WHERE id = $1 AND (btrim(name) = '' OR name = "phoneNumber")`,
        [rows[0].id, name],
      );
      return rows[0].id;
    }
    const ctx = await this.auth.auth.$context;
    const user = await ctx.internalAdapter.createUser(
      { email: phoneEmail(phone), name, emailVerified: false },
      { method: 'admin' },
    );
    // El teléfono es un campo del plugin que createUser no acepta como entrada: se fija aparte.
    await this.setPhone(user.id, phone, user.email);
    return user.id;
  }

  /**
   * Fija el teléfono (sin verificar: se verifica al entrar con el código). El correo de relleno de
   * quien entra por teléfono sigue al número.
   */
  private async setPhone(userId: string, phone: string, email: string) {
    await this.auth.pool.query(
      `UPDATE "user" SET "phoneNumber" = $2, "phoneNumberVerified" = false,
              email = CASE WHEN $3 THEN $4 ELSE email END, "updatedAt" = now()
        WHERE id = $1`,
      [userId, phone, email.endsWith(`@${PHONE_EMAIL_DOMAIN}`), phoneEmail(phone)],
    );
  }

  /** Manda el código de acceso por el canal normal (WhatsApp y, de respaldo, SMS). */
  private async sendCode(phone: string): Promise<RecuperacionHecha['canal']> {
    await this.auth.auth.api.sendPhoneNumberOTP({ body: { phoneNumber: phone } });
    if (this.config.WHATSAPP_PROVIDER === 'meta') return 'whatsapp';
    return this.config.SMS_PROVIDER === 'twilio' ? 'sms' : 'consola';
  }

  private async audit(
    companyId: string,
    actorUserId: string,
    entry: {
      action: string;
      targetType?: string;
      targetId?: string;
      before?: Prisma.InputJsonValue;
      after?: Prisma.InputJsonValue;
      reason?: string;
    },
  ) {
    await withCompany(this.db, companyId, (tx) =>
      tx.auditLog.create({ data: { companyId, actorUserId, targetType: 'company', ...entry } }),
    );
  }
}

const invalid = (message: string) => new ErrorHttpDelContrato(422, 'DatosInvalidos', message);

function provisioned(companyId: string, ownerId: string): InstanciaDadaDeAlta {
  return {
    externalId: companyId,
    admin: { externalId: ownerId },
    activacion: { metodo: 'codigo_por_telefono' },
  };
}
