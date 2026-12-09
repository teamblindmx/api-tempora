# Tempora API

API de Tempora, el registro electrónico de jornada laboral (Ley Federal del Trabajo, obligatorio desde
el 1 de enero de 2027). NestJS 12 sobre Express 5, PostgreSQL 16, Prisma 7, Better Auth y Axeda.

## Levantarlo en local

Requisitos: Node 22.12 o más y Docker (o un PostgreSQL 16/18 propio).

El contrato de GestorGlobal (`@teamblindmx/gestor-global-contrato`) es privado y viene de GitHub
Packages: necesitas acceso a la organización **teamblindmx** y un token clásico de GitHub con
`read:packages` en la variable `NODE_AUTH_TOKEN` (en PowerShell, `setx NODE_AUTH_TOKEN "ghp_..."` y abre
otra terminal). El `.npmrc` ya lo lee de ahí. Sin él, `npm install` da `E401`.

```bash
docker compose up -d          # PostgreSQL con los roles y la base "tempora"
cp .env.example .env          # y pon un BETTER_AUTH_SECRET: openssl rand -base64 48
npm install                   # también genera el cliente de Prisma
npm run db:migrate            # migraciones de Prisma (app) y de Better Auth/Axeda (auth)
npm run start:dev
```

- API: <http://localhost:3000> · documentación OpenAPI: <http://localhost:3000/docs>
- Autenticación (Better Auth y endpoints de Axeda): `/api/auth/...`
- Los correos (verificación, invitaciones) y los SMS (códigos, invitaciones) se imprimen en la consola
  en desarrollo.
- Datos para trabajar el frontend: `npm run dev:seed` crea la compañía `acme-dev` con dos sedes y una cuenta por rol
  (`owner`, `admin`, `negocio`, `rh`, `lider`, `trabajador`, `trabajador2` @dev.tempora.test; la contraseña está en
  `src/cli/dev-seed.ts`). Se puede repetir y se niega a correr en producción.
- Primer dueño de la plataforma: regístrate y luego `npm run bootstrap:admin -- tu@correo.com`.

Sin Docker: corre `docker/postgres/01-roles.sql` y `02-database.sql` con `psql` como superusuario.

## Comandos

| Comando                                                 | Qué hace                                                                      |
| ------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `npm run start:dev`                                     | API con recarga                                                               |
| `npm run build` / `npm run start:prod`                  | Compila a `dist/` y la corre                                                  |
| `npm test`                                              | Pruebas unitarias (sin base de datos)                                         |
| `npm run test:e2e`                                      | Pruebas contra PostgreSQL real: crea una base temporal y la borra al terminar |
| `npm run lint` / `npm run typecheck` / `npm run format` | oxlint, tipos y Prettier                                                      |
| `npm run db:migrate:dev -- --name x --create-only`      | Nueva migración de Prisma                                                     |
| `npm run db:migrate`                                    | Aplica migraciones de app y auth                                              |
| `npm run dev:seed`                                      | Datos de desarrollo: compañía, dos sedes y una cuenta por rol (ver abajo)     |
| `npm run pilot:setup -- piloto.json`                    | Da de alta la compañía, sede y personas del piloto (ver abajo)                |
| `docker build -t tempora-api .`                         | Imagen de producción (ver `docs/runbooks/produccion.md`)                      |

## Cómo está armado

```
src/
  config/            Variables de entorno validadas con Zod. Si falta una, no arranca.
  auth/              Better Auth + Axeda, catálogo de permisos y roles, PermissionGuard.
  database/          Prisma 7 y TenantDb (transacción con la compañía de la petición para RLS).
  tenancy/           Contexto por petición (nestjs-cls): quién y en qué compañía.
  platform/          GestorGlobal (ADR 0022): contrato firmado, foto de derechos, "Mi suscripción".
  modules/
    sites/           Datos de Tempora de cada sede de Axeda: ubicación y radio.
    employees/       Personas de una compañía, negocio o sede (Axeda) con sus datos de recursos humanos.
    audit/           Auditoría de solo inserción.
    privacy/         Aceptación del aviso de privacidad y el guard que bloquea la jornada sin ella.
    attendance/      Jornada. rules/ son funciones puras, sin Nest ni base de datos.
prisma/              Esquema y migraciones (las de RLS se escriben a mano).
docker/postgres/     Roles y base para desarrollo y CI.
test/                Pruebas de aislamiento contra PostgreSQL.
docs/adr/            Decisiones (0009 a 0023). El 0023 tiene las fases del gestor.
```

Compañías, negocios, sedes y usuarios viven en Axeda (esquema `auth`); el frontend los administra con
los endpoints de Axeda (`/api/auth/axeda/...`). Tempora guarda sus identificadores como texto, sin
claves foráneas entre esquemas. Una sede se crea en Axeda (`/axeda/site/create`) y luego se le pone
ubicación y radio con `PUT /api/v1/sites/:siteId`.

### Rutas, errores y peticiones

- **Prefijo.** Las rutas de Tempora cuelgan de `/api/v1` (`GET /api/v1/sites/:siteId`). Por eso las que se
  citan en este documento sin el prefijo (`/sites/...`, `/companies/...`) se piden con él. Better Auth y
  Axeda siguen en `/api/auth`, así que un proxy solo reenvía `/api`. Fuera del prefijo quedan `/health`
  (lo consulta el balanceador) y `/internal/gg/v1` (contrato fijo de GestorGlobal, ADR 0022).
- **Errores.** Toda respuesta de error es `application/problem+json` (RFC 9457) con `type`, `title`,
  `status`, `detail`, un `code` estable (`TEMPORA_*`), `message` (igual que `detail`, para quien ya lo
  lee), `requestId` y, si falla la validación, `errors` por campo. Un 5xx nunca muestra detalles internos.
- **`X-Request-Id`.** Cada respuesta lo trae (el que mande un proxy, si es seguro, o uno nuevo) y queda en
  el `requestId` del error: sirve para encontrar la petición en los registros.
