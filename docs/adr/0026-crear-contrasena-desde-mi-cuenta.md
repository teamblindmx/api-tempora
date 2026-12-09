# ADR 0026: Crear la contraseña desde Mi cuenta

- Estado: aceptada
- Fecha: 2026-12-09

## Contexto

Quien entra por teléfono (registro por GestorGlobal, invitación por WhatsApp o acceso con código) no tiene
contraseña y nunca se le pide una. Aunque agregue y confirme su correo (ADR 0025), no puede entrar con
correo y contraseña. Better Auth trae `setPassword` solo para el servidor y `/change-password`, que pide
la contraseña actual.

## Decisión

Un plugin pequeño de Better Auth (`src/auth/password-plugin.ts`), con sesión:

- `GET /api/auth/tempora/password-status` responde `{ hasPassword }`. El frontend ofrece "Crear
  contraseña" o "Cambiar contraseña".
- `POST /api/auth/tempora/password` con `{ newPassword }` la crea con la longitud del registro (12 a 128).
  Si ya tiene una responde 400 `PASSWORD_ALREADY_SET`: para cambiarla se usa `/change-password`, que pide
  la actual. Tope: 5 cada 5 minutos por IP.

Recuperar la contraseña por correo o por WhatsApp también la crea si no existía; esto es para quien ya
está dentro y no la olvidó, sino que nunca la tuvo.

## Consecuencias

- Mi cuenta tiene la sección "Contraseña". Sin correo propio se explica que primero hay que agregarlo
  para entrar con contraseña; crearla de todos modos no estorba.
- Pruebas: `test/contrasena.e2e-spec.ts`.
