# ADR 0020: Cuadrillas, exportación a PDF y contadores de intentos en la base

- Estado: propuesta (para revisión de Noel)
- Fecha: 2026-12-04

## Contexto

Semana 11 del plan. La regla 16 dice que el día de descanso se configura por cuadrilla, pero la
cuadrilla no existía en el modelo (pregunta abierta 3 del PRD): hasta ahora los descansos eran de la
sede (ADR 0014). Nómina pidió la exportación también en PDF. Y los topes de intentos (inicio de
sesión, códigos por SMS, marcado) se contaban en la memoria del proceso, así que la API no podía correr
en más de una instancia (ADR 0012 y 0016).

## Decisión

**Cuadrilla = entidad propia de la sede.** Tabla `crew` (nombre único en la sede y sus días de
descanso, 0 = domingo ... 6 = sábado, al menos uno laborable) y `crew_member` (una persona está a lo
más en una cuadrilla por sede; la llave foránea lleva la sede, así que no puede quedar en una cuadrilla
de otra). Quien está en una cuadrilla descansa sus días; quien no, los de la sede. Los festivos siguen
siendo de la compañía o de la sede, para todos.

- La arma el **líder** de la sede o un administrador (permiso nuevo `crew:manage`); el encargado no.
  Nadie se cambia a sí mismo de cuadrilla. Solo entra gente de la plantilla de la sede.
- Una cuadrilla se edita (nombre y descansos) y se borra **vacía** (409 `TEMPORA_CREW_NOT_EMPTY`).
  Poner a alguien en otra cuadrilla de la sede lo mueve. Todo queda en la auditoría (`crew.create`,
  `crew.update`, `crew.delete`, `crew.member.add`, `crew.member.move`, `crew.member.remove`).
- Al cambiar de sede (ADR 0019) sale de su cuadrilla: en la nueva descansa los días de la sede hasta
  que lo pongan en una.
- Efectos: el panel del día marca `day-off` a quien descansa y no vino (ya no "falta") y cuenta
  `summary.dayOff`; el calendario, las faltas que se pueden justificar, el retardo (no cuenta en
  descanso) y el Excel y PDF ("Descanso", "Descansos trabajados") usan los días de su cuadrilla.
- Son los descansos **de hoy**: cambiar una cuadrilla o mover a alguien cambia también cómo se ven
  sus días pasados, igual que pasaba con los de la sede. Si nómina necesita congelar un periodo,
  basta exportarlo antes del cambio; un historial por fechas queda para después si hace falta.

**PDF.** `GET .../attendance/export/pdf` en sede, negocio y compañía, con el mismo permiso
(`report:export`), rango (hasta 62 días) y auditoría (`format: 'pdf'`) que el Excel. Carta horizontal:
primero el resumen por persona (las mismas columnas que la hoja "Resumen") y luego una página por
persona con el detalle de sus días, su total y líneas para la firma del trabajador y de quien revisa.
Se arma con `pdfkit` (0.20.2) y las letras estándar del PDF, que ya traen acentos y ñ; no se guardan
archivos: se genera al pedirlo.

**Contadores en la base.**

- Better Auth (inicio de sesión, registro, códigos por SMS): `rateLimitStorage: 'database'`. Better
  Auth guarda la cuenta en la tabla `rateLimit` del esquema `auth` (la crea `npm run db:migrate`).
- Tope de marcado (10 intentos de entrada por persona y minuto, ADR 0012): `@nestjs/throttler` con un
  almacén propio sobre la tabla `app.attempt_counter` (por compañía, con RLS). Ventana fija de un
  minuto; cada intento es un solo `INSERT ... ON CONFLICT`, atómico aunque lleguen dos a la vez.
- El tope de envíos por número de Axeda ya estaba en la base (`axedaThrottle`).

Con esto la API puede correr en más de una instancia detrás del balanceador.

## Consecuencias

- Migración `cuadrillas_y_contadores`: `crew`, `crew_member` y `attempt_counter` con RLS forzado y
  CHECK. `npm run db:migrate` también crea `auth."rateLimit"`.
- Permiso nuevo `crew:manage` (líder y administradores); Axeda lo sincroniza al arrancar.
- El panel gana el estado `day-off` y `summary.dayOff`: el frontend debe mostrarlo como "descansa".
- Dependencia nueva: `pdfkit` (y `@types/pdfkit` en desarrollo).
- Las filas de `attempt_counter` no se borran: hay una por persona que intenta marcar, y se reutiliza.
