# ADR 0033: Señales en vivo (SSE) en lugar de preguntar cada minuto

- Estado: propuesta (pedida el 2026-12-11)
- Fecha: 2026-12-11

## Contexto

Las pantallas del líder y del gestor se mantenían al día preguntando: el código del día cada 30 s, y
Mi equipo, los avisos, la actividad del día y el resumen cada 60 s. Un panel de líder abierto hacía
unas 4 peticiones por minuto aunque nada cambiara, y aun así se enteraba de un aviso hasta un minuto
después. El push (ADR 0021) avisa a la persona con la app cerrada, pero no actualiza las pantallas.

## Decisión

**Server-Sent Events.** Cada pantalla abre una conexión de solo lectura y la API le dice qué cambió.
No WebSockets: nada aquí es bidireccional (marcar sigue siendo un POST con su cola sin conexión, ADR
0029) y SSE es HTTP normal, con la misma sesión, la misma guarda y reconexión automática del navegador.

- **Rutas**, con `attendance:read`, el mismo permiso que las pantallas que actualizan:
  `GET sites/:siteId/events` (líder, encargado), `GET businesses/:businessId/events` y
  `GET companies/:companyId/events` (gestor). Las sedes de un negocio se leen al conectarse.
- **Mensajes**:
  - `hello` al conectarse: `{ epoch, versions: { [siteId]: { notices, attendance, dailyCode, justifications } } }`
    y `retry: 5000`.
  - `change` en cada cambio: `{ siteId, topic, version }`. **Sin datos**: el frontend vuelve a pedir por
    REST, con sus permisos. Nada que la persona no pueda ver viaja por el canal.
  - Un comentario `: ping` cada 25 s para que el proxy no cierre la conexión por inactiva.
- **Temas**: `notices` (lista y número de avisos), `attendance` (jornadas: Mi equipo, actividad del
  día, resumen), `dailyCode` y `justifications`.
- **Solo después del commit** (`TenantDb.afterCommit`, como el push): si la transacción se revierte, no
  sale nada. La revisión periódica (`NoticeSweep`) publica al guardar sus avisos.
- **Versiones** por sede y tema, en memoria. Al reconectar, el frontend compara las de `hello` con las
  suyas y vuelve a pedir solo lo que cambió. `epoch` cambia en cada arranque: si es otro, pide todo una
  vez.
- **La API cierra la conexión a los 10 minutos**, antes que Railway (que corta entre 5 y 15 minutos),
  y el navegador reconecta: así se revalida la sesión y los permisos. A lo más 5 conexiones por persona;
  la más vieja se cierra. Al apagar, se cierran todas para que los navegadores pasen a la instancia nueva.
- Quién emite: `NoticeService` (cada aviso creado, atendido o con motivos nuevos), `NoticeSweep`,
  `AttendanceService` (código del día, entrada, salida), `LeaderService` (marcaje manual),
  `CorrectionsService` (corrección y revisión), `JustificationService` (alta, respuesta, disputa y
  decisión) y `OvertimeService` (autorizar y cerrar horas extra, como `attendance`).

## Frontend

Las consultas dejan de repetirse mientras la conexión está viva. Si se cae y no vuelve en un minuto
(una red que bloquea SSE, la API caída), vuelven a preguntar, pero cada 5 minutos, hasta que reconecta.
Al volver a la app se revisa una vez, como antes. El push no cambia.

## Consecuencias

- Una pantalla abierta pasa de ~240 peticiones por hora a una reconexión cada 10 minutos, más lo que
  de verdad cambió.
- Cada pestaña abierta es una conexión abierta con la API. No ocupa conexiones de la base: solo se
  consulta al conectarse (las sedes del negocio).
- Las señales y versiones viven en memoria: vale con **una sola instancia** (ADR 0016). Con varias, se
  reparten con `LISTEN/NOTIFY` de Postgres.
- Lo que no emite señal (comisiones, cambios de sede, festivos, ajustes de la sede) se ve al volver a la
  app o en la siguiente reconexión. Un cambio nuevo que afecte estas pantallas debe llamar a
  `LiveEvents.changed`.
- Hay que confirmar en Railway cada cuánto corta: el diseño funciona igual a los 5 o a los 15 minutos.
