# ADR 0024: Invitaciones y recuperar la contraseña por WhatsApp

- Estado: propuesta (para revisión de Noel)
- Fecha: 2026-12-09

## Contexto

ADR 0021 dejó WhatsApp (API Cloud de Meta) como primer canal del código de acceso, pero la invitación
salía primero por SMS y recuperar la contraseña solo se podía por correo. Noel pidió que las
invitaciones y el restablecimiento de contraseña también salgan por WhatsApp: cuesta menos que un SMS
y es lo que la gente usa.

## Decisión

### Invitaciones

- Van **primero por WhatsApp** (plantilla `tempora_invitacion`) y el SMS queda de respaldo si Meta
  rechaza el envío.
- `INVITATION_PHONE_CHANNEL=sms` regresa al orden anterior sin tocar código, por si se ve que muchas
  invitaciones no llegan (Meta acepta el mensaje aunque el número no tenga WhatsApp y lo avisa después,
  por webhook, que aún no se recibe). Mientras tanto, el administrador puede reenviarla.

### Recuperar la contraseña por WhatsApp

- Se usa lo que trae el plugin `phoneNumber` de Better Auth: `POST /api/auth/phone-number/request-password-reset`
  `{ phoneNumber }` manda un código de 6 dígitos y `POST /api/auth/phone-number/reset-password`
  `{ phoneNumber, otp, newPassword }` guarda la contraseña nueva. Mismas reglas que el código de acceso
  (5 minutos, 3 intentos) y que la contraseña (12 a 128 caracteres); cierra las sesiones.
- El código va con la **misma plantilla de autenticación** que el de acceso (`tempora_codigo`): Meta fija
  el texto de las plantillas de autenticación, así que no hace falta otra. Por SMS el texto sí dice que es
  para una contraseña nueva. `?channel=sms` pone el SMS primero, como en el acceso.
- Solo para una cuenta con el celular **verificado**. Better Auth responde `{ status: true }` exista o no;
  el envío cuenta en el mismo tope por número del preset de Axeda (5 por hora) y, si se pasa o fallan
  todos los canales, no responde error (un 429 o un 500 solo para números con cuenta revelaría quién la
  tiene): lo registra sin el código ni el número.
- Quien entra con correo registra su celular con `send-otp` y `verify` con `updatePhoneNumber: true`
  (con sesión, pantalla "Mi cuenta" del frontend). Un número que ya es de otra cuenta se rechaza
  (`PHONE_NUMBER_EXIST`). Quien solo tiene teléfono entra con código y no necesita contraseña.

## Consecuencias

- Plantillas en Meta: sigue habiendo dos (`tempora_codigo` y `tempora_invitacion`).
- Falta, si se necesita: recibir el webhook de estado de Meta para reenviar por SMS una invitación que no
  llegó, sin que nadie lo pida.
