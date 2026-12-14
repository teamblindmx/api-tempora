# ADR 0034: Editar el nombre y cambiar el correo desde Mi perfil

- Estado: aceptada
- Fecha: 2026-12-13

## Contexto

El ADR 0025 dejó agregar un correo solo a quien entra por teléfono, y dejó cambiar un correo ya
confirmado "para cuando se pida". Dan lo pidió para Mi perfil, junto con editar el nombre.

## Decisión

- **Cambiar el correo** sigue en `/api/auth/change-email` de Better Auth, ahora para todos (se quita el 403
  `TEMPORA_EMAIL_ALREADY_SET`). Con un correo confirmado va en dos pasos, con
  `user.changeEmail.sendChangeEmailConfirmation`:
  1. Llega un enlace **al correo actual** para aprobar el cambio. Así quien tome un teléfono con la sesión
     abierta no se lleva la cuenta a su correo.
  2. Al aprobar, Better Auth manda el enlace **al correo nuevo**; el correo cambia cuando se abre.
  Quien entra por teléfono sigue como en el ADR 0025: un solo enlace, al correo nuevo.
- El frontend pide volver a `/cuenta?correo=aprobado`. Better Auth usa esa misma vuelta para el segundo
  enlace; `newEmailLink` la cambia a `correo=confirmado` en el que va al correo nuevo, la misma vuelta que
  al agregar un correo. Si un enlace vence, Better Auth vuelve con `&error=`.
- El correo de aprobación no lleva el correo nuevo ni otros datos, como los demás correos (solo el enlace).
- **Editar el nombre** usa `/api/auth/update-user` de Better Auth. Un gancho `before` pide que tenga algo
  escrito y máximo 100 caracteres (400 `TEMPORA_INVALID_NAME`).
- El tope de `/change-email` (3 cada 5 minutos por IP) no cambia.

## Consecuencias

- Reemplaza la parte del ADR 0025 que no dejaba cambiar un correo ya confirmado.
- Archivos: `src/auth/email-change.ts`, `src/auth/profile-name.ts`, opciones `user` y `emailVerification`
  en `auth.ts`, `sendEmailChangeApproval` en el `Mailer` y su texto en `mail/templates.ts`.
- Pruebas: `email-change.spec.ts`, `profile-name.spec.ts` y `test/agregar-correo.e2e-spec.ts`.
