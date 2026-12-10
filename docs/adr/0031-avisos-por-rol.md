# ADR 0031: Avisos según el rol y revisión periódica

- Estado: aceptada (Noel aprobó la lista de avisos por rol el 2026-12-10; los umbrales son propuestos)
- Fecha: 2026-12-10

## Contexto

Los avisos (ADR 0015, 0018, 0019, 0021, 0030) nacían de un evento de la sede (una jornada por revisar,
una justificación, el tope de horas extra, una disputa, un cambio de sede o de encargado, un desacuerdo
con la constancia) y los veía cualquiera con `attendance:read` en la sede. El push llegaba al líder y al
encargado, y en una disputa también a quien podía decidirla. Recursos Humanos y el administrador veían
los retardos del día, que no son suyos, y no tenían avisos de lo que sí les toca.

## Decisión

**Tres grupos por sede** (`src/modules/push/notice-audience.ts`), según las asignaciones vigentes que
cubren la sede (en ella, su negocio o su compañía); cada asignación cuenta en uno solo:

- **Administrador**: rol con `site:manage` (propietario, administrador de compañía o de negocio).
- **Recursos Humanos**: rol con `justification:arbitrate` que no administra sedes.
- **Sede**: asignado en la sede con `attendance:read` (líder y encargado).

Si la sede no tiene a nadie de RH, lo de RH le llega al administrador.

**Cada tipo de aviso es de uno o más grupos.** El push va solo a ese grupo y la lista de avisos
(`GET sites/:id/notices`, y "Ya lo vi") muestra a cada quien solo sus tipos. Quien no está en ningún grupo
(un rol hecho a la medida) los ve todos.

| Aviso                                                        | Grupo         | Cuándo                                                                                                                 |
| ------------------------------------------------------------ | ------------- | ---------------------------------------------------------------------------------------------------------------------- |
| attendance-review, justification, site-change, acting-leader | Sede          | como antes                                                                                                             |
| overtime-limit, record-disagreement                          | Sede y RH     | como antes                                                                                                             |
| justification-dispute                                        | RH            | como antes (ya no le llega al líder)                                                                                   |
| absence-streak                                               | RH            | 3 días laborables seguidos sin jornada, comisión ni justificación (hasta ayer)                                         |
| payroll-close                                                | RH            | los dos últimos días de la semana de nómina, si hay jornadas por revisar                                               |
| pending-consent                                              | RH            | personas con más de 3 días en la sede sin aceptar el aviso de privacidad o el acuerdo del registro; una vez por semana |
| stale-invitation                                             | RH            | invitaciones a la sede vigentes con más de 3 días sin aceptarse; una vez por semana                                    |
| site-without-leader                                          | Administrador | sede con personas y sin líder ni encargado; una vez por semana                                                         |
| no-daily-code                                                | Administrador | día laborable, 30 minutos después de la entrada, sin código ni marcas                                                  |
| daily-summary                                                | Administrador | una hora después del cierre (19:00 sin horario), si hubo faltas o quedan jornadas por revisar                          |
| unusual-corrections                                          | Administrador | 5 o más marcajes manuales y correcciones en la sede en 7 días                                                          |
| repeated-far-marks                                           | Administrador | una persona con 3 o más marcas fuera del radio o sin ubicación en 7 días                                               |
| plan-limit                                                   | Administrador | 90 % y 100 % de `trabajadores_activos` o `sedes_activas`; uno por nivel y mes, en la primera sede                      |

**Revisión periódica** (`NoticeSweep`): cada 15 minutos, por compañía (no las bloqueadas) y sede activa
configurada. Los umbrales viven en `rules/notice-sweep.ts` (`SWEEP`). Cada aviso lleva `dedupe_key`, única
por compañía: correr dos veces, o en dos instancias, no lo repite. En pruebas no corre sola.

**Migración** `20261211180000_avisos_por_rol`: `notice.user_id` puede ser null (avisos de la sede o de la
compañía; el CHECK `notice_person` lo permite solo en esos tipos), columna `dedupe_key` con índice único
parcial, y los CHECK de tipo y destino con los tipos nuevos. En la API, `person` del aviso es nullable.

## Consecuencias

- El líder deja de recibir la disputa; RH deja de ver los retardos; el administrador ve solo lo suyo.
- Los avisos de la revisión no se cierran solos cuando la causa desaparece (p. ej. ya se generó el
  código): se atienden con "Ya lo vi". Las claves semanales evitan que se acumulen.
- `stale-invitation` solo cuenta invitaciones a la sede, no a un negocio o a la compañía.
- Cambiar un umbral es cambiar `SWEEP`; si Noel quiere ajustarlos por compañía, irían a
  `company_settings`.
