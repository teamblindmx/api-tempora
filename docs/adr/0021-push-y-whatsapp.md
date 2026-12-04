# ADR 0021: Notificaciones push de los avisos y WhatsApp con Meta

- Estado: propuesta (para revisión de Noel)
- Fecha: 2026-12-04

## Contexto

Semana 12 del plan, la última antes de producción. Los avisos para los líderes (regla 8, ADR 0015)
solo se veían al abrir la app: el plan pedía que llegaran también como notificación al teléfono. Y ADR
0011 dejó WhatsApp (API Cloud de Meta) como canal principal de los mensajes al teléfono para cuando
estuviera listo, con Twilio de respaldo, porque cuesta menos.

## Decisión

### Notificaciones push

**Web Push estándar** (RFC 8030, cifrado RFC 8291, VAPID RFC 8292) con la librería `web-push` 4.0.0.
La PWA se suscribe con la llave pública VAPID y la API manda el mensaje al servicio de push del
navegador (Google, Mozilla, Apple o Microsoft). No hace falta Firebase ni otra cuenta: solo un par de
llaves VAPID (`npx web-push generate-vapid-keys`). En el iPhone funciona solo con la app agregada a la
pantalla de inicio (iOS 16.4 o más).

- **Suscripciones** (`push_subscription`): por persona y compañía, como todo lo demás (RLS). El
  frontend la registra en cualquier sede donde ve avisos (`PUT /sites/:siteId/push-subscriptions`,
  idempotente por endpoint) y la quita al cerrar sesión. A lo más 10 navegadores por persona; al
  pasarse sale el que lleva más tiempo sin renovarse. Si el servicio de push dice que la suscripción ya
  no existe (404/410), se borra.
- **Solo servicios de push conocidos.** La API hace una petición a la URL de la suscripción, así que
  solo acepta `fcm.googleapis.com`, `updates.push.services.mozilla.com`, `web.push.apple.com` y
  `*.notify.windows.com` por https (422 `TEMPORA_PUSH_ENDPOINT_NOT_ALLOWED`). Si no, cualquiera con
  sesión podría hacer que la API llame a una dirección interna (SSRF).
- **Quién recibe un aviso:** quien tiene una asignación vigente **en la sede** con un rol que ve la
  asistencia: el líder y el encargado. En una disputa, también quien puede decidirla (Recursos Humanos
  y los administradores, en la sede, su negocio o su compañía). Los administradores de compañía o
  negocio no reciben push de cada aviso de cada sede: los ven en la app. Quien es el tema del aviso no
  lo recibe.
- **Qué dice:** título y texto por tipo de aviso, con el nombre de la sede y la fecha, **sin el
  nombre de la persona**: la notificación se ve en la pantalla bloqueada. El service worker recibe
  además `data: { type: 'notice', noticeId, siteId, kind, workDate }` para abrir el aviso, y `tag`
  para que un aviso repetido reemplace al anterior. El servicio de push guarda el mensaje 24 horas si
  el teléfono está apagado.
- **Cuándo sale:** un aviso nace con `push_pending_since` (valor por omisión de la base; el tope de
  horas extra lo vuelve a poner al subir de "near" a "reached"). Después del commit de la transacción
  que lo creó (si se revierte, nada sale), un despachador lo reclama en un solo `UPDATE ... RETURNING`
  (dos instancias de la API no lo mandan dos veces) y lo manda. Los avisos de antes de esta migración
  no mandan nada.
- **Si algo falla:** el aviso sigue en la lista de la app, que es la fuente de verdad. Si la API se
  cae entre el commit y el envío, el aviso sale con el siguiente de la misma compañía, salvo que lleve
  más de una hora: entonces ya no se manda. Un error del servicio de push se registra (sin el
  contenido ni la URL de la suscripción) y no se reintenta.
- `PUSH_PROVIDER=console` imprime las notificaciones (desarrollo); `webpush` las manda. En producción
  la API no arranca con `console`. `GET /push/public-key` (sin sesión) da `{ enabled, publicKey }`.
- `POST /sites/:siteId/push-subscriptions/test` manda una notificación de prueba a mis navegadores.

### WhatsApp con Meta

**API Cloud de WhatsApp** (`POST graph.facebook.com/{versión}/{id del número}/messages`) con `fetch`,
sin SDK, como Twilio en ADR 0011. WhatsApp no deja abrir una conversación con texto libre: cada
mensaje es una **plantilla aprobada por Meta**, así que los mensajes al teléfono dejaron de ser texto
(`SmsSender`) y ahora son mensajes con tipo (`PhoneSender` con `{ kind: 'otp', code }` o
`{ kind: 'invitation', url }`). Para SMS el texto es el mismo de antes.

- **Código de acceso:** plantilla de autenticación con botón "copiar código" (`tempora_codigo`). Va
  **primero por WhatsApp** (es lo que más se manda y ahí cuesta menos) y, si Meta lo rechaza, por SMS.
- **Invitación:** plantilla de utilidad con botón de enlace a `APP_URL/invitacion?token={{1}}`
  (`tempora_invitacion`); el mensaje solo manda el token. Va **primero por SMS**: llega a cualquier
  número, tenga o no WhatsApp, y se manda una sola vez por persona. WhatsApp es su respaldo.
- **"No me llegó":** que Meta acepte el mensaje no garantiza que llegue (si el número no tiene
  WhatsApp, Meta lo avisa después, por webhook). Por eso el frontend ofrece "mándamelo por SMS", que
  pide el código con `POST /api/auth/phone-number/send-otp?channel=sms`: ese canal va primero. El
  tope de envíos por número del preset de Axeda sigue igual.
- Configuración: `WHATSAPP_PROVIDER=meta`, `WHATSAPP_ACCESS_TOKEN` (usuario del sistema con permiso
  `whatsapp_business_messaging`), `WHATSAPP_PHONE_NUMBER_ID`, y opcionales la versión de la API
  (`v25.0`), los nombres de las plantillas y su idioma (`es_MX`). Sin WhatsApp todo sigue como antes.
- Los registros llevan el canal y el código de error de Meta (p. ej. 132001, plantilla inexistente),
  nunca el código de acceso ni el número.

## Consecuencias

- El frontend necesita un service worker que muestre la notificación (`showNotification(title, {
body, tag, data })`) y abra el aviso al tocarla, y pedir permiso de notificaciones en un momento que
  tenga sentido (no al abrir la app). Debe registrar la suscripción en cada inicio de sesión y quitarla
  al cerrar sesión.
- Cambiar las llaves VAPID invalida todas las suscripciones: cada navegador tiene que suscribirse otra
  vez. Se generan una vez y viven en las variables de la plataforma.
- Para WhatsApp hay que verificar el negocio en Meta, registrar el número y aprobar las dos
  plantillas. La URL base del botón de la invitación debe ser exactamente `APP_URL/invitacion?token=`.
- Falta, si se necesita: recibir el webhook de estado de Meta para reenviar por SMS sin que la persona
  lo pida, y preferencias para apagar las notificaciones por tipo de aviso.
