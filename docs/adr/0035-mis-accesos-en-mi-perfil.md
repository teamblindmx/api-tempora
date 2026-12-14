# ADR 0035: Mis accesos en Mi perfil

- Estado: aceptada
- Fecha: 2026-12-13

## Contexto

Dan pidió que Mi perfil muestre el rol de la cuenta y en qué compañías, negocios y sedes está. `/axeda/me`
solo trae ids, y para sacar los nombres hace falta leer la compañía o el negocio, cosa que un trabajador o
un líder no puede hacer.

## Decisión

- Una ruta propia, `GET /api/auth/tempora/my-access`, con sesión. Devuelve
  `{ items: [{ id, role, scope, company, business, site, expiresAt, groups }] }`.
- Solo lee las asignaciones de la sesión: el id sale de la sesión, nunca de la petición.
- Solo asignaciones vigentes, con rol activo y lugar no borrado. Una sede trae su negocio (si tiene) y su
  compañía; un negocio, su compañía; una asignación global, ningún lugar.
- `groups` dice qué abarca el acceso, para la hoja que se abre al tocarlo: en una compañía, cada negocio
  con sus sedes, y en un grupo con `id: null` las sedes sin negocio; en un negocio, ese negocio con sus
  sedes; en una sede o global, nada. Sin borrados y en orden por nombre.
- El nombre del rol sale de `ROLES` (`super-admin` se muestra como "Dueño de la plataforma").
- Tope de 100 asignaciones: una persona tiene pocas, el tope solo evita una respuesta sin fin.

## Consecuencias

- Archivos: `src/auth/my-access-plugin.ts` y su registro en `auth.ts`.
- Pruebas: `test/mis-accesos.e2e-spec.ts`.
