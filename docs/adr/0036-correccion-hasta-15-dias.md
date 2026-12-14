# ADR 0036: Corrección de horas hasta 15 días atrás

- Estado: aceptada
- Fecha: 2026-12-14
- Reemplaza: el límite de 31 días del ADR 0015 (el resto del ADR 0015 sigue vigente)

## Contexto

El ADR 0015 dejaba corregir la hora de una jornada hasta 31 días atrás, pensando en un periodo de nómina
largo. Dan pidió acotarlo a 15 días: una corrección vieja cambia horas que ya se pagaron, y en la práctica
los errores se notan en la misma quincena.

## Decisión

- `CORRECTION_MAX_DAYS_BACK` pasa de 31 a 15 (`rules/correction.ts`). Una jornada de hace más de 15 días
  (en la zona de la sede) responde 422 `TEMPORA_CORRECTION_INVALID` con "Solo se corrigen jornadas de los
  últimos 15 días".
- La cola de "Jornadas por revisar" (`GET .../attendance/review`) usa el mismo rango por omisión: muestra
  lo que todavía se puede corregir. Con `from` y `to` se pueden pedir días más viejos.
- No cambian otros plazos: las justificaciones siguen en 31 días (`JUSTIFICATION_MAX_DAYS_BACK`) y las
  salidas pendientes que se cierran a mano tampoco.

## Consecuencias

- La app lee el mismo número (`CORRECTION_DAYS` en `site-day.ts`) para no ofrecer "Corregir hora" en una
  jornada que la API va a rechazar.
- Pruebas: `rules/correction.spec.ts` y `test/review.e2e-spec.ts`.