- **Cuerpos.** Hasta 100 kB, también en `/api/auth` (413 si es más grande; 411 si no declara su tamaño).
- **Listas acotadas.** Las colas de revisión, justificaciones y disputas devuelven hasta 500 filas y
  `hasMore: true` si hay más (acota con `from`, `to` o `status`). Una exportación de más de 100 000
  jornadas da 422 `TEMPORA_EXPORT_TOO_LARGE` en lugar de un archivo incompleto.

### Base de datos: tres roles

| Rol             | Para qué                                                            |
| --------------- | ------------------------------------------------------------------- |
| `tempora_owner` | Dueño del esquema `app`. Solo migraciones de Prisma.                |
| `tempora_app`   | El que usa la API para `app`. No es dueño de nada y no salta RLS.   |
| `tempora_auth`  | Dueño del esquema `auth` (Better Auth y Axeda). Sin acceso a `app`. |

### Aislamiento por compañía (dos capas)

1. **RLS de PostgreSQL** en cada tabla de `app`: `ENABLE` y `FORCE`, con una política `USING` y
   `WITH CHECK` sobre `company_id = app.current_company_id()`. Sin compañía fijada no se ve ni se
   escribe nada.
2. **Repositorios** que también filtran por `companyId`. Los controladores nunca usan Prisma.

La compañía sale de la ruta (`/companies/:companyId/...` o, en rutas de sede, `/sites/:siteId/...`, cuya
compañía y negocio se leen de Axeda), la valida `PermissionGuard` y se guarda en el contexto de la petición. `TenantDb.run(tx => ...)` abre una transacción con
`set_config('app.company_id', ..., true)`, que vale solo para esa transacción.

**Al agregar una tabla** en `app`: columna `company_id`, `ENABLE` + `FORCE ROW LEVEL SECURITY`, política
y `GRANT` a `tempora_app` en la migración, y FK compuestas `(id, company_id)` si referencia otra tabla
de negocio (las FK no pasan por RLS). La prueba de catálogo en `test/rls.e2e-spec.ts` falla si falta algo.

### Permisos y roles

El código decide siempre por permiso, nunca por el nombre de un rol (`src/auth/permissions.ts`).
Cada ruta declara `@RequirePermission(permiso, { company: 'companyId' })` (o `{ site: 'siteId' }`,
`{ business: ... }`) o `@Public()`; lo demás se niega. Una asignación de compañía vale en sus negocios y
sedes; una de sede, solo en esa sede. Roles: administrador de compañía, administrador de negocio, líder, Recursos Humanos, trabajador y encargado. El
dueño de la plataforma es el administrador global de Axeda y **no** recibe permisos de datos de clientes
(asistencia, empleados, auditoría): esos solo cuentan si se conceden en la compañía o el negocio.

### Quién otorga qué

Axeda deja otorgar un rol a quien tenga el permiso de gestión en ese lugar y cubra los permisos del rol.
Eso permitiría a un líder nombrar a otro líder. Tempora lo cierra con un hook de Better Auth que revisa
`/axeda/assignment/create`, `/axeda/assignment/revoke` y `/axeda/invitation/create` antes de que lleguen
a Axeda (`GRANT_POLICY` en `src/auth/permissions.ts`): un líder (autoridad de sede) solo otorga o quita
trabajador y encargado; un administrador de negocio, hasta líder y administrador de negocio; uno de
compañía, cualquiera. Responde 403 con `code: TEMPORA_GRANT_FORBIDDEN`. El encargado no se otorga por
esas rutas (403 `TEMPORA_ACTING_LEADER_ROUTE`): se designa en `/sites/:siteId/acting-leaders` (ADR 0019).

### Teléfono e invitaciones

- Acceso por teléfono con el plugin `phoneNumber` de Better Auth y el preset de Axeda: código de 6
  dígitos, 5 minutos, 3 intentos, solo E.164 y tope de envíos por número. Quien entra solo con teléfono
  recibe un correo de relleno (`@phone.invalid`); no lo uses como identificador.
- Invitaciones por correo o teléfono, con enlace `APP_URL/invitacion?token=...`. El frontend acepta con
  `POST /api/auth/axeda/invitation/accept`.
- Los envíos pasan por `Mailer` y `PhoneSender` (`src/auth/messaging.ts`). Los mensajes al teléfono
  salen por WhatsApp con `WHATSAPP_PROVIDER=meta` y por SMS (Twilio) con `SMS_PROVIDER=twilio`, cada
  uno respaldo del otro (ADR 0011 y 0021); en desarrollo, `console` los imprime.

### SMS con Twilio

1. En la consola de Twilio copia el Account SID (`AC...`). Para producción crea una API key (`SK...`) y
   usa su secreto como `TWILIO_AUTH_TOKEN`; en desarrollo basta el Auth Token de la cuenta.
2. Pon el remitente: un número de Twilio en `TWILIO_FROM` (E.164) o un Messaging Service en
   `TWILIO_MESSAGING_SERVICE_SID` (`MG...`), que conviene para México por el registro de remitentes.
3. En `.env`: `SMS_PROVIDER=twilio` y esas variables. Si falta alguna, la API no arranca y dice cuál.

Para probar sin gastar, usa las credenciales de prueba de Twilio con `TWILIO_FROM=+15005550006`.
Los registros guardan el canal y el código de error de Twilio, nunca el texto ni el código de acceso.

`routed` (`src/auth/sms/fallback.ts`) prueba los canales en orden: todo (código de acceso, código de
contraseña nueva e invitación) va primero por WhatsApp y el SMS queda de respaldo (ADR 0024). Con
`INVITATION_PHONE_CHANNEL=sms` la invitación vuelve a salir primero por SMS.

### WhatsApp con Meta (ADR 0021)

