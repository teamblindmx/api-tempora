import { Body, Controller, Get, Param, Post, Query, StreamableFile, UseGuards } from '@nestjs/common';
import { ApiOkResponse, ApiProduces, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { PERMISSIONS } from '../../auth/permissions.js';
import { RequirePermission } from '../../auth/require-permission.decorator.js';
import { PrivacyAcceptedGuard } from '../privacy/privacy.module.js';
import {
  CertificateDto,
  CertificateQueryDto,
  ConformityBodyDto,
  IssuedCertificatesDto,
  MyCertificateQueryDto,
  MyCertificatesDto,
} from './attendance.schemas.js';
import { CertificateService } from './certificate.service.js';
import { PDF_TYPE } from './export.service.js';

const pdf = (file: { buffer: Buffer; fileName: string; folio: string; sha256: string }) =>
  new StreamableFile(file.buffer, {
    type: PDF_TYPE,
    disposition: `attachment; filename="${file.fileName}"`,
    length: file.buffer.length,
  });

const CertificateDocs = () => (target: object, key: string | symbol, descriptor: PropertyDescriptor) => {
  ApiProduces(PDF_TYPE)(target, key, descriptor);
  ApiOkResponse({
    description:
      'Constancia del registro de jornada en PDF (ADR 0030), con folio en cada página. El nombre del ' +
      'archivo lleva el folio: tempora-constancia-TEM-000123.pdf',
    content: { [PDF_TYPE]: { schema: { type: 'string', format: 'binary' } } },
  })(target, key, descriptor);
};

/**
 * Constancia del registro de jornada (ADR 0030; LFT art. 132, fracc. XXXIV) para una inspección: la
 * pide quien exporta (RH, administradores, líder) por sede, negocio o compañía, de todos o de una persona
 * (`?userId=`), hasta 62 días. Cada una queda con folio y la huella SHA-256 del archivo.
 */
@ApiTags('constancia')
@Controller()
class CertificateController {
  constructor(private readonly certificates: CertificateService) {}

  @Get('sites/:siteId/attendance/certificate')
  @RequirePermission(PERMISSIONS.reportExport, { site: 'siteId' })
  @CertificateDocs()
  async site(@Param('siteId') _siteId: string, @Query() q: CertificateQueryDto) {
    return pdf(await this.certificates.issue(q.from, q.to, q.userId));
  }

  @Get('businesses/:businessId/attendance/certificate')
  @RequirePermission(PERMISSIONS.reportExport, { business: 'businessId' })
  @CertificateDocs()
  async business(@Param('businessId') _businessId: string, @Query() q: CertificateQueryDto) {
    return pdf(await this.certificates.issue(q.from, q.to, q.userId));
  }

  @Get('companies/:companyId/attendance/certificate')
  @RequirePermission(PERMISSIONS.reportExport, { company: 'companyId' })
  @CertificateDocs()
  async company(@Param('companyId') _companyId: string, @Query() q: CertificateQueryDto) {
    return pdf(await this.certificates.issue(q.from, q.to, q.userId));
  }

  /** Las emitidas en la compañía (las 50 más recientes), con la conformidad de cada trabajador. */
  @Get('companies/:companyId/record-certificates')
  @RequirePermission(PERMISSIONS.reportExport, { company: 'companyId' })
  @ZodResponse({ type: IssuedCertificatesDto })
  companyIssued(@Param('companyId') _companyId: string) {
    return this.certificates.issued();
  }

  /** Lo mismo en un negocio: las de ese negocio o de sus sedes. */
  @Get('businesses/:businessId/record-certificates')
  @RequirePermission(PERMISSIONS.reportExport, { business: 'businessId' })
  @ZodResponse({ type: IssuedCertificatesDto })
  businessIssued(@Param('businessId') _businessId: string) {
    return this.certificates.issued();
  }

  /** Datos y huella de una constancia por su folio, para comprobar un archivo ("Verificar constancia"). */
  @Get('companies/:companyId/record-certificates/:folio')
  @RequirePermission(PERMISSIONS.reportExport, { company: 'companyId' })
  @ZodResponse({ type: CertificateDto })
  companyFolio(@Param('companyId') _companyId: string, @Param('folio') folio: string) {
    return this.certificates.byFolio(folio);
  }

  /** Lo mismo en un negocio: solo las de ese negocio o de sus sedes. */
  @Get('businesses/:businessId/record-certificates/:folio')
  @RequirePermission(PERMISSIONS.reportExport, { business: 'businessId' })
  @ZodResponse({ type: CertificateDto })
  businessFolio(@Param('businessId') _businessId: string, @Param('folio') folio: string) {
    return this.certificates.byFolio(folio);
  }
}

/**
 * "Mi constancia": el trabajador descarga la de sus jornadas (de todas sus sedes en la compañía) y dice
 * si está de acuerdo. Si no, avisa a los líderes de la sede (aviso "record-disagreement").
 */
@ApiTags('constancia')
@Controller('sites/:siteId/attendance/me')
class MyCertificateController {
  constructor(private readonly certificates: CertificateService) {}

  @Get('certificate')
  @RequirePermission(PERMISSIONS.attendanceMark, { site: 'siteId' })
  @UseGuards(PrivacyAcceptedGuard)
  @CertificateDocs()
  async download(@Param('siteId') _siteId: string, @Query() q: MyCertificateQueryDto) {
    return pdf(await this.certificates.issueMine(q.from, q.to));
  }

  /** Las que he pedido (las 50 más recientes), con mi respuesta. */
  @Get('certificates')
  @RequirePermission(PERMISSIONS.attendanceMark, { site: 'siteId' })
  @UseGuards(PrivacyAcceptedGuard)
  @ZodResponse({ type: MyCertificatesDto })
  list(@Param('siteId') _siteId: string) {
    return this.certificates.mine();
  }

  /** De acuerdo o no (con comentario). Una respuesta por constancia: 409 si ya respondió. */
  @Post('certificates/:folio/conformity')
  @RequirePermission(PERMISSIONS.attendanceMark, { site: 'siteId' })
  @UseGuards(PrivacyAcceptedGuard)
  @ZodResponse({ status: 201, type: CertificateDto })
  respond(@Param('siteId') _siteId: string, @Param('folio') folio: string, @Body() body: ConformityBodyDto) {
    return this.certificates.respond(folio, body.agrees, body.comment);
  }
}

export const CERTIFICATE_CONTROLLERS = [CertificateController, MyCertificateController];
