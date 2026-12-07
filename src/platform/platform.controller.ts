import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import {
  type AdminsDeInstancia,
  altaDeInstanciaSchema,
  cerrarSesionesSchema,
  eventoSchema,
  type InstanciaDadaDeAlta,
  type Manifiesto,
  type MetricasDeInstancia,
  type MetricasDelDia,
  type PropiedadTransferida,
  type RecuperacionHecha,
  recuperacionDeAccesoSchema,
  type RespuestaDeEvento,
  type Salud,
  tenantIdSchema,
  transferenciaDePropiedadSchema,
} from '@teamblindmx/gestor-global-contrato';
import {
  ErrorHttpDelContrato,
  FiltroDeErroresDelContrato,
  FirmaDelContratoGuard,
} from '@teamblindmx/gestor-global-contrato/nest';
import { z } from 'zod';
import { Public } from '../auth/require-permission.decorator.js';
import type { BasePrisma } from '../database/prisma-client.js';
import { PRISMA_BASE } from '../database/tenant-db.service.js';
import { TEMPORA_MANIFEST } from './manifest.js';
import { PlatformService } from './platform.service.js';

/** Valida con el esquema del contrato: 422 DatosInvalidos si no cuadra. */
function parse<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const r = schema.safeParse(value);
  if (!r.success) {
    throw new ErrorHttpDelContrato(422, 'DatosInvalidos', 'Datos inválidos.', z.treeifyError(r.error));
  }
  return r.data;
}

/**
 * Rutas que llama GestorGlobal (contrato v1, ADR 0022), bajo `/internal/gg/v1`. Sin sesión de
 * usuario: las autentica la firma HMAC sobre el cuerpo crudo (401 si no cuadra, y sin GG_URL ninguna
 * firma es válida). Fuera de Swagger. Errores con el formato del contrato.
 */
@ApiExcludeController()
@Public()
@UseGuards(FirmaDelContratoGuard)
@UseFilters(new FiltroDeErroresDelContrato())
@Controller('internal/gg/v1')
export class PlatformController {
  private readonly version = packageVersion();

  constructor(
    private readonly platform: PlatformService,
    @Inject(PRISMA_BASE) private readonly db: BasePrisma,
  ) {}

  @Post('eventos')
  @HttpCode(HttpStatus.OK)
  async events(@Body() body: unknown): Promise<RespuestaDeEvento> {
    return { resultado: await this.platform.receiveEvent(parse(eventoSchema, body)) };
  }

  @Post('instancias')
  @HttpCode(HttpStatus.CREATED)
  provision(@Body() body: unknown): Promise<InstanciaDadaDeAlta> {
    return this.platform.provision(parse(altaDeInstanciaSchema, body));
  }

  @Post('instancias/:tenantId/recuperacion-de-acceso')
  @HttpCode(HttpStatus.OK)
  recovery(@Param('tenantId') tenantId: string, @Body() body: unknown): Promise<RecuperacionHecha> {
    return this.platform.recoverAccess(
      parse(tenantIdSchema, tenantId),
      parse(recuperacionDeAccesoSchema, body),
    );
  }

  @Post('instancias/:tenantId/cerrar-sesiones')
  @HttpCode(HttpStatus.NO_CONTENT)
  async closeSessions(@Param('tenantId') tenantId: string, @Body() body: unknown): Promise<void> {
    await this.platform.closeSessions(
      parse(tenantIdSchema, tenantId),
      parse(cerrarSesionesSchema, body).solicitadoPor,
    );
  }

  @Get('instancias/:tenantId/admins')
  admins(@Param('tenantId') tenantId: string): Promise<AdminsDeInstancia> {
    return this.platform.admins(parse(tenantIdSchema, tenantId));
  }

  @Post('instancias/:tenantId/transferencia-de-propiedad')
  @HttpCode(HttpStatus.OK)
  transfer(@Param('tenantId') tenantId: string, @Body() body: unknown): Promise<PropiedadTransferida> {
    const b = parse(transferenciaDePropiedadSchema, body);
    return this.platform.transferOwnership(
      parse(tenantIdSchema, tenantId),
      b.nuevoPropietario.externalId,
      b.solicitadoPor,
    );
  }

  @Get('instancias/:tenantId/metricas')
  instanceMetrics(@Param('tenantId') tenantId: string): Promise<MetricasDeInstancia> {
    return this.platform.instanceMetrics(parse(tenantIdSchema, tenantId));
  }

  @Get('metricas')
  dayMetrics(@Query('fecha') date: unknown): Promise<MetricasDelDia> {
    return this.platform.dayMetrics(parse(z.iso.date(), date));
  }

  @Get('salud')
  async health(): Promise<Salud> {
    try {
      await this.db.$queryRaw`SELECT 1`;
      return { estado: 'ok', version: this.version };
    } catch {
      return { estado: 'degradado', version: this.version };
    }
  }

  @Get('manifiesto')
  manifest(): Manifiesto {
    return TEMPORA_MANIFEST;
  }
}

/** La de package.json (la API corre desde la raíz del proyecto). */
function packageVersion(): string {
  try {
    const pkg: unknown = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8'));
    return z.object({ version: z.string().max(50) }).safeParse(pkg).data?.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}
