-- Marcaje sin conexión (ADR 0029): llave por líder y sede para los códigos de 10 minutos, y la
-- evidencia de cada entrada o salida que llegó tarde porque el teléfono no tenía señal.
-- AlterTable
ALTER TABLE "app"."attendance_record" ADD COLUMN     "check_in_clock" TEXT,
ADD COLUMN     "check_in_received_at" TIMESTAMPTZ(3),
ADD COLUMN     "check_out_clock" TEXT,
ADD COLUMN     "check_out_received_at" TIMESTAMPTZ(3),
ADD COLUMN     "offline_code_key_id" UUID;

-- CreateTable
CREATE TABLE "app"."offline_code_key" (
    "id" UUID NOT NULL,
    "company_id" TEXT NOT NULL,
    "site_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "secret" BYTEA NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "valid_until" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "offline_code_key_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "offline_code_key_company_id_site_id_valid_until_idx" ON "app"."offline_code_key"("company_id", "site_id", "valid_until");

-- CreateIndex
CREATE UNIQUE INDEX "offline_code_key_id_company_id_key" ON "app"."offline_code_key"("id", "company_id");

-- AddForeignKey
ALTER TABLE "app"."offline_code_key" ADD CONSTRAINT "offline_code_key_site_id_company_id_fkey" FOREIGN KEY ("site_id", "company_id") REFERENCES "app"."site"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "app"."attendance_record" ADD CONSTRAINT "attendance_record_offline_code_key_id_company_id_fkey" FOREIGN KEY ("offline_code_key_id", "company_id") REFERENCES "app"."offline_code_key"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------------------------
-- A mano (ADR 0029): reglas, aislamiento por compañía y permisos del rol de la API.

-- 32 bytes de secreto, y una vigencia que empieza después del alta.
ALTER TABLE app.offline_code_key ADD CONSTRAINT offline_code_key_secret CHECK (octet_length(secret) = 32);
ALTER TABLE app.offline_code_key ADD CONSTRAINT offline_code_key_window CHECK (valid_until > created_at);

-- Una entrada propia lleva exactamente un código: el que generó el servidor o uno sin conexión.
ALTER TABLE app.attendance_record DROP CONSTRAINT attendance_check_in_source;
ALTER TABLE app.attendance_record ADD CONSTRAINT attendance_check_in_source CHECK (
  (check_in_source = 'self' AND (daily_code_id IS NOT NULL) <> (offline_code_key_id IS NOT NULL)
      AND check_in_by IS NULL AND check_in_comment IS NULL)
  OR (check_in_source = 'manual' AND daily_code_id IS NULL AND offline_code_key_id IS NULL
      AND check_in_by IS NOT NULL AND coalesce(length(trim(check_in_comment)), 0) > 0)
);

-- Lo que llegó sin conexión dice cuándo llegó y qué tan creíble es la hora; solo lo marca el propio
-- trabajador, y nunca llega antes de haberse hecho.
ALTER TABLE app.attendance_record ADD CONSTRAINT attendance_check_in_offline CHECK (
  (check_in_received_at IS NULL) = (check_in_clock IS NULL)
  AND (check_in_clock IS NULL OR (check_in_clock IN ('ok', 'mismatch', 'unverified')
      AND check_in_source = 'self'))
);
ALTER TABLE app.attendance_record ADD CONSTRAINT attendance_check_out_offline CHECK (
  (check_out_received_at IS NULL) = (check_out_clock IS NULL)
  AND (check_out_clock IS NULL OR (check_out_clock IN ('ok', 'mismatch', 'unverified')
      AND check_out_source = 'self'))
);

ALTER TABLE app.offline_code_key ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.offline_code_key FORCE  ROW LEVEL SECURITY;
CREATE POLICY company_isolation ON app.offline_code_key
  USING (company_id = app.current_company_id()) WITH CHECK (company_id = app.current_company_id());

-- Las llaves no se cambian ni se borran: una vencida sigue sirviendo para comprobar los marcajes viejos.
GRANT SELECT, INSERT ON app.offline_code_key TO tempora_app;
