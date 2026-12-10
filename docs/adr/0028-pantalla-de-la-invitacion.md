# ADR 0028: La pantalla del enlace de la invitación

- Estado: aceptada
- Fecha: 2026-12-10

## Contexto

El enlace de una invitación (`APP_URL/invitacion?token=…`) llevaba a una pantalla sin construir. Axeda solo
trae `POST /axeda/invitation/accept`, que pide la sesión del dueño verificado del correo o del número al que
llegó la invitación. Antes de entrar no hay forma de saber qué invitación es, a quién va ni si ese contacto
ya tiene cuenta. Y quien recibe una invitación por correo sin tener cuenta tendría que registrarse, confirmar
el correo con otro mensaje y volver al enlace.

## Decisión

Un plugin de Better Auth (`src/auth/invitation-plugin.ts`):

- `GET /api/auth/tempora/invitation?token=` (sin sesión, 30 por minuto por IP) responde el canal, el
  contacto, el negocio y el lugar (los mismos textos que el mensaje, ADR 0027), el nombre de quien invitó
  (si no es un número), los nombres de los roles, el vencimiento y si el contacto ya tiene cuenta. Un token
  inventado, alterado, vencido, aceptado o cancelado responde siempre 400 `AXEDA_INVITATION_INVALID`; el
  secreto se compara en tiempo constante.
- `POST /api/auth/tempora/invitation/sign-up` `{ token, name, password }` (5 cada 5 minutos por IP), solo
  para invitaciones por correo: crea la cuenta con el correo ya confirmado (el enlace llegó a ese correo),
  con contraseña, y abre la sesión. Si el correo ya tiene cuenta responde 400 `TEMPORA_ACCOUNT_EXISTS`.
- Las invitaciones por teléfono no necesitan ruta: se entra con el código (que crea la cuenta) y se acepta.

El frontend (`/invitacion`) muestra la invitación y, según el caso, pide el código al teléfono (con el
nombre si la cuenta es nueva), la contraseña del correo o crear la cuenta; después acepta y va al inicio.
Con otra cuenta abierta ofrece cerrar sesión.

## Consecuencias

- Quien tiene el token sabe si el contacto ya tiene cuenta. El token es un secreto de 256 bits que solo
  llega a ese contacto, así que no sirve para averiguar cuentas de otros.
- La invitación no se consume al verla: solo `accept` la cierra.
