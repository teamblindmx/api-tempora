# ADR 0033: Jerarquía de roles: compañía, negocio y sede

- Estado: aceptada
- Fecha: 2026-12-14
- Deciders: Noel
- Reemplaza en parte: ADR 0010 (tabla de `GRANT_POLICY`)

## Contexto

Los roles tenían un administrador de compañía además del propietario, el administrador de negocio podía
nombrar a otro administrador de negocio, RH y el administrador de negocio se podían dar en toda la compañía,
y un negocio o una sede se creaban sin responsable (Axeda no lo pide). Noel definió la jerarquía:

| Nivel    | Rol                                  | Quién lo nombra o lo cambia                   | Ve                |
| -------- | ------------------------------------ | --------------------------------------------- | ----------------- |
| Compañía | Propietario (crea la cuenta, Stripe) | Solo la plataforma (alta o transferencia)     | Todo              |
| Negocio  | Administrador (obligatorio)          | El propietario                                | Solo su negocio   |
| Negocio  | RH (opcional)                        | El propietario                                | Solo su negocio   |
| Sede     | Líder (obligatorio)                  | El administrador del negocio o el propietario | Solo su sede      |
| Sede     | Trabajador, encargado                | El líder, o cualquiera más arriba             | Su propia jornada |

Regla general: solo un rol más alto nombra, cambia o quita a uno más bajo.

## Decisión

- Se quita el rol `company-admin`. En la compañía solo existe `owner`.
- `ROLE_PLACES` (src/auth/permissions.ts) dice en qué lugar vive cada rol: administrador y RH en un negocio,
  líder, trabajador y encargado en una sede. El gancho de Better Auth rechaza invitar o asignar un rol fuera
  de su lugar (`400 TEMPORA_ROLE_PLACE`), igual que el cambio de rol y los roles asignables.
- `GRANT_POLICY`: `business-admin` y `hr` exigen nivel de compañía (el propietario); `leader`, nivel de
  negocio; `worker` y `acting-leader`, nivel de sede. El administrador de negocio ya no nombra a otro igual.
- Un negocio nace con su administrador y una sede con su líder, en Tempora:
  - `POST /companies/:companyId/businesses` `{ name, metadata?, adminUserId, hrUserId? }`
  - `POST /businesses/:businessId/sites` `{ name, leaderUserId }`

  La persona elegida es quien crea o alguien con un rol vigente en la compañía (para el negocio) o en el
  negocio (para la sede). Si otorgar falla, se borra lo creado. `POST /api/auth/axeda/business/create` y
  `.../site/create` responden `403 TEMPORA_CREATE_IN_TEMPORA`. Renombrar, desactivar, borrar y restaurar
  siguen en Axeda.

- Cambiar al responsable deja uno solo:
  - `PUT /businesses/:businessId/admin` `{ userId, reason? }` (propietario)
  - `PUT /businesses/:businessId/hr` `{ userId | null, reason? }` (propietario; `null` lo quita)
  - `PUT /sites/:siteId/leader` `{ userId, reason? }` (administrador del negocio o propietario). El líder
    anterior se queda como trabajador de la sede, salvo que ya la vea desde el negocio o la compañía.
  - `GET /businesses/:businessId/heads` y `GET /sites/:siteId/heads` dicen quiénes son.
- Nadie deja un negocio sin administrador ni una sede sin líder: `assignment/revoke`, la baja y el cambio de
  rol responden `409 TEMPORA_PLACE_NEEDS_HEAD` con `details: { type, id }`. Primero se nombra a otro.
- Transferir la propiedad desde GestorGlobal: los candidatos son el propietario y los administradores de
  negocio de la compañía. El anterior propietario deja la compañía (conserva lo que tenga en negocios o sedes).

## Consecuencias

- Hay que reiniciar la base (los datos son de prueba): las asignaciones `company-admin` dejan de existir.
- No se exige que una persona administre un solo negocio o lidere una sede sola; si se quiere, es una regla
  más en `StructureService`.
- Pruebas: `test/estructura.e2e-spec.ts`, `test/roles.e2e-spec.ts`, `src/auth/permissions.spec.ts`.
