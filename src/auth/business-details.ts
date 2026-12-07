import { z } from 'zod';

/*
 * Los datos de un negocio que Tempora guarda en el `metadata` de Axeda: una descripción, una clave interna y
 * a quién llamar. Axeda acepta cualquier objeto pequeño; Tempora solo deja guardar estos campos, ya limpios,
 * para que la pantalla del negocio y los reportes puedan confiar en ellos.
 */

/** Teléfono internacional, como lo guarda Axeda (+52 y 10 números para México). */
const E164 = /^\+[1-9]\d{7,14}$/;

/** Texto sin espacios al inicio ni al final (el frontend los quita; así no se guardan dos versiones). */
const text = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((value) => value.trim() === value, 'sin espacios al inicio ni al final');

export const businessDetailsSchema = z.strictObject({
  /** Qué es el negocio: "Planta de ensamble en el Bajío". */
  description: text(300).optional(),
  /** La clave con la que la compañía lo identifica en nómina o contabilidad: "MFG-01". */
  code: text(40).optional(),
  /** A quién llamar por este negocio. */
  contact: z
    .strictObject({
      name: text(120).optional(),
      phone: z.string().regex(E164, 'teléfono internacional, por ejemplo +523312345678').optional(),
      email: z
        .email()
        .max(254)
        .refine((value) => value === value.toLowerCase(), 'el correo va en minúsculas')
        .optional(),
    })
    .optional(),
});

export type BusinessDetails = z.infer<typeof businessDetailsSchema>;

/** Los campos que no pasan, con su ruta ("contact.email"); vacío si todo está bien. */
export function businessDetailsProblems(metadata: unknown): string[] {
  const result = businessDetailsSchema.safeParse(metadata);
  if (result.success) return [];
  const fields = result.error.issues.flatMap((issue) =>
    issue.code === 'unrecognized_keys'
      ? issue.keys.map((key) => [...issue.path, key].join('.'))
      : [issue.path.join('.') || '(metadata)'],
  );
  return [...new Set(fields)];
}
