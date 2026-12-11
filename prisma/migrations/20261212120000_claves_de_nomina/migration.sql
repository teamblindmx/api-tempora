-- Archivos para el sistema de nómina (ADR 0032): el número de cada persona en CONTPAQi Nóminas o Aspel NOI
-- y las claves de incidencia de la compañía.

ALTER TABLE app.employee_profile ADD COLUMN payroll_code TEXT;
ALTER TABLE app.employee_profile ADD CONSTRAINT employee_profile_payroll_code_format
  CHECK (payroll_code IS NULL OR payroll_code ~ '^[A-Za-z0-9_.-]{1,20}$');
CREATE UNIQUE INDEX employee_profile_payroll_code_key ON app.employee_profile (company_id, payroll_code)
  WHERE payroll_code IS NOT NULL;

ALTER TABLE app.company_settings ADD COLUMN payroll_codes JSONB NOT NULL DEFAULT '{}'::jsonb;
