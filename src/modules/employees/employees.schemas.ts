import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

const text = (max: number) => z.string().trim().min(1).max(max);

/** Un lugar donde una persona tiene un rol (compañía, negocio o sede de Axeda). */
const ScopeSchema = z.object({ type: z.enum(['company', 'business', 'site']), id: z.string() });

/** Una asignación vigente de Axeda, con el nombre del rol y del lugar para mostrarla sin otra consulta. */
export const EmployeeAssignmentSchema = z.object({
  id: z.string(),
  /** Clave del rol (solo informativa: la interfaz decide por permisos, no por el nombre del rol). */
  roleKey: z.string(),
  roleName: z.string(),
  scope: ScopeSchema,
  scopeName: z.string().nullable(),
  /** Una asignación con vencimiento (encargado) deja de valer sola. */
  expiresAt: z.iso.datetime().nullable(),
});

/** Datos de recursos humanos que guarda Tempora (el nombre, correo y teléfono viven en Axeda). */
export const EmployeeProfileSchema = z.object({
  department: z.string().nullable(),
  position: z.string().nullable(),
  photoUrl: z.string().nullable(),
  /** Sede base de la persona (id de Axeda). */
  siteId: z.string().nullable(),
  /** Número de la persona en el sistema de nómina (CONTPAQi o NOI; ADR 0032). */
  payrollCode: z.string().nullable(),
  updatedAt: z.iso.datetime(),
});

export const EmployeeSchema = z.object({
  userId: z.string(),
  name: z.string(),
  /** Null si solo entra por teléfono (Axeda le pone un correo de relleno). */
  email: z.string().nullable(),
  phoneNumber: z.string().nullable(),
  /** Bloqueada en Axeda: no puede entrar. */
  banned: z.boolean(),
  /** Ya confirmó su correo (sin sentido si solo entra por teléfono: ahí `email` es null). */
  emailVerified: z.boolean(),
  /** Ya confirmó su celular. */
  phoneNumberVerified: z.boolean(),
  /** Sus asignaciones vigentes dentro del lugar que se consulta. */
  assignments: z.array(EmployeeAssignmentSchema),
  /** Null mientras nadie capture sus datos de recursos humanos. */
  profile: EmployeeProfileSchema.nullable(),
});
export class EmployeeDto extends createZodDto(EmployeeSchema) {}

export const EmployeeListSchema = z.object({
  items: z.array(EmployeeSchema),
  total: z.number().int(),
  limit: z.number().int(),
  offset: z.number().int(),
});
export class EmployeeListDto extends createZodDto(EmployeeListSchema) {}

/** Cuántas personas hay en el lugar, en total y por situación (una persona puede contar en varias). */
export const EmployeeSummarySchema = z.object({
  total: z.number().int(),
  /** Pueden entrar. */
  active: z.number().int(),
  /** Con la cuenta bloqueada. */
  banned: z.number().int(),
  /** Pueden entrar pero aún no confirman su correo o su celular. */
  unverified: z.number().int(),
  /** Les falta algún dato laboral (departamento, puesto o sede base). */
  incompleteProfile: z.number().int(),
});
export class EmployeeSummaryDto extends createZodDto(EmployeeSummarySchema) {}

