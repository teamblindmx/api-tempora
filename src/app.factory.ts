import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { toNodeHandler } from 'better-auth/node';
import { cleanupOpenApiDoc } from 'nestjs-zod';
import { AppModule } from './app.module.js';
import { createAuth, type Messaging } from './auth/auth.js';
import { BODY_LIMIT_BYTES, bodyLimit } from './common/body-limit.js';
import { clientIpMiddleware } from './common/client-ip.js';
import { notFoundHandler } from './common/problem.filter.js';
import { corsMiddleware, trustedOrigins } from './common/cors.js';
import { noGatewayStatus } from './common/no-gateway-status.js';
import { requestIdMiddleware } from './common/request-id.js';
import type { AppConfig } from './config/config.js';

export const AUTH_BASE_PATH = '/api/auth';
export const API_PREFIX = 'api/v1';

export async function createApp(config: AppConfig, messaging: Messaging = {}) {
  const auth = await createAuth(config, messaging);
  const app = await NestFactory.create<NestExpressApplication>(
    AppModule.forRoot(config, auth, messaging.push),
    {
      // Better Auth lee el cuerpo crudo: se monta antes de cualquier parser.
      bodyParser: false,
      // Cuerpo crudo para verificar la firma HMAC de GestorGlobal (ADR 0022).
      rawBody: true,
      logger: config.NODE_ENV === 'test' ? ['error'] : ['log', 'warn', 'error'],
    },
  );
  const express = app.getHttpAdapter().getInstance();
  express.disable('x-powered-by');
  // La IP del cliente sale del socket o, si hay proxies de confianza, de X-Forwarded-For (ADR 0016).
  express.set('trust proxy', config.TRUST_PROXY);
  // Identificador de petición: primero, para que lo lleven también las respuestas de CORS y de Better Auth.
  express.use(requestIdMiddleware);
  // Nunca 502 ni 504: detrás de Cloudflare llegarían sin CORS (no-gateway-status.ts).
  express.use(noGatewayStatus);
  // CORS con credenciales solo para los orígenes de confianza; va primero para contestar el preflight.
  express.use(corsMiddleware(trustedOrigins([...config.TRUSTED_ORIGINS, config.BETTER_AUTH_URL])));
  express.use(clientIpMiddleware);
  // Better Auth lee el cuerpo crudo: sin este tope no tendría el de 100 kB del resto de la API.
  express.all(`${AUTH_BASE_PATH}/{*any}`, bodyLimit(), toNodeHandler(auth.auth));
  app.useBodyParser('json', { limit: BODY_LIMIT_BYTES });
  // Las rutas de Tempora cuelgan de /api/v1, junto a Better Auth (/api/auth): un solo prefijo que un proxy
  // reenvía. Quedan fuera la salud (la consulta el balanceador) y el contrato fijo de GestorGlobal.
  app.setGlobalPrefix(API_PREFIX, { exclude: ['health', 'health/ready', 'internal/gg/v1/{*path}'] });
  app.enableShutdownHooks();

  const openapi = cleanupOpenApiDoc(
    SwaggerModule.createDocument(
      app,
      new DocumentBuilder()
        .setTitle('Tempora API')
        .setDescription('Registro electrónico de jornada. Autenticación: cookie de Better Auth en /api/auth.')
        .setVersion('0.1.0')
        .addCookieAuth('better-auth.session_token')
        .build(),
    ),
  );
  // La documentación no se publica en producción: mostraría todas las rutas a cualquiera.
  if (config.NODE_ENV !== 'production') SwaggerModule.setup('docs', app, openapi);
  await app.init();
  express.use(notFoundHandler);
  return { app, auth, openapi };
}
