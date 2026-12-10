import { z } from 'zod';
import { parseTrustProxy } from '../common/client-ip.js';

const url = z.url({ protocol: /^postgres(ql)?$/ });

/** Lista separada por comas, sin vacíos. */
const csv = z
  .string()
  .transform((s) =>
    s
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean),
  )
  .pipe(z.array(z.url()).min(1));

/** Variable opcional: vacía cuenta como ausente. */
const optional = (schema: z.ZodString) =>
  z
    .string()
    .optional()
    .transform((v) => (v ? v : undefined))
    .pipe(schema.optional());

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  // Sin valores por omisión para secretos ni URL: si faltan, la API no arranca.
  DATABASE_URL: url,
  DATABASE_URL_AUTH: url,
  BETTER_AUTH_SECRET: z.string().min(32, 'BETTER_AUTH_SECRET necesita al menos 32 caracteres'),
  BETTER_AUTH_URL: z.url(),
  TRUSTED_ORIGINS: csv,
  COOKIE_DOMAIN: z
    .string()
    .optional()
    .transform((v) => (v ? v : undefined)),
  /** URL del frontend, para los enlaces de las invitaciones. Por omisión, el primer TRUSTED_ORIGINS. */
  APP_URL: z
    .string()
    .optional()
    .transform((v) => (v ? v : undefined))
    .pipe(z.url().optional()),
  /** Proveedor de SMS. "console" imprime el mensaje (solo desarrollo); "twilio" lo envía. */
  SMS_PROVIDER: z.enum(['console', 'twilio']).default('console'),
  TWILIO_ACCOUNT_SID: optional(z.string().regex(/^AC[0-9a-fA-F]{32}$/, 'debe ser AC seguido de 32 hex')),
  /** Auth Token de la cuenta, o el secreto de la API key si se da TWILIO_API_KEY_SID. */
  TWILIO_AUTH_TOKEN: optional(z.string().min(16)),
  TWILIO_API_KEY_SID: optional(z.string().regex(/^SK[0-9a-fA-F]{32}$/, 'debe ser SK seguido de 32 hex')),
  /** Remitente en E.164, o bien un Messaging Service. */
  TWILIO_FROM: optional(z.string().regex(/^\+[1-9]\d{6,14}$/, 'debe estar en formato E.164')),
  TWILIO_MESSAGING_SERVICE_SID: optional(
    z.string().regex(/^MG[0-9a-fA-F]{32}$/, 'debe ser MG seguido de 32 hex'),
  ),
  /**
   * WhatsApp con la API Cloud de Meta (ADR 0021 y 0024): "off" no lo usa; "meta" manda por WhatsApp
   * los códigos de acceso, los de crear una contraseña nueva y las invitaciones, con el SMS de respaldo.
   */
  WHATSAPP_PROVIDER: z.enum(['off', 'meta']).default('off'),
  /** Token de un usuario del sistema de Meta con permiso whatsapp_business_messaging. */
  WHATSAPP_ACCESS_TOKEN: optional(z.string().min(20)),
  /** Id del número de WhatsApp Business (en el panel de Meta), no el número. */
  WHATSAPP_PHONE_NUMBER_ID: optional(z.string().regex(/^\d{5,20}$/, 'solo dígitos')),
  WHATSAPP_API_VERSION: z
    .string()
    .regex(/^v\d+\.\d+$/, 'como v25.0')
    .default('v25.0'),
  /** Plantilla de autenticación (botón "copiar código"): código de acceso y de contraseña nueva. */
  WHATSAPP_OTP_TEMPLATE: z
    .string()
    .regex(/^[a-z0-9_]{1,512}$/, 'minúsculas, números y guion bajo')
    .default('tempora_codigo'),
  /** Plantilla de utilidad con botón de enlace a /invitacion?token={{1}}. */
  WHATSAPP_INVITATION_TEMPLATE: z
    .string()
    .regex(/^[a-z0-9_]{1,512}$/, 'minúsculas, números y guion bajo')
    .default('tempora_invitacion'),
  /**
   * Primer canal de las invitaciones al teléfono (ADR 0024). "whatsapp" (por omisión) cuesta menos;
   * "sms" llega a cualquier número, tenga o no WhatsApp. El otro queda de respaldo.
   */
  INVITATION_PHONE_CHANNEL: z.enum(['whatsapp', 'sms']).default('whatsapp'),
  WHATSAPP_TEMPLATE_LANGUAGE: z
    .string()
    .regex(/^[a-z]{2,3}(_[A-Z]{2})?$/, 'como es_MX')
    .default('es_MX'),
  /**
   * Notificaciones push de los avisos (ADR 0021): "console" las imprime (solo desarrollo) y
   * "webpush" las envía con Web Push y llaves VAPID.
   */
  PUSH_PROVIDER: z.enum(['console', 'webpush']).default('console'),
  /** Llaves VAPID: npx web-push generate-vapid-keys. La pública también la usa el frontend. */
  VAPID_PUBLIC_KEY: optional(
    z.string().regex(/^[A-Za-z0-9_-]{87}$/, 'llave pública VAPID (base64url, 65 bytes)'),
  ),
  VAPID_PRIVATE_KEY: optional(
    z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'llave privada VAPID (base64url, 32 bytes)'),
  ),
  /** Contacto para los servicios de push: "mailto:soporte@tempora.mx" o una URL https. */
  VAPID_SUBJECT: optional(
    z.string().regex(/^(mailto:[^\s@]+@[^\s@]+|https:\/\/\S+)$/, 'mailto:correo o https://...'),
  ),
  /** Proveedor de correo. "console" imprime el correo (solo desarrollo); "resend" lo envía (ADR 0017). */
  MAIL_PROVIDER: z.enum(['console', 'resend']).default('console'),
  RESEND_API_KEY: optional(z.string().regex(/^re_[A-Za-z0-9_]{8,}$/, 'debe empezar con re_')),
  /** Remitente con un dominio verificado en Resend: "Tempora <no-responder@tempora.mx>" o solo el correo. */
  MAIL_FROM: optional(
    z
      .string()
      .regex(
        /^(?:[^<>@"]+ <[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+>|[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+)$/,
        'un correo, o "Nombre <correo>"',
      ),
  ),
  /** A dónde llegan las respuestas (opcional). */
  MAIL_REPLY_TO: optional(z.string().regex(/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/, 'un correo')),
  /**
   * Versión vigente del aviso de privacidad (el texto vive en el frontend). Al cambiarla, todos deben
   * aceptarlo de nuevo antes de marcar (ADR 0014). Súbela cuando el abogado revise el texto.
   */
  PRIVACY_NOTICE_VERSION: z
    .string()
    .trim()
    .regex(/^[\w.-]{1,40}$/, 'letras, números, punto o guion, hasta 40')
    .default('2026-11-borrador'),
  /**
   * Versión vigente del acuerdo del registro electrónico de jornada (ADR 0030; el texto vive en el
   * frontend). Al cambiarla, la constancia muestra a quien no ha aceptado la nueva como "sin acuerdo
   * vigente" hasta que la acepte. Súbela cuando el abogado revise el texto.
   */
  RECORD_AGREEMENT_VERSION: z
    .string()
    .trim()
    .regex(/^[\w.-]{1,40}$/, 'letras, números, punto o guion, hasta 40')
    .default('2026-12-borrador'),
  /**
   * Proxies delante de la API (ADR 0016): vacío = ninguno; un número = cuántos saltos (en una
   * plataforma con balanceador, normalmente 1); o IPs/rangos CIDR. De aquí sale la IP del cliente
   * para los topes de intentos y la auditoría.
   */
  TRUST_PROXY: z
    .string()
    .optional()
    .transform((v, ctx) => {
      const parsed = parseTrustProxy(v);
      if (parsed === null) {
        ctx.addIssue({
          code: 'custom',
          message: 'vacío, "false", "true", un número de 1 a 10, o IPs/rangos CIDR separados por coma',
        });
        return z.NEVER;
      }
      return parsed;
    }),
  /**
   * GestorGlobal, la plataforma del dueño (contrato v1). Sin GG_URL la integración está apagada: ninguna
   * firma es válida y las compañías se comportan como antes (acceso completo).
   */
  GG_URL: z
    .string()
    .optional()
    .transform((v) => (v ? v : undefined))
    .pipe(z.url().optional()),
  /** Nombre del producto en la plataforma (cabecera X-GG-Producto). */
  GG_PRODUCTO: z
    .string()
    .regex(/^[a-z][a-z0-9-]{1,29}$/, 'minúsculas, números y guiones')
    .default('tempora'),
  /** Secretos del contrato, `keyId:secreto` (los genera el panel de GestorGlobal al registrar el producto). */
  GG_SECRETO_ENTRANTE: optional(z.string().regex(/^[\w-]{1,20}:\S{16,}$/, 'formato keyId:secreto')),
  /** El entrante anterior, solo mientras se rota. */
  GG_SECRETO_ENTRANTE_ANTERIOR: optional(z.string().regex(/^[\w-]{1,20}:\S{16,}$/, 'formato keyId:secreto')),
  GG_SECRETO_SALIENTE: optional(z.string().regex(/^[\w-]{1,20}:\S{16,}$/, 'formato keyId:secreto')),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  AUTH_POOL_MAX: z.coerce.number().int().min(1).max(100).default(5),
});

