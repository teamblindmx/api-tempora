# ADR 0025: Agregar un correo desde Mi cuenta

- Estado: aceptada; cambiar un correo ya confirmado, reemplazado por el ADR 0034
- Fecha: 2026-12-09

## Contexto

Quien se registra por teléfono (registro por GestorGlobal, invitación por WhatsApp o acceso con código)
no tiene correo: Axeda le pone uno de relleno, `<número>@phone.invalid`, sin verificar. Noel pidió que
esa persona pueda agregar su correo después, desde Mi cuenta del frontend.

## Decisión

- Se activa `/api/auth/change-email` de Better Auth (`user.changeEmail.enabled`) **sin**
  `updateEmailWithoutVerification`: el correo no cambia al pedirlo, sino cuando la persona abre el enlace
  que llega al correo nuevo. Así nadie se queda con un correo ajeno.
- Solo para cuentas con el correo de relleno: con uno real, el gancho `before` responde 403
  `TEMPORA_EMAIL_ALREADY_SET`. Cambiar un correo ya confirmado pediría confirmarlo también desde el
  anterior (`sendChangeEmailConfirmation`); queda para cuando se pida.
- Better Auth conserva el `emailVerified` de antes al aplicar el cambio (falso en estas cuentas). Un gancho
  de base de datos (`user.update.before`, solo en `/verify-email` y con correo real) lo marca confirmado:
  abrir el enlace ya prueba que el correo es suyo.
- Si el correo ya es de otra cuenta, Better Auth responde 200 y no manda nada (no revela quién tiene
  cuenta).
- Tope: 3 intentos cada 5 minutos por IP (cada intento manda un correo), igual que reenviar la confirmación.
- El enlace vuelve al frontend con el `callbackURL` relativo que mande el cliente (`/cuenta`), por
  `verificationLink`.

Con el correo confirmado, la persona puede crear una contraseña con "Olvidé mi contraseña" (Better Auth
crea la cuenta de contraseña si no la tenía) y entrar con correo y contraseña.

## Consecuencias

- Archivos: `src/auth/email-change.ts`, opciones `user`, `rateLimit` y `databaseHooks` en `auth.ts`.
- Pruebas: `email-change.spec.ts` y `test/agregar-correo.e2e-spec.ts`.
