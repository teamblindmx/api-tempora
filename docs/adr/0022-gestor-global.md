# ADR 0022: Tempora en GestorGlobal (planes, cobro y soporte)

- Estado: propuesta (para revisión de Noel)
- Fecha: 2026-12-04

## Contexto

Tempora iba a tener su propio panel de dueño, pero haría lo mismo que GestorGlobal, la plataforma de
TeamBlind que ya administra Gestia: clientes, planes, cobro con Stripe, suspender y reactivar, soporte
y métricas. GestorGlobal habla con cada producto por un contrato firmado (v1, paquete
`@teamblindmx/gestor-global-contrato` de GitHub Packages, 0.1.0-alpha.7 desde el 2026-12-07; antes,
`@teamblind/...` 0.1.0-alpha.2 de npm) y no necesita código por producto: lee su manifiesto. Hasta ahora Tempora no tenía suscripciones: toda compañía tenía acceso completo.

## Decisión

**Instancia = compañía de Axeda.** El `tenantId` de la plataforma se guarda junto al id de la
compañía en `platform.instance`, con la última foto de derechos (versión, acceso, estado, plan,
límites). Es un esquema aparte **sin RLS**: no es de una compañía, se lee por `tenantId` (eventos) y
para todas las compañías (métricas, reconciliación), y nunca guarda datos de nómina. `tempora_app` lee
y escribe; `tempora_auth` solo lee `instance` (lo necesita el gancho de Better Auth).

**Rutas del contrato** en `/internal/gg/v1` (`src/platform/`), fuera de Swagger y sin sesión: las
autentica la firma HMAC sobre el cuerpo crudo (`rawBody: true`). Sin `GG_URL` no hay llaves y toda
firma da 401. Lo que cambia Axeda se hace a nombre del administrador global (`bootstrap:admin`; sin él,
503 y la plataforma reintenta), y lo que toca a una compañía queda en su `audit_log` con quién lo pidió.

- **Alta**: crea la compañía (slug de la plataforma) y le da el rol `owner` a la cuenta del teléfono;
  si no existe, la crea sin verificar y la persona entra pidiendo su código
  (`activacion: codigo_por_telefono`). Una persona es una sola cuenta en varias compañías, así que no
  hay `TelefonoEnUso` en el alta. Idempotente por `tenantId`; si falla a medias, borra la compañía.
- **Recuperación**: `cambiar_telefono` y `enviar_codigo`. No hay `contrasena_temporal` (se entra con
  código): 422 `AccionNoSoportada`.
- **Cerrar sesiones**: de todas las personas con un rol en la compañía (también pierden la sesión en
  otras compañías: es para incidentes).
- **Transferir la propiedad**: otorga `owner` al nuevo, deja al anterior como administrador de
  compañía y le quita `owner`.
- **Métricas**: `trabajadores_activos`, `sedes_activas`, `entradas_del_dia` y `ultimo_uso`. Solo
  conteos.
- **Reconciliación** al arrancar y cada 24 h contra `GET /derechos`.

**Rol `owner` (Propietario).** Lo de un administrador de compañía más `subscription:manage`.
`GRANT_POLICY.owner = 'global'`: ningún administrador de la compañía lo otorga ni lo quita.

**Acceso.** `PermissionGuard`, ya con la compañía resuelta, aplica la foto:

| Acceso         | Qué pasa                                                                                                                   |
| -------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Sin foto       | Todo, como antes (el piloto y cualquier compañía creada fuera de la plataforma).                                           |
| `completo`     | Todo.                                                                                                                      |
| `solo_lectura` | Lecturas sí; escrituras 402 `TEMPORA_READ_ONLY`, salvo marcar (`attendance:mark`) y el código del día (`daily-code:show`). |
| `bloqueado`    | 403 `TEMPORA_ACCESS_BLOCKED` en todo, también marcar. Solo se ve "Mi suscripción".                                         |

Noel decidió (2026-12-04) que con el pago vencido los trabajadores sigan marcando: el registro de
jornada es obligación legal del patrón y cortarlo deja huecos al trabajador.

**Rutas de Axeda.** No pasan por los guards de Nest, así que el gancho `before` de Better Auth aplica
lo mismo: invitar, asignar y crear negocios o sedes respetan el acceso (quitar roles se permite en solo
lectura); `trabajadores_activos` cuenta a quien tiene un rol que marca asistencia en la compañía (sus
negocios y sedes) más las invitaciones pendientes con uno de esos roles; `sedes_activas`, las sedes no
borradas. Pasarse da 403 `TEMPORA_PLAN_LIMIT`. Con `GG_URL`, `/axeda/company/create` da 403
`TEMPORA_COMPANY_VIA_PLATFORM`: las compañías entran solo por la plataforma. El administrador de
compañía ahora tiene `axeda:site:manage` para crear sus sedes sin pedírselo al dueño.

**"Mi suscripción"**: `GET /companies/:companyId/subscription` (`subscription:read`, se ve aunque esté
bloqueada) y `POST /companies/:companyId/subscription/checkout` (`subscription:manage`, se permite en
solo lectura) que pide a la plataforma la URL de Stripe Checkout o del portal y vuelve a
`APP_URL/suscripcion`. Tempora nunca habla con Stripe.

Desde el 2026-12-07 sigue el contrato v1.1 a v1.5 como Gestia: `GET billing` (acciones permitidas,
cambio programado, cobro pendiente y tarjeta), `GET plans`, `GET invoices?after=` (por cursor),
`GET plan-change?plan=` (vista previa, `subscription:manage`) y `POST actions` (contratar, cambiar de
plan, deshacer la baja, cancelar con motivo, reanudar, pagar lo pendiente, cambiar la tarjeta, portal),
con `Idempotency-Key` opcional y auditadas como `subscription.<acción>`. Las tarjetas guardadas (v1.3)
no se implementan: se cambian en el portal de Stripe. Sin Stripe.js, cuando la plataforma pide
confirmar (3DS) se manda a la URL de pago de la factura o al portal. `checkout` queda por compatibilidad.

**Swagger** solo fuera de producción.

## Consecuencias

- Los planes y precios de Tempora se capturan en el panel de GestorGlobal; el código no los conoce.
- Si se baja de plan por debajo del uso actual, nadie pierde acceso: solo no se puede agregar más.
- Un administrador de compañía cuenta como trabajador activo (su rol marca asistencia).
- Pendiente: captcha en `send-otp` (bombeo de SMS) y CORS si el frontend llama a la API sin proxy.
