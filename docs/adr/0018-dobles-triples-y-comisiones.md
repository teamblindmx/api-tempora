# ADR 0018: Horas extra dobles y triples, semana de nómina y comisiones

- Estado: propuesta (para revisión de Noel)
- Fecha: 2026-12-03

## Contexto

Semana 9 del plan, ahora que el piloto se saltó y la API se termina completa antes del 1 de enero.
Falta separar las horas extra en dobles y triples (regla 15), avisar cuando alguien se acerque al tope
de dobles (PRD, "Should") y las comisiones (regla 11: "el líder marca a alguien en comisión con motivo
y hora; cuenta como jornada trabajada y no genera retardo ni ausencia"). Las reglas de pago siguen
pendientes de validar con un laboralista (pendientes legales): aquí solo se cuentan minutos.

## Decisión

**Dobles y triples.** Por persona y **semana de nómina**: dobles hasta 3 horas por día y 9 por semana;
lo demás, triples (LFT art. 66 a 68, como lo dice la regla 15). Cuentan **todas** las horas extra
trabajadas, autorizadas o no, porque se pagan aunque no estuvieran autorizadas (referencia de reglas
de pago); la respuesta muestra aparte cuántas fueron autorizadas. El tope es de la persona, así que
se suman sus jornadas en todas las sedes de la compañía, cada una con el horario de su sede. Una
salida pendiente no cuenta (no se sabe cuánto fue); una jornada abierta cuenta hasta ahora y se marca
`inProgress`. No se guarda: se calcula al consultar o exportar.

**Semana de nómina.** Nueva tabla `company_settings` con `payroll_week_start` (0 = domingo ... 6 =
sábado), **lunes por omisión**. Es de la compañía porque la nómina lo es; la cambia quien tenga
`settings:manage` (solo el administrador de compañía). Cambiarla cambia también cómo se separan las
semanas pasadas al consultarlas.

**Aviso de tope.** Al registrar una salida (propia, manual o corregida) se calcula la semana de la
persona sin contar jornadas abiertas. Si le quedan **60 minutos dobles o menos**, aviso
`overtime-limit` con `detail: ['near']`; si ya tiene triples (por día o por semana), `['reached']`.
Uno por persona y semana (`work_date` = inicio de la semana, índice único entre los pendientes): sube
de `near` a `reached` y no se repite un nivel ya avisado, aunque se haya atendido. Para ver antes de
autorizar cuántas dobles le quedan a alguien: `GET /sites/:siteId/overtime/week`.

**Comisiones.** Tabla `commission`: persona, día, `starts_at`, `ends_at` (null = hasta el cierre),
motivo, quién y cuándo. Una vigente por persona y día; no se borra, se **cancela** con motivo. La marca
el **líder** (`commission:assign`), no el encargado, ni a sí mismo, solo a quien está en su sede, de 7
días antes a 7 después. Efectos:

- **Retardo**: si la comisión empezó a más tardar en la entrada oficial más la tolerancia, el retardo
  no cuenta. El registrado al entrar se conserva (es lo que pasó) y la jornada trae `late: false`,
  `lateExcused: true`. Así, cancelar la comisión lo devuelve sin reescribir nada. Una comisión de la
  tarde no excusa llegar tarde en la mañana.
- **Falta**: un día en comisión sin jornada sale en el panel como `commission` (no cuenta en
  `missing`) y en el calendario como `commission` (`commissionDays`).
- **Salida**: si está en comisión por el resto del turno, la salida anticipada no pide motivo (se usa
  "En comisión: ...") y no va a revisión por horario.
- **Excel**: columna "Comisión" en cada jornada, "Días en comisión sin jornada" en el resumen y una
  hoja "Comisiones" con las horas de cada una (hasta `ends_at` o el cierre).

## Consecuencias

- Migración `horas_extra_dobles_y_comisiones`: dos tablas con RLS forzado, CHECK y sin `DELETE`; el
  CHECK de `notice` acepta el tipo nuevo.
- Dos permisos nuevos: `settings:manage` (administrador de compañía) y `commission:assign` (líder y
  administradores). Axeda los sincroniza al arrancar.
- La respuesta de jornada gana `lateExcused` y `commission`; el panel, `status: 'commission'` y
  `summary.commission`; el calendario, `commission` por día y `totals.commissionDays`; `me`, la
  comisión de hoy. El frontend debe tratar `commission` como un estado más.
- Pendiente de validar con el laboralista: si las horas extra en un descanso o festivo trabajado se
  separan igual (hoy sí) y si el tope de 3 horas diarias aplica como corte de dobles.
