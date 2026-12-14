# ADR 0032: Archivos de incidencias para CONTPAQi Nóminas y Aspel NOI

- Estado: aceptada (Noel pidió la exportación el 2026-12-11; formato por validar con un cliente)
- Fecha: 2026-12-11

## Contexto

Tempora ya exporta la asistencia en Excel y PDF para nómina (ADR 0018, 0020). Quien hace la nómina
la vuelve a capturar en su sistema, casi siempre CONTPAQi Nóminas o Aspel NOI. Ninguno publica un
formato fijo de importación de incidencias:

- CONTPAQi captura incidencias en la prenómina con su hoja de Excel (pestaña ExportarDYH: código de
  empleado, día y una captura como "1FINJ" o "1RET") o a mano.
- NOI importa movimientos y faltas desde un libro de Excel con un asistente que asocia cada columna a un
  campo ("Crear nueva definición").

En los dos, cada empresa da de alta sus propios tipos de incidencia (CONTPAQi) o conceptos (NOI), y el
empleado se identifica por su número en el sistema, que Tempora no tenía.

## Decisión

- **Número de empleado en nómina**: `employee_profile.payroll_code` (hasta 20 letras, números, punto o
  guion), único en la compañía (`TEMPORA_PAYROLL_CODE_TAKEN`). Se captura en la ficha
  (`PUT .../employees/:userId { payrollCode }`).
- **Claves de incidencia de la compañía**: `company_settings.payroll_codes` (JSON). Ocho incidencias:
  falta injustificada (FINJ), falta justificada (FJUS), retardo (RET), horas dobles (HE2), horas triples
  (HE3), domingo trabajado (PDOM), descanso trabajado (DDT) y festivo trabajado (DFT). Las de omisión no
  son de ningún sistema: hay que poner las de la empresa. `GET/PUT companies/:id/settings`.
- **Archivo**: `GET {sites|businesses|companies}/:id/attendance/export/payroll?system=contpaqi|noi&from&to`
  (`report:export`, hasta 62 días). Reglas puras en `rules/payroll-incidences.ts`:
  - Falta: día laborable (según cuadrilla y festivos) sin jornada en ninguna sede ni comisión, desde que la
    persona entró a la sede y hasta ayer. Justificada si su justificación de falta está aprobada.
  - Retardo: el de la jornada, salvo que lo excuse una comisión o una justificación de retardo aprobada.
  - Horas dobles y triples del día (regla 15), domingo, descanso y festivo trabajados.
  - Las faltas se cuentan para quien hoy está asignado a las sedes del alcance; quien ya se fue solo
    aparece con sus jornadas.
- **CONTPAQi**: hojas "Días y horas" (una fila por incidencia y día: código, fecha, valor, abreviatura y
  captura "1FINJ"), "Totales", "Revisar" y "Claves" con los pasos.
- **NOI**: hojas "Movimientos" (NumTrabajador, Clave, Cantidad por concepto del periodo), "Faltas"
  (NumTrabajador, Fecha, Dias, Clave), "Totales", "Revisar" y "Claves".
- "Revisar" lista quien no tiene número de empleado, justificaciones sin decidir, jornadas sin salida y
  jornadas por revisar. Queda en la auditoría (`attendance.export` con `format: contpaqi|noi`).
- **Resumen antes de descargar**: `GET {sites|businesses|companies}/:id/attendance/export/preview?from&to`
  (`report:export`, hasta 62 días) devuelve personas, jornadas, las ocho incidencias sumadas (días u horas)
  y lo de "Revisar" con su tipo (`no-code`, `pending-justification`, `open-record`, `review`) y sus días.
  No genera archivo ni deja rastro en la auditoría.

## Consecuencias

- Antes de usarlo con un cliente hay que probar la importación en su CONTPAQi o NOI con sus claves; si su
  sistema pide otras columnas, se ajustan las hojas aquí.
- Solo días y horas, nunca dinero (regla 17).
