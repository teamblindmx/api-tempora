# ADR 0018: Administración, personas y acceso: fases para el gestor

- Estado: propuesta
- Fecha: 2026-12-05

## Contexto

El frontend ya tiene el acceso (correo y contraseña, teléfono) y el marco del gestor con sus módulos
(Inicio, Asistencia, Equipo, Invitaciones, Sedes, Festivos, Reportes, Bitácora, Compañía, Compañías), pero
la mayoría son marcadores. La API traía la jornada completa y dejaba lo demás a Axeda, con huecos que
se notan al construir el gestor:

- El administrador de compañía no podía crear sedes (le faltaba `axeda:site:manage`).
- Recuperar la contraseña daba `RESET_PASSWORD_DISABLED` (no se mandaba el correo).
- Sin CORS, el frontend solo podía vivir en el mismo origen que la API.
- No había forma de ver a las personas con su rol ni de capturar departamento y puesto
  (`employee_profile` existía, pero ninguna ruta lo escribía y `GET /employees` devolvía filas crudas).

El envío de códigos por teléfono pasará de SMS a WhatsApp cuando Meta apruebe la cuenta; mientras tanto
se sigue con SMS (Twilio) o consola, detrás de la misma interfaz `SmsSender`.

## Decisión

Se trabaja por fases. Compañías, negocios, usuarios, roles, invitaciones y asignaciones **siguen en
Axeda** y el frontend las llama con su cliente (`/api/auth/axeda/...`); Tempora no las envuelve, para
no mantener dos APIs de lo mismo contra una dependencia alfa. Tempora agrega lo que Axeda no sabe:
datos de recursos humanos, lecturas que unen Axeda con Tempora, y reglas de la jornada.

| Fase | Qué                                                                                                                                                                                                                                    | Estado                             |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| 0    | Base: registro con verificación por correo, acceso con correo o teléfono, sesión por cookie, invitaciones, roles y permisos, política de otorgamiento (ADR 0010), jornada completa, geolocalización por radio, bitácora, imagen Docker | Hecha                              |
| 1    | Acceso y administración: recuperar contraseña por correo, CORS con credenciales, administradores crean y editan sedes                                                                                                                  | Hecha (esta rama)                  |
| 2    | Personas: lista y detalle por compañía, negocio y sede; captura de departamento, puesto, foto y sede base, con auditoría                                                                                                               | Hecha (esta rama)                  |
| 3    | Estructura y panel del gestor: ver abajo                                                                                                                                                                                               | Pendiente                          |
| 4    | WhatsApp como canal de códigos e invitaciones; geolocalización con precisión                                                                                                                                                           | Pendiente (WhatsApp espera a Meta) |
| 5    | Antes de producción: CI, contadores de intentos en la base, restauración probada                                                                                                                                                       | Pendiente                          |

### Fase 1: lo que cambia

- `Mailer.sendPasswordResetEmail` y `emailAndPassword.sendResetPassword` en Better Auth. El enlace
  lleva a `redirectTo` (solo orígenes de confianza) con `?token=`; vence en una hora, sirve una vez,
  revoca las sesiones y no revela si el correo existe.
- `corsMiddleware`: `Access-Control-Allow-Origin` con el origen exacto y credenciales **solo** para
  `TRUSTED_ORIGINS` y `BETTER_AUTH_URL`; contesta el preflight. Nunca `*`. La defensa CSRF de
  `PermissionGuard` sigue igual.
- `company-admin` y `business-admin` reciben `axeda:site:manage`. El líder **no** recibe `site:manage`:
  la ubicación, el radio y el horario de una sede son lo que da validez al registro, y los cambia un
  administrador. (El comentario anterior decía lo contrario y estaba mal.)

### Fase 2: lo que cambia

Rutas por compañía, negocio y sede (el permiso se comprueba en cada una; el líder solo lee la suya):

- `GET .../employees?q=&siteId=&limit=&offset=` y `GET .../employees/:userId` (`employee:read`).
- `PUT .../employees/:userId` (`employee:manage`, compañía y negocio): `department`, `position`,
  `photoUrl` (https) y `siteId`. Lo que no se manda se queda igual; `null` lo borra.
- Una persona "es del lugar" si tiene una asignación vigente ahí; si no, 404 (igual que si no existe).
- Alta y baja siguen en Axeda: invitar (`invitation/create`) y quitar acceso (`assignment/revoke`).
  La asistencia ya registrada nunca se borra.

### Fase 3: qué falta y cómo

1. **Lista de sedes del gestor**: hoy `GET /companies/:id/sites` solo trae las que ya tienen ubicación y no
   dice el nombre. Debe traer todas las de Axeda con `name`, `status` y `configured`.
2. **Roles asignables**: `GET .../assignable-roles`, filtrado por `GRANT_POLICY`, para que el formulario
   de invitaciones solo ofrezca lo que quien invita puede otorgar.
3. **Bitácora**: filtros (acción, tipo, persona, fechas), paginación por cursor y nombre de quien actuó.
4. **Inicio y Asistencia del gestor**: resumen del día y jornadas por revisar de varias sedes a la vez
   (hoy el panel es por sede).
5. **Baja de una persona** en un solo paso: revoca sus asignaciones del lugar y lo audita.
6. **Catálogo de puestos** solo si Recursos Humanos pide puestos controlados; hoy es texto libre.

### Fase 4: qué falta y cómo

- WhatsApp (Meta Cloud API) se agrega como primer canal en `src/auth/sms/from-config.ts` y Twilio queda de
  respaldo con `withFallback`. No cambia nada más.
- Geolocalización: hoy la distancia (haversine) decide "dentro" o "por revisar" y **nunca rechaza**; la
  precisión que reporta el teléfono (`accuracyM`) solo se guarda. Falta decidir con producto si una
  precisión peor que el radio debe marcar la jornada "por revisar" (`entry:low-accuracy`) y si se
  descarta una lectura vieja. No se cambia sin esa decisión: altera qué jornadas piden revisión.

### Fase 5: antes de producción

Corregir la sangría del job `image` del CI (el flujo no era YAML válido), mover los contadores de
intentos a la base para poder correr más de una instancia, probar una restauración de respaldo, y
actualizar el estado de los ADR 0012, 0013, 0015 y 0016.

## Consecuencias

- El frontend usa Axeda para estructura y personas y Tempora para sus datos; ambos con la misma cookie.
- Las pruebas e2e (`test/access.e2e-spec.ts`, `test/employees.e2e-spec.ts`) cubren el aislamiento entre
  compañías y negocios, el alcance por rol y la bitácora de cada cambio.
- `GET .../employees` cambia de forma (antes un arreglo de filas, ahora `{ items, total, limit, offset }`).
  Nadie lo usaba todavía.
