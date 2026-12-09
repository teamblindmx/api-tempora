# ADR 0027: La invitación por teléfono dice qué negocio invita y a qué sede

- Estado: aceptada
- Fecha: 2026-12-09

## Contexto

La invitación por WhatsApp (plantilla `tempora_invitacion`, ADR 0024) y su SMS de respaldo solo llevaban
el enlace. Quien la recibe no sabe quién lo invita, y un mensaje con un enlace de un remitente desconocido
genera desconfianza. Además, si el envío falla Axeda responde 502, que Cloudflare cambia por su propia
página sin CORS: el frontend veía "no hay conexión".

## Decisión

- `src/auth/invitation-place.ts` busca los nombres según el alcance de la invitación: en una sede, el
  negocio de la sede (o la compañía si la sede no tiene negocio) y `sede <nombre>`; en un negocio o en la
  compañía, su nombre y `todas sus sedes`. Si no encuentra nada usa `Tempora` y `todas las sedes`; nunca
  falla. Los nombres se cortan a 60 caracteres.
- La plantilla de Meta lleva dos variables en el cuerpo: `{{1}}` negocio y `{{2}}` lugar. El botón de URL
  sigue llevando solo el token. Cuerpo sugerido (Meta no acepta que empiece o termine con una variable):
  "Hola. {{1}} te invitó a registrar tu jornada en Tempora ({{2}}). Toca el botón para aceptar la
  invitación; el enlace es personal."
- El SMS: `Tempora: <negocio> te invitó a registrar tu jornada (<lugar>). Acepta aquí: <enlace>`.
- `src/common/no-gateway-status.ts` cambia toda respuesta 502 o 504 de la API a 503, para que el
  frontend reciba el cuerpo con su código (`AXEDA_DELIVERY_FAILED`) y los encabezados CORS. La
  invitación ya quedó creada y puede reenviarse.

## Consecuencias

- La plantilla `tempora_invitacion` debe volver a aprobarse en Meta con el cuerpo nuevo; mientras no esté
  aprobada, el envío por WhatsApp falla y se usa el SMS.
- Un 503 de la API ya no distingue entre "no hay servicio" y "un proveedor externo falló"; el código del
  cuerpo lo dice.