1. En Meta Business: verifica el negocio, agrega el número a WhatsApp Business y crea un usuario del
   sistema con permiso `whatsapp_business_messaging`. Su token va en `WHATSAPP_ACCESS_TOKEN` y el id del
   número (no el número) en `WHATSAPP_PHONE_NUMBER_ID`.
2. Crea y espera la aprobación de dos plantillas en español (`es_MX`):
   - `tempora_codigo`: categoría **Autenticación**, botón "copiar código". Sirve para entrar y para crear
     una contraseña nueva (Meta fija el texto de estas plantillas).
   - `tempora_invitacion`: categoría **Utilidad**, texto como "Te invitaron a registrar tu jornada en
     Tempora. Toca el botón para crear tu acceso." y un botón de enlace dinámico con la URL
     `APP_URL/invitacion?token={{1}}` (con tu `APP_URL`).
3. En `.env`: `WHATSAPP_PROVIDER=meta` y esas variables. Si falta alguna, la API no arranca y dice cuál.

Si el código no llega por WhatsApp, el frontend lo pide otra vez por SMS con
`POST /api/auth/phone-number/send-otp?channel=sms`.

### Correo con Resend (ADR 0017)

`MAIL_PROVIDER=console` (desarrollo) imprime los correos; `MAIL_PROVIDER=resend` los manda con la API
de Resend (`RESEND_API_KEY`, `MAIL_FROM` con un dominio verificado, `MAIL_REPLY_TO` opcional). En
producción la API no arranca con `console`. Dos correos, en texto y HTML sencillo, solo con el enlace:
verificación de cuenta e invitación (`src/auth/mail/`). A los correos de relleno de quien entra por
teléfono (`@phone.invalid`) no se manda nada.

### Acceso: registro, entrada y recuperar la contraseña (ADR 0023)

Todo es de Better Auth bajo `/api/auth` (el frontend usa su cliente):

| Qué                         | Ruta                                                                             |
| --------------------------- | -------------------------------------------------------------------------------- |
| Registrarse con correo      | `POST /api/auth/sign-up/email` `{ email, password, name }`                       |
| Entrar con correo           | `POST /api/auth/sign-in/email` `{ email, password }`                             |
| Entrar con teléfono         | `POST /api/auth/phone-number/send-otp` y `.../verify`                            |
| Recuperar la contraseña     | `POST /api/auth/request-password-reset` `{ email, redirectTo }`                  |
| Guardar la contraseña nueva | `POST /api/auth/reset-password` `{ newPassword, token }`                         |
| Recuperar por WhatsApp      | `POST /api/auth/phone-number/request-password-reset` `{ phoneNumber }`           |
| Guardar con el código       | `POST /api/auth/phone-number/reset-password` `{ phoneNumber, otp, newPassword }` |
| Registrar mi celular        | `send-otp` y `verify` con `updatePhoneNumber: true` (con sesión)                 |
| Quién soy y qué puedo hacer | `GET /api/auth/axeda/me` (con `?scopeType=site&scopeId=` por lugar)              |

- La contraseña lleva de 12 a 128 caracteres. Hasta confirmar el correo (enlace que llega al registrarse)
  no se entra: `EMAIL_NOT_VERIFIED`. Quien solo se registra no tiene permisos en ninguna compañía: un
  administrador lo invita o lo asigna.
- Recuperar: el correo lleva a `redirectTo` (debe ser un origen de `TRUSTED_ORIGINS`, si no, 403) con
  `?token=`. El enlace vence en una hora, sirve una vez, cierra las sesiones y la respuesta es la misma
  exista o no el correo. A quien entró solo por teléfono (`@phone.invalid`) no se le manda nada.
- **CORS**: la API contesta con credenciales solo a `TRUSTED_ORIGINS` y `BETTER_AUTH_URL` (preflight
  incluido). Con proxy a un solo origen no se usa. Un origen ajeno no recibe cabeceras de CORS.
- Recuperar por WhatsApp (ADR 0024): un código de 6 dígitos al celular **verificado** de la cuenta
  (primero WhatsApp, `?channel=sms` para SMS). Vence en 5 minutos, 3 intentos, cierra las sesiones y la
  respuesta es la misma exista o no el número; cuenta en el mismo tope por número que el acceso. Quien
  tiene cuenta de correo registra antes su celular desde "Mi cuenta".

### Personas y sedes (ADR 0023)

Quién es una persona, su rol, las compañías, negocios y sedes y las invitaciones viven en Axeda
(`/api/auth/axeda/...`). Tempora agrega lo siguiente.

