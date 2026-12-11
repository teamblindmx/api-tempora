import { Inject, Injectable } from '@nestjs/common';
import { AUTH, type AuthService } from '../../auth/auth.js';
import { PERMISSIONS } from '../../auth/permissions.js';

/**
 * A quién le toca cada aviso (ADR 0031). Los avisos del día a día (retardos, jornadas por revisar,
 * justificaciones) son de quien atiende la sede: el líder y su encargado. Recursos Humanos recibe lo que
 * tiene que decidir o lo que pone en riesgo a la empresa ante la ley. El administrador (propietario,
 * administrador de compañía o de negocio) recibe cómo va la operación y el plan.
 */
export type Audience = 'site' | 'hr' | 'admin';

export const NOTICE_KINDS = [
  // Del líder y su encargado.
  'attendance-review',
  'justification',
  'overtime-limit',
  'justification-dispute',
  'site-change',
  'acting-leader',
  'record-disagreement',
  // De Recursos Humanos (ADR 0031).
  'absence-streak',
  'payroll-close',
  'pending-consent',
  'stale-invitation',
  // Del administrador (ADR 0031).
  'site-without-leader',
  'no-daily-code',
  'daily-summary',
  'unusual-corrections',
  'repeated-far-marks',
  'plan-limit',
] as const;
export type NoticeKind = (typeof NOTICE_KINDS)[number];

export const NOTICE_AUDIENCES: Record<NoticeKind, readonly Audience[]> = {
  'attendance-review': ['site'],
  justification: ['site'],
  // El líder autoriza las horas extra; RH cuida el tope legal de 9 dobles a la semana.
  'overtime-limit': ['site', 'hr'],
  'justification-dispute': ['hr'],
  'site-change': ['site'],
  'acting-leader': ['site'],
  // El trabajador se lo manda a su líder; RH responde por la constancia ante una inspección.
  'record-disagreement': ['site', 'hr'],
  'absence-streak': ['hr'],
  'payroll-close': ['hr'],
  'pending-consent': ['hr'],
  'stale-invitation': ['hr'],
  'site-without-leader': ['admin'],
  'no-daily-code': ['admin'],
  'daily-summary': ['admin'],
  'unusual-corrections': ['admin'],
  'repeated-far-marks': ['admin'],
  'plan-limit': ['admin'],
};

const isKind = (k: string): k is NoticeKind => (NOTICE_KINDS as readonly string[]).includes(k);
export const audiencesOf = (kind: string): readonly Audience[] =>
  isKind(kind) ? NOTICE_AUDIENCES[kind] : ['site'];

/** Los tipos de aviso que ve quien está en estas audiencias. */
export const kindsFor = (audiences: ReadonlySet<Audience>): NoticeKind[] =>
  NOTICE_KINDS.filter((k) => NOTICE_AUDIENCES[k].some((a) => audiences.has(a)));

export interface SiteAudience {
  name: string;
  companyId: string;
  businessId: string | null;
  site: Set<string>;
  hr: Set<string>;
  admin: Set<string>;
}

/** Quién recibe un aviso de este tipo en la sede, sin la persona de la que trata. */
export function recipientsOf(kind: string, a: SiteAudience, subjectId: string | null): Set<string> {
  const to = new Set<string>();
  for (const aud of audiencesOf(kind)) for (const u of a[aud]) to.add(u);
  if (subjectId) to.delete(subjectId);
  return to;
}

/** En qué audiencias está una persona en la sede. */
export function audiencesOfUser(a: SiteAudience, userId: string): Set<Audience> {
  const out = new Set<Audience>();
  for (const aud of ['site', 'hr', 'admin'] as const) if (a[aud].has(userId)) out.add(aud);
  return out;
}

interface AssignmentRow {
  userId: string;
  atSite: boolean;
  reads: boolean;
  arbiter: boolean;
  manager: boolean;
}

/**
 * Reparte a las personas con una asignación vigente que cubre la sede (en ella, su negocio o su compañía).
 * Cada asignación cuenta en un solo grupo, el primero que le toque:
 * - admin: con un rol que administra sedes (propietario, administrador de compañía o de negocio).
 * - hr: con un rol que decide disputas (Recursos Humanos), aunque esté asignado en la sede.
 * - site: en la sede, con un rol que ve la asistencia (líder, encargado).
 * Si la sede no tiene a nadie de Recursos Humanos, lo suyo le llega al administrador.
 */
export function splitAudience(rows: readonly AssignmentRow[]): Pick<SiteAudience, 'site' | 'hr' | 'admin'> {
  const site = new Set<string>();
  const hr = new Set<string>();
  const admin = new Set<string>();
  for (const r of rows) {
    if (r.manager) admin.add(r.userId);
    else if (r.arbiter) hr.add(r.userId);
    else if (r.atSite && r.reads) site.add(r.userId);
  }
  return { site, hr: hr.size > 0 ? hr : new Set(admin), admin };
}

/** Lee de Axeda (esquema auth) quién atiende una sede, con el pool de Better Auth. */
@Injectable()
export class NoticeAudience {
  constructor(@Inject(AUTH) private readonly auth: AuthService) {}

  async forSite(siteId: string, at: Date): Promise<SiteAudience | null> {
    const { rows: siteRows } = await this.auth.pool.query<{
      name: string;
      companyId: string;
      businessId: string | null;
    }>(`SELECT name, "companyId", "businessId" FROM "axedaSite" WHERE id = $1 AND "deletedAt" IS NULL`, [
      siteId,
    ]);
    const s = siteRows[0];
    if (!s) return null;
    const { rows } = await this.auth.pool.query<AssignmentRow>(
      `SELECT a."userId",
              a."scopeType" = 'site' AS "atSite",
              r.permissions ? $5 AS reads,
              r.permissions ? $6 AS arbiter,
              r.permissions ? $7 AS manager
         FROM "axedaAssignment" a
         JOIN "axedaRole" r ON r.id = a."roleId"
         JOIN "user" u ON u.id = a."userId"
        WHERE (a."expiresAt" IS NULL OR a."expiresAt" > $4)
          AND r.status = 'active' AND u.banned IS NOT TRUE
          AND ((a."scopeType" = 'site' AND a."scopeId" = $1)
            OR (a."scopeType" = 'business' AND a."scopeId" = $2)
            OR (a."scopeType" = 'company' AND a."scopeId" = $3))`,
      [
        siteId,
        s.businessId,
        s.companyId,
        at,
        PERMISSIONS.attendanceRead,
        PERMISSIONS.justificationArbitrate,
        PERMISSIONS.siteManage,
      ],
    );
    return { name: s.name, companyId: s.companyId, businessId: s.businessId, ...splitAudience(rows) };
  }
}
