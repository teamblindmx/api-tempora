/**
 * Catálogo de permisos de Tempora, por acción (no por rol). El código decide siempre por permiso;
 * el nombre de un rol nunca decide nada (ADR 0002, plan 0001 paso 4).
 */
export const PERMISSIONS = {
  siteRead: 'site:read',
  siteManage: 'site:manage',
  employeeRead: 'employee:read',
  employeeManage: 'employee:manage',
  /** Ver registros de asistencia de otros (datos de nómina). */
  attendanceRead: 'attendance:read',
  /** Marcar la propia entrada y salida. */
  attendanceMark: 'attendance:mark',
  /** Marcar por otro, con comentario obligatorio. */
  attendanceMarkManual: 'attendance:mark-manual',
  attendanceCorrect: 'attendance:correct',
  dailyCodeShow: 'daily-code:show',
  overtimeAuthorize: 'overtime:authorize',
  justificationWrite: 'justification:write',
  justificationResolve: 'justification:resolve',
  holidayManage: 'holiday:manage',
  /** Ajustes de nómina de la compañía, como el inicio de la semana (ADR 0018). */
  settingsManage: 'settings:manage',
  /** Marcar a alguien "en comisión" (regla 11, ADR 0018). */
  commissionAssign: 'commission:assign',
  /** Recursos Humanos decide las justificaciones en disputa (regla 12, ADR 0019). */
  justificationArbitrate: 'justification:arbitrate',
  /** Designar o revocar al encargado de una sede (ADR 0019). */
  actingLeaderDesignate: 'acting-leader:designate',
  /** Crear cuadrillas, sus días de descanso y quién está en cada una (regla 16, ADR 0020). */
  crewManage: 'crew:manage',
  reportExport: 'report:export',
  auditRead: 'audit:read',
} as const;

export type Permission = (typeof PERMISSIONS)[keyof typeof PERMISSIONS];
export const PERMISSION_CATALOG: readonly Permission[] = Object.values(PERMISSIONS);

/**
 * Permisos con datos de los clientes (asistencia, nómina, personas). Solo cuentan si se conceden en
 * la compañía o el negocio: un permiso global (el dueño de la plataforma, con "*") no da acceso.
 * Así el dueño de la plataforma no ve datos de nómina (ADR 0002).
 */
export const TENANT_DATA_PERMISSIONS: ReadonlySet<Permission> = new Set([
  PERMISSIONS.employeeRead,
  PERMISSIONS.employeeManage,
  PERMISSIONS.attendanceRead,
  PERMISSIONS.attendanceMark,
  PERMISSIONS.attendanceMarkManual,
  PERMISSIONS.attendanceCorrect,
  PERMISSIONS.dailyCodeShow,
  PERMISSIONS.overtimeAuthorize,
  PERMISSIONS.justificationWrite,
  PERMISSIONS.justificationResolve,
  PERMISSIONS.commissionAssign,
  PERMISSIONS.justificationArbitrate,
  PERMISSIONS.actingLeaderDesignate,
  PERMISSIONS.crewManage,
  PERMISSIONS.reportExport,
  PERMISSIONS.auditRead,
]);

const P = PERMISSIONS;
const leader = [
  P.attendanceMark,
  P.siteRead,
  P.employeeRead,
  P.attendanceRead,
  P.attendanceMarkManual,
  P.attendanceCorrect,
  P.dailyCodeShow,
  P.overtimeAuthorize,
  P.justificationWrite,
  // Aprueba o rechaza las justificaciones de su sede (regla 12, versión simple; ADR 0014).
  P.justificationResolve,
  // Marca comisiones en su sede (regla 11); el encargado no (ADR 0018).
  P.commissionAssign,
  // Designa al encargado de su sede, con las reglas de ADR 0019 (el encargado no designa a otro).
  P.actingLeaderDesignate,
  // Arma las cuadrillas de su sede y sus descansos (regla 16, ADR 0020).
  P.crewManage,
];

/**
 * Roles gestionados en código; Axeda los sincroniza al arrancar. Son globales en Axeda y se asignan
 * en un alcance (compañía o negocio; sede cuando llegue alpha.2). El dueño de la plataforma es el
 * administrador global de Axeda (`npm run bootstrap:admin`), no un rol de aquí.
 *
 * El líder invita y asigna en su sede (alta de empleados y encargado). Axeda solo exige que quien
 * otorga cubra los permisos del rol, así que un líder podría otorgar el rol de líder: lo impide
 * GRANT_POLICY (src/auth/grant-policy.ts) antes de que la petición llegue a Axeda.
 */
export const ROLES = {
  'company-admin': {
    name: 'Administrador de compañía',
    permissions: [
      ...PERMISSION_CATALOG,
      'axeda:company:manage',
      'axeda:business:manage',
      'axeda:assignment:manage',
      'axeda:invitation:manage',
      'axeda:audit:read',
    ],
  },
  'business-admin': {
    name: 'Administrador de negocio',
    permissions: [
      ...PERMISSION_CATALOG.filter((p) => p !== P.holidayManage && p !== P.settingsManage),
      'axeda:assignment:manage',
      'axeda:invitation:manage',
    ],
  },
  leader: {
    name: 'Líder',
    permissions: [...leader, 'axeda:assignment:manage', 'axeda:invitation:manage'],
  },
  hr: {
    name: 'Recursos Humanos',
    description: 'Decide las justificaciones en disputa (regla 12, ADR 0019)',
    permissions: [P.siteRead, P.employeeRead, P.attendanceRead, P.justificationArbitrate, P.reportExport],
  },
  worker: { name: 'Trabajador', permissions: [P.attendanceMark, P.justificationWrite] },
  'acting-leader': {
    name: 'Encargado',
    description: 'Permisos prestados del líder, con vencimiento (ADR 0007)',
    permissions: [P.attendanceRead, P.attendanceMarkManual, P.dailyCodeShow],
  },
} as const satisfies Record<string, { name: string; description?: string; permissions: readonly string[] }>;

export type RoleKey = keyof typeof ROLES;

/** Nivel mínimo de quien otorga, en el lugar donde se otorga, para cada rol. */
export type GrantLevel = 'site' | 'business' | 'company' | 'global';

/**
 * Quién puede otorgar cada rol, además de lo que exige Axeda (tener el permiso y cubrir el rol).
 * Un líder (autoridad de sede) solo otorga trabajador y encargado; un administrador de negocio,
 * hasta líder y administrador de negocio; un administrador de compañía, cualquiera.
 */
export const GRANT_POLICY: Record<RoleKey, GrantLevel> = {
  worker: 'site',
  'acting-leader': 'site',
  leader: 'business',
  hr: 'business',
  'business-admin': 'business',
  'company-admin': 'company',
};