| Ruta                                                                                | Permiso           | Qué hace                                                                                                                                                                                                                                                                                     |
| ----------------------------------------------------------------------------------- | ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /companies/:companyId/employees?q=&siteId=&role=&status=&sort=&limit=&offset=` | `employee:read`   | Personas de la compañía con rol, lugar y datos de RH (`{ items, total }`); `role`: clave del rol, `status`: `active`, `banned` o `unverified` (con correo o celular sin confirmar), `profile`: `incomplete` (les falta departamento, puesto o sede base), `sort`: `name`, `-name` o `recent` |
| `GET /businesses/:businessId/employees`                                             | `employee:read`   | Lo mismo, del negocio                                                                                                                                                                                                                                                                        |
| `GET /sites/:siteId/employees`                                                      | `employee:read`   | Lo mismo, de la sede (el líder ve solo la suya)                                                                                                                                                                                                                                              |
| `GET .../employees/summary`                                                         | `employee:read`   | Totales del lugar `{ total, active, banned, unverified, incompleteProfile }`                                                                                                                                                                                                                 |
| `GET .../employees/:userId`                                                         | `employee:read`   | Una persona (404 si no tiene un rol en ese lugar)                                                                                                                                                                                                                                            |
| `PUT /companies/:companyId/employees/:userId`                                       | `employee:manage` | Captura `{ department?, position?, photoUrl?, siteId? }`                                                                                                                                                                                                                                     |
| `PUT /businesses/:businessId/employees/:userId`                                     | `employee:manage` | Lo mismo, solo con sedes del negocio                                                                                                                                                                                                                                                         |
| `POST .../employees/:userId/offboard` (compañía o negocio)                          | `employee:manage` | Da de baja: quita sus roles del lugar `{ reason? }` → `{ revoked, skipped }`                                                                                                                                                                                                                 |
| `POST .../employees/:userId/change-role` (compañía o negocio)                       | `employee:manage` | Cambia su rol (y, con `scope`, el lugar: de una sede a toda la compañía, p. ej.) `{ assignmentId, roleId, scope?, reason? }` → la persona                                                                                                                                                    |
| `POST .../employees/:userId/resend-verification` (compañía o negocio)               | `employee:manage` | Vuelve a mandar el correo de confirmación de quien no lo ha confirmado → `{ userId, email }`; 409 si ya lo confirmó, 422 si entra solo con celular, 429 si se le reenvió hace menos de un minuto                                                                                             |
| `GET .../assignable-roles` (compañía, negocio o sede)                               | `employee:read`   | Roles que quien consulta puede ofrecer al invitar o asignar                                                                                                                                                                                                                                  |
| `GET /companies/:companyId/sites/overview` (y de negocio)                           | `site:read`       | Todas las sedes de Axeda con nombre, estado y si ya están configuradas                                                                                                                                                                                                                       |
| `GET /companies/:companyId/attendance/summary` (y de negocio)                       | `attendance:read` | Resumen del día por sede y total, más las sedes sin configurar                                                                                                                                                                                                                               |

- En el `PUT`, lo que no se manda se queda igual y `null` lo borra. `photoUrl` debe ser `https`. `siteId`
  es la sede base: de la compañía (o del negocio) y con ubicación ya configurada. Errores:
  `TEMPORA_EMPLOYEE_NOT_FOUND`, `TEMPORA_EMPLOYEE_SITE_NOT_IN_SCOPE`, `TEMPORA_EMPLOYEE_SITE_NOT_CONFIGURED`.
- Alta de una persona: `POST /api/auth/axeda/invitation/create` (correo o teléfono, con rol y sede); los
  roles que se pueden ofrecer salen de `assignable-roles`, que aplica la misma política que el servidor.
  Baja: `.../offboard` quita de una vez todos sus roles en el lugar (o `assignment/revoke` uno por uno).
  Aplica la política de roles rol por rol: lo que no puedes quitar va en `skipped` y, si no puedes quitar
  ninguno, es 403 `TEMPORA_GRANT_FORBIDDEN`. Nadie se da de baja a sí mismo (422). Sus datos de RH y su
  asistencia se conservan.
- Sedes: el administrador de compañía o de negocio crea la sede con `POST /api/auth/axeda/site/create` y le
  pone ubicación, radio y horario con `PUT /sites/:siteId`. El líder no cambia la ubicación de su sede.
- Cada captura de perfil y cada baja queda en la bitácora con el valor anterior.
- Bitácora: `GET /companies/:companyId/audit?action=&targetType=&targetId=&actorUserId=&from=&to=&before=&limit=`
  (`action` acepta prefijo, como `attendance.`; `from`/`to` son fechas ISO). Devuelve un arreglo, de lo más
  reciente a lo más antiguo, con `actorName`; para la página siguiente se manda `before` con el `id` de la
  última entrada recibida.
- Resumen de jornada del gestor: `?date=YYYY-MM-DD` es el día en la zona de cada sede (sin él, hoy en cada
  una); las cifras son las mismas del panel del líder (`GET /sites/:siteId/attendance/day`), que da el detalle.

### Jornada: código diario, entrada y salida

| Ruta                                       | Permiso           | Qué hace                                                       |
| ------------------------------------------ | ----------------- | -------------------------------------------------------------- |
| `POST /sites/:siteId/daily-code`           | `daily-code:show` | Genera el código de 6 dígitos (20 a 30 min); vence el anterior |
| `GET /sites/:siteId/daily-code`            | `daily-code:show` | El código vigente (404 si no hay)                              |
| `POST /sites/:siteId/attendance/check-in`  | `attendance:mark` | Entrada con `{ code, location? }`                              |
| `POST /sites/:siteId/attendance/check-out` | `attendance:mark` | Salida con `{ location?, reason? }`                            |
| `GET /sites/:siteId/attendance/me`         | `attendance:mark` | Mi jornada de hoy y las que quedaron sin salida                |

- La hora la pone el servidor (`Clock`); el cuerpo nunca trae hora.
- Fuera del radio o sin ubicación, la entrada **no se rechaza**: queda con `needsReview` y el motivo en
  `reviewReasons` (`entry:outside-radius`, `entry:no-location`), con la distancia real.
- La salida se clasifica con el horario de la sede (`shiftStart`/`shiftEnd` en `PUT /sites/:siteId`):
  antes de 30 minutos del cierre es anticipada y exige `reason`; más de 30 minutos de diferencia la
  manda a revisión (`exit:off-schedule`). Sin horario configurado, toda salida es normal.
- Una jornada por trabajador y día (fecha local de la sede). Si olvida la salida, al día siguiente queda
  como `pending-exit` y ya no la puede cerrar él (la corrige el líder, semana 3).
- Errores de negocio con `code` estable (`TEMPORA_CODE_INVALID`, `TEMPORA_CODE_EXPIRED`,
  `TEMPORA_ALREADY_CHECKED_IN`, `TEMPORA_EXIT_PENDING`, ...; ver `attendance.schemas.ts`).
- Tope de 10 intentos de entrada por usuario y minuto (429), contra adivinar el código.
- Cada código, entrada y salida deja auditoría en la misma transacción, sin coordenadas (solo distancia).
- La API no tiene `DELETE` sobre `daily_code` ni `attendance_record`.

### Jornada: panel del líder, marcado manual, calendario y Excel

| Ruta                                                   | Permiso                  | Qué hace                                                         |
| ------------------------------------------------------ | ------------------------ | ---------------------------------------------------------------- |
| `GET /sites/:siteId/attendance/day?date=`              | `attendance:read`        | Quién llegó y quién falta (hoy por defecto) y salidas pendientes |
| `POST /sites/:siteId/attendance/manual/check-in`       | `attendance:mark-manual` | Entrada por un trabajador: `{ userId, comment, at? }`            |
| `POST /sites/:siteId/attendance/manual/check-out`      | `attendance:mark-manual` | Salida por un trabajador: `{ userId, comment, at?, workDate? }`  |
| `GET /sites/:siteId/attendance/me/calendar?month=`     | `attendance:mark`        | Mi mes en la sede, día por día, con totales                      |
| `GET /sites/:siteId/attendance/users/:userId/calendar` | `attendance:read`        | El mes de un trabajador, para el líder                           |
| `GET /sites/:siteId/attendance/export?from=&to=`       | `report:export`          | Excel de la sede                                                 |
| `GET /businesses/:businessId/attendance/export`        | `report:export`          | Excel del negocio (mismos `from` y `to`)                         |
| `GET /companies/:companyId/attendance/export`          | `report:export`          | Excel de toda la compañía                                        |

- La plantilla de la sede es quien tiene una asignación vigente de Axeda en ella con un rol que marca
  asistencia (`attendance:mark`). Quien marcó pero ya no está asignado sale con `onRoster: false`.
- Cada entrada y salida dice quién la registró: `checkInSource`/`checkOutSource` es `self` (el
  trabajador, con código) o `manual` (el líder), con `checkInBy`/`checkOutBy` y el comentario. La
  base exige autor y comentario en lo manual y rechaza que alguien se registre a sí mismo a mano.
- Marcado manual: solo para gente de la sede, hasta 7 días atrás, nunca en el futuro, jornadas de
  máximo 24 horas. Para cerrar una salida pendiente de otro día, `at` (la hora real) es obligatoria.
  Errores: `TEMPORA_MANUAL_SELF`, `TEMPORA_NOT_SITE_EMPLOYEE`, `TEMPORA_MANUAL_TIME_INVALID`,
  `TEMPORA_MANUAL_TIME_REQUIRED`.
- El panel da `minutesAfterStart` (minutos después de la entrada oficial), no "retardo": falta la
  tolerancia de cada sede. En el calendario, un día sin jornada es `no-record`, no "falta".
- Excel: hoja "Jornadas" (una fila por jornada, horas locales de la sede, horas en decimal, quién
  registró cada parte, comentarios y motivos de revisión) y "Resumen" (por persona y sede). Rango de
  hasta 62 días. Solo horas, nunca dinero. Cada exportación queda en la auditoría. El líder no
  exporta: `report:export` es de los administradores.
- Las pruebas del panel, el marcado manual y el Excel están en `test/leader.e2e-spec.ts`.

### Jornada: retardos, justificaciones, horas extra, festivos y aviso de privacidad (ADR 0014)

| Ruta                                             | Permiso                 | Qué hace                                                                           |
| ------------------------------------------------ | ----------------------- | ---------------------------------------------------------------------------------- |
| `GET /sites/:siteId/privacy-notice`              | `attendance:mark`       | Versión vigente del aviso y si ya la aceptó                                        |
| `POST /sites/:siteId/privacy-notice/accept`      | `attendance:mark`       | Acepta `{ version }` (idempotente; 409 si no es la vigente)                        |
| `POST /sites/:siteId/attendance/late-check-in`   | `attendance:mark`       | Entrada tardía con un código de hoy ya vencido                                     |
| `POST /sites/:siteId/justifications`             | `justification:write`   | Justifica `{ workDate, kind, reason }` (late, early-exit, absence)                 |
| `GET /sites/:siteId/justifications/me`           | `justification:write`   | Mis justificaciones en la sede                                                     |
| `GET /sites/:siteId/justifications?status=`      | `justification:resolve` | Las de la sede, para el líder                                                      |
| `POST /sites/:siteId/justifications/:id/approve` | `justification:resolve` | Aprueba (`comment` opcional)                                                       |
| `POST /sites/:siteId/justifications/:id/reject`  | `justification:resolve` | Rechaza (`comment` obligatorio)                                                    |
| `POST /sites/:siteId/overtime`                   | `overtime:authorize`    | Autoriza `{ userId, workDate?, until?, reason }`; `until: null` es jornada abierta |
| `POST /sites/:siteId/overtime/:id/close`         | `overtime:authorize`    | Cierra la autorización ahora                                                       |
| `GET /sites/:siteId/overtime?date=`              | `attendance:read`       | Autorizaciones del día, con sus minutos                                            |
| `GET /companies/:companyId/holidays?year=`       | `site:read`             | Festivos de la compañía y sus sedes                                                |
| `POST /companies/:companyId/holidays`            | `holiday:manage`        | Festivo para todas las sedes `{ date, name }`                                      |
| `POST /companies/:companyId/holidays/statutory`  | `holiday:manage`        | Carga los del art. 74 de la LFT de `{ year }`                                      |
| `DELETE /companies/:companyId/holidays/:id`      | `holiday:manage`        | Borra un festivo (queda auditado)                                                  |
| `GET /sites/:siteId/holidays?year=`              | `site:read`             | Los que valen en la sede                                                           |
| `POST /sites/:siteId/holidays`                   | `holiday:manage`        | Festivo solo de la sede                                                            |

- **Aviso de privacidad**: hasta aceptar la versión vigente (`PRIVACY_NOTICE_VERSION`) en la compañía,
  entrada, salida, `me`, `me/calendar` y las justificaciones propias dan 403
  `TEMPORA_PRIVACY_NOT_ACCEPTED`. Es por compañía y de solo inserción.
- **Retardo**: `PUT /sites/:siteId` acepta `lateToleranceMin` (10 por omisión) y `restDays` (0 =
  domingo ... 6 = sábado; `[0]` por omisión). Cada jornada trae `late`, `lateMinutes` y
  `checkInCodeExpired`, decididos al entrar. En descanso o festivo no hay retardo.
- **Horas extra**: cada jornada trae `overtime` (null sin horario) con `extraMinutes`,
  `authorizedMinutes`, `unauthorizedMinutes` y la autorización; `inProgress` mientras sigue dentro.
  No se autoriza después de la salida ni a uno mismo. Dobles y triples: ver ADR 0018.
- **Días**: el panel trae `day` (`dayType`, `sunday`, `holidayName`, `workday`); cada día del
  calendario también, con `status: 'day-off'` en descansos y festivos sin jornada, sus justificaciones
  y totales de retardos, horas extra y domingos, descansos y festivos trabajados. El Excel suma esas
  columnas.
- Prueba manual en Windows: `scripts/prueba-jornada.ps1`.

### Jornada: corrección de horas, revisión y avisos al líder (ADR 0015)

| Ruta                                                 | Permiso              | Qué hace                                                             |
| ---------------------------------------------------- | -------------------- | -------------------------------------------------------------------- |
| `GET /sites/:siteId/attendance/review?from=&to=`     | `attendance:read`    | Jornadas con motivos sin revisar (último mes por omisión)            |
| `GET /sites/:siteId/attendance/records/:id`          | `attendance:read`    | Una jornada con la persona y su historial de correcciones            |
| `POST /sites/:siteId/attendance/records/:id/correct` | `attendance:correct` | Corrige `{ checkInAt?, checkOutAt?, comment }`                       |
| `POST /sites/:siteId/attendance/records/:id/review`  | `attendance:correct` | Marca como revisados sus motivos (`comment` opcional)                |
| `GET /sites/:siteId/notices?status=`                 | `attendance:read`    | Avisos de la sede: pendientes (`open`, por omisión) o `all` del mes  |
| `POST /sites/:siteId/notices/:id/read`               | `attendance:read`    | "Ya lo vi": lo quita de pendientes para todos los líderes de la sede |

- **Corregir**: hasta 31 días atrás, en el mismo día de jornada, nunca en el futuro ni la propia. Solo
  se corrige una salida que existe (si falta, `manual/check-out`). Con la hora nueva se recalculan el
  retardo, el tipo de salida y "fuera de horario". Cada corrección queda en `attendance_correction`
  con el valor anterior y el nuevo. Errores: `TEMPORA_CORRECTION_INVALID`, `TEMPORA_CORRECTION_SELF`,
  `TEMPORA_RECORD_NOT_FOUND`, `TEMPORA_RECORD_CHANGED`.
- **Revisar**: los motivos (`reviewReasons`) se conservan; los revisados van en `reviewedReasons`.
  `needsReview` es true si queda alguno sin revisar, así que un motivo nuevo (por ejemplo, la salida
  fuera del radio) vuelve a pedir revisión. Errores: `TEMPORA_NOTHING_TO_REVIEW`, `TEMPORA_REVIEW_SELF`.
- **Avisos**: se crean solos con una entrada o salida por revisar (`attendance-review`, uno pendiente
  por jornada) y con cada justificación (`justification`). Se atienden solos al revisar o resolver.
  Son de la sede, no de una persona. Las notificaciones push saldrán de aquí (después del 1 de enero).
- El encargado ve la lista, el detalle y los avisos, pero no corrige ni revisa.
- Excel: "Por revisar" trae solo lo pendiente; columnas nuevas "Revisado" y "Corregida".
- Prueba manual en Windows: `scripts/prueba-correcciones.ps1`.

### Jornada: dobles y triples, semana de nómina y comisiones (ADR 0018)

| Ruta                                         | Permiso             | Qué hace                                                                 |
| -------------------------------------------- | ------------------- | ------------------------------------------------------------------------ |
| `GET /sites/:siteId/overtime/week?date=`     | `attendance:read`   | Horas extra de la semana de nómina, en dobles y triples, por persona     |
| `GET /companies/:companyId/settings`         | `site:read`         | Ajustes de nómina de la compañía (`payrollWeekStart`, lunes por omisión) |
| `PUT /companies/:companyId/settings`         | `settings:manage`   | Cambia `{ payrollWeekStart }` (0 = domingo ... 6 = sábado)               |
| `POST /sites/:siteId/commissions`            | `commission:assign` | Marca en comisión `{ userId, workDate?, startsAt, endsAt?, reason }`     |
| `POST /sites/:siteId/commissions/:id/cancel` | `commission:assign` | Cancela con `{ reason }` (no se borra)                                   |
| `GET /sites/:siteId/commissions?date=`       | `attendance:read`   | Comisiones del día, vigentes y canceladas                                |

- **Dobles y triples** (regla 15): por persona y semana de nómina, en todas las sedes de la compañía,
  dobles hasta 3 horas por día y 9 por semana; el resto, triples. Cuentan todas las horas extra
  trabajadas, autorizadas o no (se pagan igual). Solo minutos, nunca dinero.
- **Aviso de tope**: al registrar o corregir una salida, si a la persona le quedan 60 minutos dobles o
  menos en la semana se crea un aviso `overtime-limit` con `detail: ['near']`; si ya tiene triples,
  `['reached']`. Uno por persona y semana (`workDate` es el inicio de la semana); sube de nivel, no se
  repite.
- **Comisiones** (regla 11): el líder (no el encargado) marca a un trabajador de su sede; una vigente
  por persona y día, hasta 7 días antes o después. Una comisión desde el inicio del turno excusa el
  retardo (`late: false`, `lateExcused: true`; lo registrado al entrar se conserva). Sin jornada, el
  panel la muestra como `status: 'commission'` (no falta) y el calendario igual (`commissionDays`).
  En comisión hasta el cierre, la salida anticipada no pide motivo ni va a revisión. Errores:
  `TEMPORA_COMMISSION_INVALID`, `TEMPORA_COMMISSION_EXISTS`, `TEMPORA_COMMISSION_NOT_FOUND`,
  `TEMPORA_COMMISSION_CANCELLED`.
- Excel: columnas "Extra dobles", "Extra triples", "Comisión" y "Días en comisión sin jornada", y una
  hoja "Comisiones".
- Prueba manual en Windows: `scripts/prueba-nomina.ps1`.

### Jornada: disputas con RH, cambio de sede y encargado (ADR 0019)

| Ruta                                                       | Permiso                   | Qué hace                                                                                              |
| ---------------------------------------------------------- | ------------------------- | ----------------------------------------------------------------------------------------------------- |
| `POST /sites/:siteId/justifications/for-worker`            | `justification:resolve`   | El líder justifica por un trabajador `{ userId, workDate, kind, reason }`                             |
| `POST /sites/:siteId/justifications/:id/confirm`           | `justification:write`     | El trabajador confirma la que escribió su líder (queda aprobada)                                      |
| `POST /sites/:siteId/justifications/:id/dispute`           | `justification:write`     | El trabajador la lleva a RH `{ comment }` (un rechazo, o la del líder)                                |
| `POST /sites/:siteId/justifications/:id/arbitrate`         | `justification:arbitrate` | RH decide `{ decision, comment }`; es final                                                           |
| `GET /companies/:companyId/justifications/disputed`        | `justification:arbitrate` | Bandeja de RH de la compañía                                                                          |
| `GET /businesses/:businessId/justifications/disputed`      | `justification:arbitrate` | Bandeja de RH del negocio                                                                             |
| `POST /sites/:siteId/employees/:userId/transfer`           | `employee:manage`         | Cambia de sede `{ toSiteId, reason }` (permiso en las dos sedes)                                      |
| `GET .../employees/:userId/transfers` (compañía o negocio) | `employee:read`           | Los cambios de sede de la persona, los más recientes primero (en un negocio, los que tocan sus sedes) |
| `GET /sites/:siteId/transfers?userId=`                     | `employee:read`           | Quién llegó y quién se fue de la sede                                                                 |
| `POST /sites/:siteId/acting-leaders`                       | `acting-leader:designate` | Designa encargado `{ userId, until?, reason }`                                                        |
| `POST /sites/:siteId/acting-leaders/:id/revoke`            | `acting-leader:designate` | Lo revoca antes de que venza `{ reason }`                                                             |
| `GET /sites/:siteId/acting-leaders`                        | `attendance:read`         | El vigente y los de los últimos 30 días                                                               |

- **Disputa** (regla 12): el trabajador disputa un rechazo, o lo que escribió su líder, hasta 7 días
  después. Queda `disputed`, los líderes reciben el aviso `justification-dispute` y decide RH (rol
  `hr` o un administrador que no sea parte). Errores: `TEMPORA_JUSTIFICATION_WRONG_PARTY`,
  `TEMPORA_JUSTIFICATION_NOT_DISPUTABLE`, `TEMPORA_JUSTIFICATION_NOT_DISPUTED`.
- **Cambio de sede** (regla 14): mueve sus roles en Axeda (el de encargado se quita), no con una
  jornada abierta (`TEMPORA_TRANSFER_OPEN_JOURNEY`). Historial, auditoría y aviso `site-change` en las
  dos sedes. Errores: `TEMPORA_TRANSFER_INVALID`, `TEMPORA_GRANT_FORBIDDEN`, `TEMPORA_NOT_SITE_EMPLOYEE`.
- **Encargado**: de la misma sede, uno a la vez, a lo más hasta el fin del día (o del turno de noche);
  vence solo. Aviso `acting-leader` al designar y al revocar. Errores: `TEMPORA_ACTING_LEADER_INVALID`,
  `TEMPORA_ACTING_LEADER_EXISTS`, `TEMPORA_ACTING_LEADER_NOT_FOUND`, `TEMPORA_ACTING_LEADER_ENDED`.
- Prueba manual en Windows: `scripts/prueba-disputas.ps1`.

### Jornada: cuadrillas, PDF y contadores en la base (ADR 0020)

| Ruta                                                 | Permiso           | Qué hace                                                                 |
| ---------------------------------------------------- | ----------------- | ------------------------------------------------------------------------ |
| `GET /sites/:siteId/crews`                           | `attendance:read` | Cuadrillas con su gente, descansos de la sede y quién no está en ninguna |
| `POST /sites/:siteId/crews`                          | `crew:manage`     | Crea `{ name, restDays }` (0 = domingo ... 6 = sábado)                   |
| `PUT /sites/:siteId/crews/:id`                       | `crew:manage`     | Cambia `{ name, restDays }`                                              |
| `DELETE /sites/:siteId/crews/:id`                    | `crew:manage`     | Borra una cuadrilla vacía                                                |
| `PUT /sites/:siteId/crews/:id/members/:userId`       | `crew:manage`     | Pone a alguien de la sede (si estaba en otra, lo mueve)                  |
| `DELETE /sites/:siteId/crews/:id/members/:userId`    | `crew:manage`     | Lo saca: vuelve a los descansos de la sede                               |
| `GET /sites/:siteId/attendance/export/pdf?from=&to=` | `report:export`   | PDF de la sede (resumen y una página por persona, con firmas)            |
| `GET /businesses/:businessId/attendance/export/pdf`  | `report:export`   | PDF del negocio                                                          |
| `GET /companies/:companyId/attendance/export/pdf`    | `report:export`   | PDF de toda la compañía                                                  |

- **Cuadrillas** (regla 16): quien está en una descansa sus días; quien no, los de la sede. Una por
  persona y sede. La arman el líder y los administradores (no el encargado, ni para sí mismos). El
  panel marca `day-off` (y `summary.dayOff`) a quien descansa; calendario, faltas, retardos, Excel y
  PDF usan sus descansos. Al cambiar de sede sale de su cuadrilla. Errores: `TEMPORA_CREW_EXISTS`,
  `TEMPORA_CREW_NOT_FOUND`, `TEMPORA_CREW_NOT_EMPTY`, `TEMPORA_CREW_MEMBER_NOT_FOUND`.
- **PDF**: mismos datos, rango y auditoría que el Excel, en carta horizontal.
- **Contadores en la base**: Better Auth cuenta sus límites en `auth."rateLimit"` y el tope de marcado
  en `app.attempt_counter`. La API ya puede correr en varias instancias.
- Prueba manual en Windows: `scripts/prueba-cuadrillas.ps1`.

### Notificaciones push de los avisos (ADR 0021)

| Ruta                                          | Permiso           | Qué hace                                                  |
| --------------------------------------------- | ----------------- | --------------------------------------------------------- |
| `GET /push/public-key`                        | (sin sesión)      | `{ enabled, publicKey }`: la llave VAPID para `subscribe` |
| `PUT /sites/:siteId/push-subscriptions`       | `attendance:read` | Registra `PushSubscription.toJSON()` de este navegador    |
| `DELETE /sites/:siteId/push-subscriptions`    | `attendance:read` | Quita `{ endpoint }` (al cerrar sesión)                   |
| `POST /sites/:siteId/push-subscriptions/test` | `attendance:read` | Manda una notificación de prueba a mis navegadores        |

- Cada aviso nuevo llega como notificación al líder y al encargado de la sede; una disputa, también a
  quien puede decidirla. Sin el nombre de la persona: título, sede y fecha, más
  `data: { type: 'notice', noticeId, siteId, kind, workDate }` para abrirlo.
- `PUSH_PROVIDER=console` las imprime; `webpush` las manda con las llaves de
  `npx web-push generate-vapid-keys` (`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`). En
  producción la API no arranca con `console`.
- Solo se aceptan suscripciones de los servicios de push de Google, Mozilla, Apple y Microsoft (422
  `TEMPORA_PUSH_ENDPOINT_NOT_ALLOWED`).
- Prueba manual en Windows: `scripts/prueba-push.ps1`.

### GestorGlobal: planes, cobro y soporte (ADR 0022)

| Ruta                                               | Permiso               | Qué hace                                                                 |
| -------------------------------------------------- | --------------------- | ------------------------------------------------------------------------ |
| `GET /companies/:companyId/subscription`           | `subscription:read`   | Plan, estado, acceso, límites y uso (se ve aunque esté bloqueada)        |
| `POST /companies/:companyId/subscription/checkout` | `subscription:manage` | `{ kind: 'payment', plan }` o `{ kind: 'portal' }` → `{ url }` de Stripe |
| `/internal/gg/v1/...`                              | firma HMAC            | Las rutas del contrato que llama GestorGlobal                            |

- La compañía es la instancia de la plataforma; quien la contrató tiene el rol `owner` (Propietario),
  que solo cambia la plataforma. Sin `GG_URL` la integración está apagada.
- Solo lectura (pago vencido): escrituras 402 `TEMPORA_READ_ONLY`, pero se sigue marcando y
  generando el código. Bloqueada: 403 `TEMPORA_ACCESS_BLOCKED` en todo. Sin foto (el piloto): como antes.
- Límites del plan en las rutas de Axeda: `trabajadores_activos` y `sedes_activas` (403
  `TEMPORA_PLAN_LIMIT`). Con la plataforma configurada, las compañías nuevas solo entran por ella.
- Variables: `GG_URL` (la URL `*.up.railway.app` de GestorGlobal), `GG_PRODUCTO`, `GG_SECRETO_ENTRANTE`,
  `GG_SECRETO_ENTRANTE_ANTERIOR` y `GG_SECRETO_SALIENTE` (`keyId:secreto`, del panel).

### Producción y alta del piloto (ADR 0016)

Guía completa en [`docs/runbooks/produccion.md`](docs/runbooks/produccion.md): roles de Postgres,
variables, despliegue con la imagen, respaldos y la lista antes del piloto.

- Imagen: `Dockerfile` (usuario sin privilegios). Arranca la API; `npm run db:migrate:prod` en la
  misma imagen aplica las migraciones antes de cada despliegue. CI la construye en cada cambio.
- `GET /health`: el proceso responde. `GET /health/ready`: además, las dos conexiones a la base (503
  si alguna falla).
- `TRUST_PROXY`: cuántos proxies hay delante (en la plataforma, `1`). Sin él, la IP es la de la
  conexión y cambiar `X-Forwarded-For` no salta los topes de intentos.
- Alta del piloto: `npm run pilot:setup -- piloto.json` con un archivo como
  `docs/runbooks/piloto.example.json` (en la imagen, `node dist/src/cli/pilot-setup.js - < piloto.json`).
  Crea compañía, negocio y sede en Axeda, guarda la ubicación y el horario, carga festivos e invita a
  las personas. Se puede repetir sin duplicar nada; `--solo-enlaces` imprime los enlaces sin mandar
  SMS y `--reenviar` manda de nuevo las invitaciones vigentes.
- Prueba manual en Windows: `scripts/prueba-piloto.ps1` (con `-Docker`, también construye la imagen).

### Cookies

Better Auth usa cookies `HttpOnly` y `SameSite=Lax`, así que frontend y API deben estar en el mismo
sitio (por ejemplo `app.tempora.mx` y `api.tempora.mx`). En producción: `COOKIE_DOMAIN=tempora.mx`,
el origen del frontend en `TRUSTED_ORIGINS` y `BETTER_AUTH_URL` con https. Las escrituras con cookie
desde un origen que no está en la lista reciben 403.

## Pendiente

- Auditoría "como encargado de" cuando alguien actúa con el rol prestado (ADR 0019).
- Cuenta de Meta aprobada con las dos plantillas de WhatsApp (el código ya está, ADR 0021).
- Service worker de notificaciones en el frontend (ADR 0021).
- Pantalla de aceptación de invitaciones en el frontend (`/invitacion?token=...`).