export const EmployeeListQuerySchema = z.object({
  /** Busca en nombre, correo y teléfono. */
  q: z.string().trim().max(100).optional(),
  /** Solo quienes tienen una asignación en esa sede (en una ruta de sede se ignora). */
  siteId: z.string().min(1).max(128).optional(),
  /** Solo quienes tienen ese rol (su clave: worker, leader…) en el lugar; con `siteId`, ese rol en esa sede. */
  role: z.string().min(1).max(64).optional(),
  /**
   * Solo quienes pueden entrar (`active`), tienen la cuenta bloqueada (`banned`) o pueden entrar pero aún no
   * confirman su correo o su celular (`unverified`).
   */
  status: z.enum(['active', 'banned', 'unverified']).optional(),
  /** `incomplete`: solo a quienes les falta algún dato laboral (departamento, puesto o sede base). */
  profile: z.enum(['incomplete']).optional(),
  /** `name`: A–Z (por defecto), `-name`: Z–A, `recent`: los últimos en registrarse primero. */
  sort: z.enum(['name', '-name', 'recent']).default('name'),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
export class EmployeeListQueryDto extends createZodDto(EmployeeListQuerySchema) {}

/**
 * Captura de los datos de recursos humanos. Lo que no se manda se queda igual; `null` lo borra.
 * La persona, su correo y su rol se administran en Axeda (invitaciones y asignaciones).
 */
export const EmployeeProfileInputSchema = z
  .object({
    department: text(80).nullable().optional(),
    position: text(80).nullable().optional(),
    photoUrl: z
      .url({ protocol: /^https$/ })
      .max(500)
      .nullable()
      .optional(),
    /** Sede base: una sede de la compañía que ya tenga ubicación en Tempora. */
    siteId: z.string().min(1).max(128).nullable().optional(),
    /** Número de empleado en CONTPAQi o NOI: letras, números, punto, guion o guion bajo; único en la compañía. */
    payrollCode: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9_.-]{1,20}$/, 'hasta 20 letras, números, punto o guion')
      .nullable()
      .optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Manda al menos un campo' });
export type EmployeeProfileInput = z.infer<typeof EmployeeProfileInputSchema>;
export class EmployeeProfileInputDto extends createZodDto(EmployeeProfileInputSchema) {}

export const EMPLOYEE_ERRORS = {
  /** La persona no tiene ninguna asignación en el lugar de la ruta. */
  notFound: 'TEMPORA_EMPLOYEE_NOT_FOUND',
  /** La sede base no es de la compañía o del negocio de la ruta. */
  siteNotInScope: 'TEMPORA_EMPLOYEE_SITE_NOT_IN_SCOPE',
  /** La sede existe en Axeda pero aún no tiene ubicación configurada en Tempora. */
  siteNotConfigured: 'TEMPORA_EMPLOYEE_SITE_NOT_CONFIGURED',
  /** Nadie se da de baja a sí mismo: otra persona con autoridad lo hace. */
  selfOffboard: 'TEMPORA_EMPLOYEE_SELF_OFFBOARD',
  /** Ninguna de sus asignaciones puede quitarlas quien consulta (política de roles, ADR 0010). */
  offboardForbidden: 'TEMPORA_GRANT_FORBIDDEN',
  /** Nadie se cambia el rol a sí mismo: otra persona con autoridad lo hace. */
  selfChangeRole: 'TEMPORA_EMPLOYEE_SELF_CHANGE_ROLE',
  /** El lugar nuevo no es de la compañía o el negocio de la ruta. */
  placeNotInScope: 'TEMPORA_EMPLOYEE_PLACE_NOT_IN_SCOPE',
  /** El rol nuevo no existe, está inactivo o no tiene sentido en ese lugar (p. ej. un administrador de negocio en una sede). */
  roleNotFitting: 'TEMPORA_EMPLOYEE_ROLE_NOT_FITTING',
  /** La persona ya tiene ese rol en ese lugar. */
  alreadyHasRole: 'TEMPORA_EMPLOYEE_ALREADY_HAS_ROLE',
  /** Quien lo cambia no puede quitar el rol actual u otorgar el nuevo (política de roles, ADR 0010). */
  changeRoleForbidden: 'TEMPORA_GRANT_FORBIDDEN',
  /** La persona no tiene un correo real al que mandar la confirmación (entra solo con celular). */
  noEmail: 'TEMPORA_EMPLOYEE_NO_EMAIL',
  /** Su correo ya está confirmado: no hay nada que reenviar. */
  emailAlreadyVerified: 'TEMPORA_EMPLOYEE_EMAIL_ALREADY_VERIFIED',
  /** Ya se le reenvió hace poco: se espera antes de mandar otro. */
  verificationTooSoon: 'TEMPORA_EMPLOYEE_VERIFICATION_TOO_SOON',
  /** Otra persona de la compañía ya tiene ese número de empleado en nómina (ADR 0032). */
  payrollCodeTaken: 'TEMPORA_PAYROLL_CODE_TAKEN',
} as const;

/** Baja de una persona del lugar: se le quitan sus roles ahí; sus datos y su asistencia se conservan. */
export const OffboardInputSchema = z.object({
  /** Por qué se da de baja (queda en la bitácora). */
  reason: text(500).optional(),
});
export class OffboardInputDto extends createZodDto(OffboardInputSchema) {}

export const OffboardResultSchema = z.object({
  userId: z.string(),
  /** Asignaciones que se quitaron. */
  revoked: z.array(EmployeeAssignmentSchema),
  /** Las que quien da de baja no puede quitar (por ejemplo, el rol de un administrador de más nivel). */
  skipped: z.array(EmployeeAssignmentSchema.extend({ reason: z.enum(['not-allowed', 'already-revoked']) })),
});
export class OffboardResultDto extends createZodDto(OffboardResultSchema) {}

/**
 * Cambio de rol: reemplaza una asignación de la persona por otra con un rol distinto en el mismo lugar
 * (p. ej. de trabajador a líder en su sede). Se manda el id de la asignación (viene en la ficha) y el id del
 * rol nuevo (viene de `assignable-roles`).
 */
export const ChangeRoleInputSchema = z.object({
  assignmentId: z.string().min(1).max(128),
  roleId: z.string().min(1).max(128),
  /**
   * El lugar del rol nuevo, si cambia (p. ej. de trabajador en una sede a RH en toda la compañía). Sin esto
   * se queda en el mismo lugar. Debe ser de la compañía o del negocio de la ruta.
   */
  scope: z
    .object({ type: z.enum(['company', 'business', 'site']), id: z.string().min(1).max(128) })
    .optional(),
  reason: text(500).optional(),
});
export type ChangeRoleInput = z.infer<typeof ChangeRoleInputSchema>;
export class ChangeRoleInputDto extends createZodDto(ChangeRoleInputSchema) {}

/** Reenvío del correo de confirmación: dice a dónde se mandó (el correo de la persona). */
export const ResendVerificationResultSchema = z.object({ userId: z.string(), email: z.string() });
export class ResendVerificationResultDto extends createZodDto(ResendVerificationResultSchema) {}
