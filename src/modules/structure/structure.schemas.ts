import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

const Id = z.string().trim().min(1).max(100);
const Name = z.string().trim().min(1).max(120);
/** Minúsculas, números y guiones. Si no se manda, sale del nombre. */
const Slug = z
  .string()
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/)
  .max(63);
const Reason = z.string().trim().min(1).max(500);

export const NewBusinessSchema = z.object({
  name: Name,
  slug: Slug.optional(),
  /** Descripción, clave y contacto del negocio (los valida la misma regla que al editarlo). */
  metadata: z.record(z.string(), z.unknown()).optional(),
  /** Quien administra el negocio: obligatorio. Puede ser quien lo crea (ADR 0033). */
  adminUserId: Id,
  /** Recursos Humanos del negocio: opcional. */
  hrUserId: Id.optional(),
});
export class NewBusinessDto extends createZodDto(NewBusinessSchema) {}
export type NewBusinessInput = z.infer<typeof NewBusinessSchema>;

export const NewSiteSchema = z.object({
  name: Name,
  slug: Slug.optional(),
  /** Quien lidera la sede: obligatorio. Puede ser quien la crea (ADR 0033). */
  leaderUserId: Id,
});
export class NewSiteDto extends createZodDto(NewSiteSchema) {}
export type NewSiteInput = z.infer<typeof NewSiteSchema>;

export const SetHeadSchema = z.object({ userId: Id, reason: Reason.optional() });
export class SetHeadDto extends createZodDto(SetHeadSchema) {}

/** `userId: null` quita a RH del negocio (es opcional). */
export const SetHrSchema = z.object({ userId: Id.nullable(), reason: Reason.optional() });
export class SetHrDto extends createZodDto(SetHrSchema) {}

const PersonSchema = z.object({ userId: z.string(), name: z.string() });

export const BusinessCreatedSchema = z.object({
  id: z.string(),
  name: z.string(),
  status: z.enum(['active', 'inactive']),
  admins: z.array(PersonSchema),
  hr: z.array(PersonSchema),
});
export class BusinessCreatedDto extends createZodDto(BusinessCreatedSchema) {}

export const SiteCreatedSchema = z.object({
  id: z.string(),
  name: z.string(),
  businessId: z.string(),
  leaders: z.array(PersonSchema),
});
export class SiteCreatedDto extends createZodDto(SiteCreatedSchema) {}

export const BusinessHeadsSchema = z.object({ admins: z.array(PersonSchema), hr: z.array(PersonSchema) });
export class BusinessHeadsDto extends createZodDto(BusinessHeadsSchema) {}

export const SiteHeadsSchema = z.object({ leaders: z.array(PersonSchema) });
export class SiteHeadsDto extends createZodDto(SiteHeadsSchema) {}

export const STRUCTURE_ERRORS = {
  forbidden: 'TEMPORA_GRANT_FORBIDDEN',
  /** La persona elegida no es de la compañía (o del negocio), está bloqueada o no existe. */
  personNotHere: 'TEMPORA_PERSON_NOT_HERE',
  slugTaken: 'TEMPORA_SLUG_TAKEN',
  notFound: 'TEMPORA_NOT_FOUND',
} as const;