export type AppConfig = z.infer<typeof EnvSchema>;

export class ConfigError extends Error {}

/** Lee y valida la configuración. Lanza ConfigError con todas las variables que fallan. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join('.') || '(raíz)'}: ${i.message}`);
    throw new ConfigError(`Configuración inválida:\n${lines.join('\n')}`);
  }
  const config = parsed.data;
  if (config.NODE_ENV === 'production' && !config.BETTER_AUTH_URL.startsWith('https://')) {
    throw new ConfigError('Configuración inválida:\n  - BETTER_AUTH_URL: en producción debe usar https');
  }
  if (config.NODE_ENV === 'production' && config.SMS_PROVIDER === 'console') {
    throw new ConfigError(
      'Configuración inválida:\n  - SMS_PROVIDER: "console" no envía mensajes; en producción hace falta un proveedor real',
    );
  }
  if (config.NODE_ENV === 'production' && config.MAIL_PROVIDER === 'console') {
    throw new ConfigError(
      'Configuración inválida:\n  - MAIL_PROVIDER: "console" no envía correos; en producción hace falta "resend"',
    );
  }
  if (config.MAIL_PROVIDER === 'resend') {
    const missing = [!config.RESEND_API_KEY && 'RESEND_API_KEY', !config.MAIL_FROM && 'MAIL_FROM'].filter(
      Boolean,
    );
    if (missing.length > 0) {
      throw new ConfigError(
        `Configuración inválida:\n${missing.map((m) => `  - ${m}: hace falta con MAIL_PROVIDER=resend`).join('\n')}`,
      );
    }
  }
  if (config.NODE_ENV === 'production' && config.PUSH_PROVIDER === 'console') {
    throw new ConfigError(
      'Configuración inválida:\n  - PUSH_PROVIDER: "console" no envía notificaciones; en producción hace falta "webpush"',
    );
  }
  if (config.PUSH_PROVIDER === 'webpush') {
    const missing = [
      !config.VAPID_PUBLIC_KEY && 'VAPID_PUBLIC_KEY',
      !config.VAPID_PRIVATE_KEY && 'VAPID_PRIVATE_KEY',
      !config.VAPID_SUBJECT && 'VAPID_SUBJECT',
    ].filter(Boolean);
    if (missing.length > 0) {
      throw new ConfigError(
        `Configuración inválida:\n${missing.map((m) => `  - ${m}: hace falta con PUSH_PROVIDER=webpush`).join('\n')}`,
      );
    }
  }
  if (config.WHATSAPP_PROVIDER === 'meta') {
    const missing = [
      !config.WHATSAPP_ACCESS_TOKEN && 'WHATSAPP_ACCESS_TOKEN',
      !config.WHATSAPP_PHONE_NUMBER_ID && 'WHATSAPP_PHONE_NUMBER_ID',
    ].filter(Boolean);
    if (missing.length > 0) {
      throw new ConfigError(
        `Configuración inválida:\n${missing.map((m) => `  - ${m}: hace falta con WHATSAPP_PROVIDER=meta`).join('\n')}`,
      );
    }
  }
  if (config.GG_URL) {
    const missing = [
      !config.GG_SECRETO_ENTRANTE && 'GG_SECRETO_ENTRANTE',
      !config.GG_SECRETO_SALIENTE && 'GG_SECRETO_SALIENTE',
    ].filter(Boolean);
    if (missing.length > 0) {
      throw new ConfigError(
        `Configuración inválida:\n${missing.map((m) => `  - ${m}: hace falta con GG_URL`).join('\n')}`,
      );
    }
  } else if (config.GG_SECRETO_ENTRANTE || config.GG_SECRETO_SALIENTE) {
    // Sin GG_URL la integración está apagada y los secretos se ignoran: toda firma de la plataforma
    // daría 401 FirmaInvalida ("Llave desconocida"). Mejor no arrancar que fallar en silencio.
    throw new ConfigError(
      'Configuración inválida:\n  - GG_URL: hace falta con GG_SECRETO_ENTRANTE o GG_SECRETO_SALIENTE (URL de la API de GestorGlobal)',
    );
  }
  if (config.SMS_PROVIDER === 'twilio') {
    const missing = [
      !config.TWILIO_ACCOUNT_SID && 'TWILIO_ACCOUNT_SID',
      !config.TWILIO_AUTH_TOKEN && 'TWILIO_AUTH_TOKEN',
      !config.TWILIO_FROM &&
        !config.TWILIO_MESSAGING_SERVICE_SID &&
        'TWILIO_FROM o TWILIO_MESSAGING_SERVICE_SID',
    ].filter(Boolean);
    if (missing.length > 0) {
      throw new ConfigError(
        `Configuración inválida:\n${missing.map((m) => `  - ${m}: hace falta con SMS_PROVIDER=twilio`).join('\n')}`,
      );
    }
  }
  return config;
}

/** URL base del frontend. */
export function appUrl(config: AppConfig): string {
  return config.APP_URL ?? config.TRUSTED_ORIGINS[0]!;
}

export const APP_CONFIG = Symbol('APP_CONFIG');
