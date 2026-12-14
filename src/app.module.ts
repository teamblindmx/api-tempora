import { type DynamicModule, Module, type OnApplicationShutdown, Inject } from '@nestjs/common';
import { APP_FILTER, APP_PIPE } from '@nestjs/core';
import { ClsModule } from 'nestjs-cls';
import { ZodSerializerInterceptor, ZodValidationPipe } from 'nestjs-zod';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { AUTH, type AuthService } from './auth/auth.js';
import { AuthModule } from './auth/auth.module.js';
import { APP_CONFIG, type AppConfig } from './config/config.js';
import { Clock } from './common/clock.js';
import { ProblemFilter } from './common/problem.filter.js';
import { DatabaseModule } from './database/database.module.js';
import { HealthController } from './health/health.controller.js';
import { AttendanceModule } from './modules/attendance/attendance.module.js';
import { AuditModule } from './modules/audit/audit.module.js';
import { EmployeesModule } from './modules/employees/employees.module.js';
import { LiveModule } from './modules/live/live.module.js';
import { PrivacyModule } from './modules/privacy/privacy.module.js';
import { PushModule } from './modules/push/push.module.js';
import { PUSH_SENDER, type PushSender, pushFromConfig } from './modules/push/push.sender.js';
import { RolesModule } from './modules/roles/roles.module.js';
import { SitesModule } from './modules/sites/sites.module.js';
import { StructureModule } from './modules/structure/structure.module.js';
import { PlatformModule } from './platform/platform.module.js';
import { PlatformStore } from './platform/platform-store.js';

/**
 * Compañías y negocios viven en Axeda: el frontend los administra con sus endpoints
 * (/api/auth/axeda/...), incluidas las sedes y las invitaciones. Tempora agrega sus datos
 * (ubicación de la sede, personas, jornada) y la bitácora.
 */
@Module({})
export class AppModule implements OnApplicationShutdown {
  constructor(@Inject(AUTH) private readonly auth: AuthService) {}

  static forRoot(config: AppConfig, auth: AuthService, push?: PushSender): DynamicModule {
    return {
      module: AppModule,
      global: true,
      imports: [
        // Contexto por petición (montado como middleware: existe antes de los guards).
        ClsModule.forRoot({ global: true, middleware: { mount: true } }),
        DatabaseModule,
        AuthModule,
        AuditModule,
        SitesModule,
        StructureModule,
        EmployeesModule,
        RolesModule,
        PrivacyModule,
        PushModule,
        LiveModule,
        AttendanceModule,
        PlatformModule,
      ],
      controllers: [HealthController],
      providers: [
        { provide: APP_CONFIG, useValue: config },
        { provide: AUTH, useValue: auth },
        // Un solo reloj para toda la API (las pruebas lo fijan).
        Clock,
        // Foto de derechos de GestorGlobal: la lee PermissionGuard en cada ruta de compañía (ADR 0022).
        PlatformStore,
        // Notificaciones push (ADR 0021): Web Push en producción, consola en desarrollo.
        { provide: PUSH_SENDER, useValue: push ?? pushFromConfig(config) },
        { provide: APP_PIPE, useClass: ZodValidationPipe },
        // Errores: un solo formato (problem+json) con código y requestId.
        { provide: APP_FILTER, useClass: ProblemFilter },
        { provide: APP_INTERCEPTOR, useClass: ZodSerializerInterceptor },
      ],
      exports: [APP_CONFIG, AUTH, Clock, PUSH_SENDER, PlatformStore],
    };
  }

  async onApplicationShutdown() {
    await this.auth.close();
  }
}
