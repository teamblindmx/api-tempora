# ADR 0030: Constancia del registro de jornada, acuerdo del registro y conformidad del trabajador

- Estado: aceptada (formato y conformidad elegidos por Noel el 2026-12-10)
- Fecha: 2026-12-10

## Contexto

Desde el 1 de enero de 2027 el artículo 132, fracción XXXIV, de la LFT obliga a registrar de manera
electrónica la jornada de cada persona trabajadora (inicio y fin) y a entregarla a la autoridad cuando la
pida. El registro "hará prueba plena si se acredita que fue acordado" entre la persona y el patrón. Multa:
250 a 5,000 UMA (art. 994, fracc. IV Bis). Al 10 de diciembre de 2026 la STPS no ha publicado las
disposiciones generales; ha dicho que no fijará formato ni plataforma y que pide originalidad,
trazabilidad e inviolabilidad. Conservación: la regla del art. 804 (el último año y uno después de
terminada la relación). Nada oficial dice cómo registrar descansos, correcciones o la conformidad.

Tempora ya guarda cada marca con la hora del servidor, cómo se hizo (código, sin conexión, a mano), las
correcciones con la hora anterior y la nueva, las justificaciones y sus disputas, y la auditoría. Faltaba
una forma de entregarlo y de que la persona diga que está de acuerdo.

## Decisión

**Constancia en PDF con folio y huella.** `GET {sites|businesses|companies}/:id/attendance/certificate`
(`report:export`, hasta 62 días, `?userId=` para una sola persona). Carta horizontal:

- Portada: patrón, alcance, periodo, folio, quién la pidió y cuándo, base legal, cómo se registra (hora
  del servidor; sin conexión, hora del teléfono comprobada; marcas del líder con comentario; nada se
  borra) y que **Tempora no registra pausas ni descansos dentro de la jornada**. Con varias personas,
  una tabla con días, horas, marcas a mano o corregidas, acuerdo y conformidad de cada una.
- Por persona: si aceptó el acuerdo del registro (versión, hora, IP); sus jornadas con entrada, salida,
  cómo se registró cada una, horas, retardo y horas extra; la **bitácora** (marcas del líder, marcas sin
  conexión, correcciones con antes y después, revisiones: quién, cuándo y por qué); justificaciones y
  disputas; autorizaciones de horas extra; su conformidad; y líneas de firma para imprimir.
- Folio `TEM-000123`, en cada página. La API lo reserva con `nextval` antes de armar el PDF; si algo falla
  después queda un hueco en la numeración, que no es un problema. La tabla `record_certificate` guarda
  alcance, periodo, quién y cuándo, y la **huella SHA-256** del archivo tal como se entregó (solo
  inserción). `GET .../record-certificates/:folio` (compañía o negocio) devuelve esos datos para
  comprobar un archivo: el frontend calcula la huella del PDF en el navegador y la compara.
- El Excel y el PDF de nómina (ADR 0020) no cambian; la constancia reutiliza sus datos
  (`ExportService.gather`).

**Acuerdo del registro electrónico.** `GET/POST sites/:siteId/record-agreement[/accept]`
(`attendance:mark`), igual que el aviso de privacidad: por compañía y versión
(`RECORD_AGREEMENT_VERSION`, por omisión `2026-12-borrador`; el texto vive en el frontend), con hora, IP
y navegador, solo inserción y auditoría (`record-agreement.accept`). **No bloquea el marcado** en la API:
el frontend lo pide al entrar, y la constancia dice si la persona lo aceptó.

**Mi constancia y conformidad.** El trabajador baja la suya (`GET sites/:siteId/attendance/me/certificate`,
sus jornadas en todas las sedes de la compañía; alcance `self`), ve las que ha pedido
(`GET .../me/certificates`) y responde cada una una vez
(`POST .../me/certificates/:folio/conformity`, `{ agrees, comment }`; comentario obligatorio si no está
de acuerdo; 409 `TEMPORA_CONFORMITY_ALREADY_GIVEN` si ya respondió). Para cambiar su respuesta genera otra
constancia del periodo. Si no está de acuerdo, los líderes de la sede reciben el aviso nuevo
`record-disagreement` (con folio, periodo y comentario) y su notificación push. Las constancias
siguientes que tocan esos días muestran la respuesta, y si hubo cambios (marcas o correcciones) después
de ella.

## Consecuencias

- Migración `constancia_de_jornada`: `record_agreement`, `record_certificate` (con su secuencia) y
  `record_conformity`, con RLS forzado, CHECK y solo `SELECT, INSERT` para la API. El aviso acepta el
  tipo `record-disagreement`.
- Variable nueva `RECORD_AGREEMENT_VERSION`; súbela cuando el abogado revise el texto del acuerdo.
- Una constancia de sede solo incluye a quien tiene jornadas en el periodo; las faltas sin jornada no
  salen como fila (siguen en el calendario y en las justificaciones de falta).
- Si la STPS publica un formato o campos obligatorios, se ajusta el PDF; el modelo ya guarda lo que hoy
  se espera (inicio, fin, trazabilidad de cambios y acuerdo).
- Pendiente: el texto del acuerdo debe revisarlo un abogado; registrar pausas o comidas dentro de la
  jornada sería otra decisión.
