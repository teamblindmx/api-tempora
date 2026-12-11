-- Avisos según el rol (ADR 0031): Recursos Humanos y el administrador reciben avisos propios, que genera
-- una revisión periódica. Algunos no son de una persona (un resumen de la sede, el límite del plan), así
-- que user_id puede quedar vacío. dedupe_key evita que la revisión repita un aviso.

ALTER TABLE app.notice ALTER COLUMN user_id DROP NOT NULL;
ALTER TABLE app.notice ADD COLUMN dedupe_key TEXT;
CREATE UNIQUE INDEX notice_dedupe_key ON app.notice (company_id, dedupe_key) WHERE dedupe_key IS NOT NULL;

ALTER TABLE app.notice DROP CONSTRAINT notice_kind;
ALTER TABLE app.notice ADD CONSTRAINT notice_kind CHECK (kind IN (
  'attendance-review', 'justification', 'overtime-limit', 'justification-dispute', 'site-change',
  'acting-leader', 'record-disagreement',
  'absence-streak', 'payroll-close', 'pending-consent', 'stale-invitation',
  'site-without-leader', 'no-daily-code', 'daily-summary', 'unusual-corrections', 'repeated-far-marks',
  'plan-limit'
));

ALTER TABLE app.notice DROP CONSTRAINT notice_target;
ALTER TABLE app.notice ADD CONSTRAINT notice_target CHECK (
  (kind = 'attendance-review' AND attendance_record_id IS NOT NULL AND justification_id IS NULL)
  OR (kind IN ('justification', 'justification-dispute') AND justification_id IS NOT NULL)
  OR (kind = 'overtime-limit' AND attendance_record_id IS NOT NULL AND justification_id IS NULL)
  OR (kind IN (
        'site-change', 'acting-leader', 'record-disagreement',
        'absence-streak', 'payroll-close', 'pending-consent', 'stale-invitation',
        'site-without-leader', 'no-daily-code', 'daily-summary', 'unusual-corrections', 'repeated-far-marks',
        'plan-limit')
      AND attendance_record_id IS NULL AND justification_id IS NULL)
);

-- Los avisos de una jornada, una justificación o un cambio siempre son de una persona.
ALTER TABLE app.notice ADD CONSTRAINT notice_person CHECK (
  user_id IS NOT NULL OR kind IN (
    'payroll-close', 'pending-consent', 'stale-invitation', 'site-without-leader', 'no-daily-code',
    'daily-summary', 'unusual-corrections', 'plan-limit')
);
