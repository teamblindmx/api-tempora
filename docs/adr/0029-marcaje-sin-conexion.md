# ADR 0029: Marcaje sin conexión

- Estado: aceptada (implementada y cubierta por las pruebas e2e)
- Fecha: 2026-12-10

## Contexto

Hay sedes sin señal (obras, sótanos, ranchos). Hasta ahora el código del día lo generaba el servidor
(ADR 0012) y la entrada exigía conexión. Noel eligió que el teléfono del líder calcule los códigos sin
internet y que el trabajador marque sin señal; el servidor comprueba todo cuando el marcaje llega.

## Decisión

- **Llave por líder y sede** (`app.offline_code_key`, 32 bytes). Quien tiene `daily-code:show` la pide con
  `POST /sites/:siteId/daily-code/offline-key`; la PWA la guarda en el teléfono. Vale 30 días y la API da
  otra cuando le quedan menos de 7 (la anterior sigue valiendo hasta vencer). El trabajador nunca la
  recibe. No se borra: es la evidencia de cada entrada. La auditoría registra el alta, nunca la llave.
- **Código de 10 minutos**: TOTP (RFC 6238, HMAC-SHA1, 6 dígitos, pasos de 600 s). Se acepta el paso de la
  hora del marcaje, el anterior y el siguiente (relojes de dos teléfonos). No sirve para "entrada tardía":
  un código viejo de hoy serían 144 posibles por día, demasiado fácil de adivinar.
- La **entrada normal** en línea también lo acepta (líder sin señal, trabajador con señal). La jornada
  apunta a la llave (`offline_code_key_id`) en lugar de a `daily_code`; un CHECK exige exactamente uno.
- **Marcajes que llegan después**: `POST /sites/:siteId/attendance/offline/check-in` y `offline/check-out`
  con `capturedAt` (hora del teléfono) y `clock`. Mismas reglas que en línea, a esa hora: retardo, salida
  anticipada con motivo, horario, comisión. Con un código del servidor de hoy ya vencido a esa hora cuenta
  como entrada tardía; el código tuvo que existir ya a esa hora.
- Siempre quedan **"por revisar"** (`entry:offline` / `exit:offline`) y guardan cuándo llegaron
  (`check_in_received_at`, `check_out_received_at`).
- **Hora del teléfono** (`check_in_clock`, `check_out_clock`): `mismatch` agrega `entry:clock` o
  `exit:clock` si la app vio la hora moverse hacia atrás, si el marcaje es anterior a la última hora del
  servidor que vio el teléfono, o si es más tardío de lo que permite el reloj monotónico
  (`performance.now()` entre el marcaje y el envío). `unverified` si la app se cerró y no había visto al
  servidor. El monotónico de muchos teléfonos se detiene al dormir, así que solo acota hacia adelante; la
  entrada la acota el código (10 minutos).
- **Plazo de 72 horas**. Después, 422 `TEMPORA_OFFLINE_TOO_OLD` y lo registra el líder a mano. Una hora del
  futuro (más de 2 min) o una salida antes de la entrada, 422 `TEMPORA_OFFLINE_TIME_INVALID`.
- **Código incorrecto** (decisión de Noel, 2026-12-10): se rechaza (422 `TEMPORA_CODE_INVALID`); el teléfono
  le avisa al trabajador que su líder registre la entrada a mano. No se guarda una jornada sin prueba de
  que estuvo en la sede, porque una jornada no se puede borrar.
- 409 de "ya registrada" se da por enviado (por ejemplo, el líder lo marcó a mano mientras tanto).
- La entrada sin conexión comparte el tope de 10 intentos por minuto de la entrada.

## Consecuencias

- La PWA guarda en el teléfono (72 h) la sesión, los permisos, la sede, el aviso y Mi jornada para abrir
  sin señal, y una cola de marcajes que envía en orden al abrir, al volver a la app, al volver la conexión
  y cada 30 s. Al salir de la cuenta se borra el caché y la llave del líder (la cola no: es de la persona).
- iPhone no permite envío en segundo plano: un aviso en Mi jornada y el globito del ícono le recuerdan
  abrir Tempora. El trabajador debe haber abierto la app con señal al menos una vez en ese teléfono.
- Quien controla su teléfono puede falsear lo que la app dice del reloj; por eso todo marcaje sin conexión
  va a revisión. Si un líder deja de serlo, su llave sigue calculando códigos hasta que vence (máximo 30
  días); esos marcajes también van a revisión. Falta un botón para revocar una llave antes.
