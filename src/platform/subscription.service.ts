import { HttpException, HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import {
  type ClienteDePlataforma,
  ErrorDelContrato,
  type Factura,
  type MotivoDeCancelacion,
  type ResultadoDeAccion,
  type SolicitudDeAccion,
} from '@teamblindmx/gestor-global-contrato';
import { APP_CONFIG, type AppConfig, appUrl } from '../config/config.js';
import { TenantDb } from '../database/tenant-db.service.js';
import { AuditService } from '../modules/audit/audit.service.js';
import { type Entitlements, fromContract } from './entitlements.js';
import { PLATFORM_CLIENT } from './platform-client.js';
import { PlatformStore } from './platform-store.js';

export const SUBSCRIPTION_ERRORS = {
  /** La compañía no está en GestorGlobal (como el piloto): no hay plan que pagar. */
  notInPlatform: 'TEMPORA_NOT_IN_PLATFORM',
  /** La integración está apagada (sin GG_URL) o la plataforma no respondió. */
  platformUnavailable: 'TEMPORA_PLATFORM_UNAVAILABLE',
  /** La acción ya no está disponible en el estado actual (la página estaba vieja). */
  actionNotAllowed: 'TEMPORA_BILLING_ACTION_NOT_ALLOWED',
  /** Otra acción de la misma suscripción sigue en curso. */
  inProgress: 'TEMPORA_BILLING_IN_PROGRESS',
  /** Se pidió cambiar al plan que ya tiene. */
  samePlan: 'TEMPORA_BILLING_SAME_PLAN',
  /** El plan no existe o no se puede contratar. */
  planUnavailable: 'TEMPORA_BILLING_PLAN_UNAVAILABLE',
  /** El banco rechazó el cobro; `message` trae el motivo en palabras para el cliente. */
  cardDeclined: 'TEMPORA_BILLING_CARD_DECLINED',
} as const;

/** Lo que el propietario puede hacer; la plataforma decide cuáles valen en cada estado (§8.4). */
export const SUBSCRIPTION_ACTIONS = [
  'subscribe',
  'change-plan',
  'undo-downgrade',
  'cancel',
  'resume',
  'pay-pending',
  'payment-method',
  'portal',
] as const;
export type SubscriptionAction = (typeof SUBSCRIPTION_ACTIONS)[number];

export const CANCEL_REASONS = [
  'too-expensive',
  'missing-features',
  'unused',
  'switched-service',
  'too-complex',
  'low-quality',
  'poor-service',
  'other',
] as const;
export type CancelReason = (typeof CANCEL_REASONS)[number];

const TO_CONTRACT = {
  subscribe: 'contratar',
  'change-plan': 'cambiar_plan',
  'undo-downgrade': 'deshacer_baja',
  cancel: 'cancelar',
  resume: 'reanudar',
  'pay-pending': 'pagar_pendiente',
  'payment-method': 'metodo_de_pago',
  portal: 'portal',
} as const satisfies Record<SubscriptionAction, SolicitudDeAccion['accion']>;
const FROM_CONTRACT = {
  contratar: 'subscribe',
  cambiar_plan: 'change-plan',
  deshacer_baja: 'undo-downgrade',
  cancelar: 'cancel',
  reanudar: 'resume',
  pagar_pendiente: 'pay-pending',
  metodo_de_pago: 'payment-method',
  portal: 'portal',
} as const satisfies Record<SolicitudDeAccion['accion'], SubscriptionAction>;

const REASON_TO_CONTRACT = {
  'too-expensive': 'muy_caro',
  'missing-features': 'faltan_funciones',
  unused: 'no_lo_uso',
  'switched-service': 'cambio_de_servicio',
  'too-complex': 'dificil_de_usar',
  'low-quality': 'mala_calidad',
  'poor-service': 'mal_servicio',
  other: 'otro',
} as const satisfies Record<CancelReason, MotivoDeCancelacion>;

export interface ActionRequest {
  action: SubscriptionAction;
  plan?: string;
  reason?: CancelReason;
  comment?: string;
}

export type ActionResult =
  | { result: 'redirect'; url: string }
  | {
      result: 'applied' | 'scheduled';
      scheduledChange: { plan: { code: string; name: string }; from: string } | null;
    };

const money = (m: { centavos: number; moneda: string }) => ({ cents: m.centavos, currency: m.moneda });

const fail = (status: number, code: string, message: string) =>
  new HttpException({ statusCode: status, code, message }, status);

/** Lecturas de "Mi suscripción" que la plataforma tiene que contestar rápido (la pantalla espera). */
const READ_TIMEOUT_MS = 8_000;

/**
 * "Mi suscripción" contra GestorGlobal (contrato v1.1 a v1.5, ADR 0022): acciones disponibles, cobro
 * pendiente, tarjeta, facturas, vista previa de un cambio de plan y las acciones mismas. Tempora nunca
 * habla con Stripe ni ve datos de tarjetas: lo que se paga o se confirma con el banco pasa en páginas de
 * Stripe (`redirect`). Sin Stripe.js en el frontend, un cobro que pide 3-D Secure se manda a la página de
 * la factura pendiente.
 */
@Injectable()
export class SubscriptionService {
  private readonly logger = new Logger('Suscripción');

  constructor(
    private readonly store: PlatformStore,
    @Inject(PLATFORM_CLIENT) private readonly client: ClienteDePlataforma | null,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly db: TenantDb,
    private readonly audit: AuditService,
  ) {}

  /** Acciones disponibles, cambio programado, cobro pendiente y tarjeta con que se cobra. */
  async billing(companyId: string) {
    const { e, client } = await this.instance(companyId);
    const [state, card] = await Promise.all([
      this.call(() => client.suscripcion(e.tenantId, READ_TIMEOUT_MS)),
      this.call(() => client.metodoDePago(e.tenantId, READ_TIMEOUT_MS)),
    ]);
    return {
      actions: state.acciones.map((a) => FROM_CONTRACT[a]),
      scheduledChange: state.cambioProgramado && {
        plan: { code: state.cambioProgramado.plan.codigo, name: state.cambioProgramado.plan.nombre },
        from: state.cambioProgramado.desde,
      },
      pendingCharge: state.cobroPendiente && {
        amount: money(state.cobroPendiente.monto),
        reason: state.cobroPendiente.motivo,
        needsConfirmation: state.cobroPendiente.requiereConfirmacion,
        since: state.cobroPendiente.desde,
      },
      paymentMethod: card && {
        type: card.tipo,
        brand: card.marca,
        last4: card.ultimos4,
        expires: card.vence && { month: card.vence.mes, year: card.vence.anio },
      },
    };
  }

  /** Los planes que se pueden contratar, con su precio mensual y límites. */
  async plans(companyId: string) {
    const { client } = await this.instance(companyId);
    const plans = await this.call(() => client.planes());
    return plans
      .filter((p) => p.contratable)
      .map((p) => ({
        code: p.codigo,
        name: p.nombre,
        price: p.precio && money(p.precio),
        limits: p.limites,
      }));
  }

  /** Facturas de la suscripción, de la más nueva a la más vieja; `next` es el cursor de la siguiente página. */
  async invoices(companyId: string, after?: string) {
    const { e, client } = await this.instance(companyId);
    const page = await this.call(() => client.facturas(e.tenantId, after, READ_TIMEOUT_MS));
    return {
      items: page.facturas.map((f: Factura) => ({
        id: f.id,
        number: f.numero,
        date: f.fecha,
        reason: f.motivo,
        total: money(f.total),
        status: f.estado,
        pdfUrl: f.urlPdf,
        payUrl: f.urlPago,
      })),
      next: page.siguiente,
    };
  }

  /** Cuánto se cobraría hoy y después al cambiar al plan, sin cambiar nada. */
  async previewChange(companyId: string, plan: string) {
    const { e, client } = await this.instance(companyId);
    const p = await this.call(() => client.vistaPreviaDeCambio(e.tenantId, plan, READ_TIMEOUT_MS));
    return {
      plan: { code: p.plan.codigo, name: p.plan.nombre },
      kind: p.tipo === 'subida' ? ('upgrade' as const) : ('downgrade' as const),
      chargeToday: money(p.cobroHoy),
      creditApplied: p.saldoAplicado && money(p.saldoAplicado),
      nextCharge: { date: p.proximoCobro.fecha, amount: money(p.proximoCobro.monto) },
    };
  }

  /**
   * Pide la acción a la plataforma. `redirect`: el propietario termina en Stripe (pagar, confirmar con el
   * banco, cambiar la tarjeta). `applied` / `scheduled`: ya quedó; la foto nueva se guarda aquí mismo
   * (también llega por evento). Queda en la auditoría de la compañía con quién la pidió.
   */
  async act(companyId: string, req: ActionRequest, idempotencyKey?: string) {
    const { e, client } = await this.instance(companyId);
    const back = `${appUrl(this.config)}/suscripcion`;
    const solicitud = this.toContract(req, back);
    let r: ResultadoDeAccion = await this.call(() =>
      client.accionDeSuscripcion(e.tenantId, solicitud, idempotencyKey),
    );
    // Solo pasa con `pagar_pendiente` si el banco pide 3-D Secure: sin Stripe.js, se confirma en la
    // página de Stripe de la factura pendiente (o en el portal, si no la hay).
    if (r.resultado === 'confirmar') r = await this.confirmElsewhere(e.tenantId, client, back);

    let result: ActionResult;
    if (r.resultado === 'redirigir') {
      result = { result: 'redirect', url: r.url };
    } else if (r.resultado === 'confirmar') {
      // El portal no pide confirmar; si la plataforma lo hiciera, es un error suyo.
      throw this.translate(new Error('La plataforma pidió confirmar el portal'));
    } else {
      await this.store.apply(fromContract(e.tenantId, e.companyId, r.derechos));
      result = {
        result: r.resultado === 'aplicado' ? 'applied' : 'scheduled',
        scheduledChange: r.cambioProgramado && {
          plan: { code: r.cambioProgramado.plan.codigo, name: r.cambioProgramado.plan.nombre },
          from: r.cambioProgramado.desde,
        },
      };
    }
    await this.db.run((tx, cid) =>
      this.audit.record(tx, cid, {
        action: `subscription.${req.action}`,
        targetType: 'company',
        targetId: cid,
        after: {
          result: result.result,
          ...(req.plan ? { plan: req.plan } : {}),
          ...(req.reason ? { reason: req.reason } : {}),
        },
      }),
    );
    return result;
  }

  private toContract(req: ActionRequest, volverA: string): SolicitudDeAccion {
    const plan = () => {
      if (!req.plan) throw fail(400, SUBSCRIPTION_ERRORS.planUnavailable, 'Falta el plan');
      return req.plan;
    };
    switch (req.action) {
      case 'subscribe':
        return { accion: 'contratar', plan: plan(), volverA };
      case 'change-plan':
        // Sin `enLinea`: si el banco pide confirmar la subida, la plataforma manda a la factura de Stripe.
        return { accion: 'cambiar_plan', plan: plan(), volverA };
      case 'cancel':
        return {
          accion: 'cancelar',
          ...(req.reason ? { motivo: REASON_TO_CONTRACT[req.reason] } : {}),
          ...(req.comment ? { comentario: req.comment } : {}),
        };
      case 'payment-method':
      case 'portal':
        return { accion: TO_CONTRACT[req.action], volverA };
      default:
        return { accion: TO_CONTRACT[req.action] };
    }
  }

  private async confirmElsewhere(
    tenantId: string,
    client: ClienteDePlataforma,
    volverA: string,
  ): Promise<ResultadoDeAccion> {
    const page = await this.call(() => client.facturas(tenantId, undefined, READ_TIMEOUT_MS));
    const pending = page.facturas.find((f) => f.estado === 'pendiente' && f.urlPago);
    if (pending?.urlPago) return { resultado: 'redirigir', url: pending.urlPago };
    return this.call(() => client.accionDeSuscripcion(tenantId, { accion: 'portal', volverA }));
  }

  private async instance(companyId: string): Promise<{ e: Entitlements; client: ClienteDePlataforma }> {
    const e = await this.store.byCompany(companyId);
    if (!e) throw fail(404, SUBSCRIPTION_ERRORS.notInPlatform, 'La compañía no tiene plan en la plataforma');
    if (!this.client)
      throw fail(503, SUBSCRIPTION_ERRORS.platformUnavailable, 'La plataforma no está configurada');
    return { e, client: this.client };
  }

  /** Llama a la plataforma y traduce sus errores a los de Tempora. */
  private async call<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      throw this.translate(err);
    }
  }

  private translate(err: unknown): HttpException {
    if (err instanceof ErrorDelContrato && !err.reintentable) {
      switch (err.codigo) {
        case 'AccionNoPermitida':
          return fail(
            409,
            SUBSCRIPTION_ERRORS.actionNotAllowed,
            'Esa opción ya no está disponible; actualiza la página',
          );
        case 'PagoEnCurso':
          return fail(409, SUBSCRIPTION_ERRORS.inProgress, 'Hay otro cambio en curso; espera un momento');
        case 'MismoPlan':
          return fail(422, SUBSCRIPTION_ERRORS.samePlan, 'Ya tienes ese plan');
        case 'PlanNoContratable':
        case 'PlanNoDisponible':
          return fail(422, SUBSCRIPTION_ERRORS.planUnavailable, 'Ese plan no se puede contratar');
        case 'TarjetaRechazada':
          // El mensaje ya viene en palabras para el cliente (y sin el motivo en fraude o robo).
          return fail(422, SUBSCRIPTION_ERRORS.cardDeclined, err.message.slice(0, 300));
        case 'InstanciaNoEncontrada':
          return fail(404, SUBSCRIPTION_ERRORS.notInPlatform, 'La compañía no tiene plan en la plataforma');
      }
      this.logger.error(`GestorGlobal respondió ${err.estado} ${err.codigo}: ${err.message}`);
    } else if (err instanceof HttpException) {
      return err;
    }
    return fail(
      HttpStatus.BAD_GATEWAY,
      SUBSCRIPTION_ERRORS.platformUnavailable,
      'La plataforma no respondió; intenta de nuevo',
    );
  }
}
