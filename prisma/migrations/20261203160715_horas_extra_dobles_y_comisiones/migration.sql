-- Semana 9: horas extra dobles y triples, semana de nómina por compañía, comisiones (regla 11) y
-- aviso al acercarse al tope de dobles (ADR 0018). La parte de abajo (CHECK, RLS y permisos) se
-- escribió a mano.
-- CreateTable
CREATE TABLE "app"."company_settings" (
    "company_id" TEXT NOT NULL,
    "payroll_week_start" INTEGER NOT NULL DEFAULT 1,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "updated_by" TEXT,

    CONSTRAINT "company_settings_pkey" PRIMARY KEY ("company_id")
);

-- CreateTable
CREATE TABLE "app"."commission" (
    "id" UUID NOT NULL,
    "company_id" TEXT NOT NULL,
    "site_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "work_date" DATE NOT NULL,
    "starts_at" TIMESTAMPTZ(3) NOT NULL,
    "ends_at" TIMESTAMPTZ(3),
    "reason" TEXT NOT NULL,
    "assigned_by" TEXT NOT NULL,
    "assigned_at" TIMESTAMPTZ(3) NOT NULL,
    "cancelled_at" TIMESTAMPTZ(3),
    "cancelled_by" TEXT,
    "cancel_reason" TEXT,

    CONSTRAINT "commission_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "commission_company_id_site_id_work_date_idx" ON "app"."commission"("company_id", "site_id", "work_date");

-- CreateIndex
CREATE INDEX "commission_company_id_user_id_work_date_idx" ON "app"."commission"("company_id", "user_id", "work_date");

-- CreateIndex
CREATE UNIQUE INDEX "commission_id_company_id_key" ON "app"."commission"("id", "company_id");

-- AddForeignKey
ALTER TABLE "app"."commission" ADD CONSTRAINT "commission_site_id_company_id_fkey" FOREIGN KEY ("site_id", "company_id") REFERENCES "app"."site"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;


ALTER TABLE app.company_settings ADD CONSTRAINT company_settings_week_start
  CHECK (payroll_week_start BETWEEN 0 AND 6);

ALTER TABLE app.commission ADD CONSTRAINT commission_reason CHECK (length(trim(reason)) >= 5);
ALTER TABLE app.commission ADD CONSTRAINT commission_not_self CHECK (assigned_by <> user_id);
ALTER TABLE app.commission ADD CONSTRAINT commission_order CHECK (ends_at IS NULL OR ends_at > starts_at);
-- Cancelar lleva quién, cuándo y por qué, juntos.
ALTER TABLE app.commission ADD CONSTRAINT commission_cancelled CHECK (
  (cancelled_at IS NULL) = (cancelled_by IS NULL)
  AND (cancelled_at IS NULL) = (cancel_reason IS NULL)
  AND (cancel_reason IS NULL OR length(trim(cancel_reason)) >= 5)
);
-- A lo más una comisión vigente por persona y día.
CREATE UNIQUE INDEX commission_one_active_per_day ON app.commission (company_id, user_id, work_date)
  WHERE cancelled_at IS NULL;

-- Avisos: nuevo tipo "overtime-limit" (se acerca o llegó al tope de dobles), ligado a la jornada que
-- lo causó; work_date es el inicio de la semana de nómina.
ALTER TABLE app.notice DROP CONSTRAINT notice_kind;
ALTER TABLE app.notice ADD CONSTRAINT notice_kind
  CHECK (kind IN ('attendance-review', 'justification', 'overtime-limit'));
ALTER TABLE app.notice DROP CONSTRAINT notice_target;
ALTER TABLE app.notice ADD CONSTRAINT notice_target CHECK (
  (kind = 'attendance-review' AND attendance_record_id IS NOT NULL AND justification_id IS NULL)
  OR (kind = 'justification' AND justification_id IS NOT NULL)
  OR (kind = 'overtime-limit' AND attendance_record_id IS NOT NULL AND justification_id IS NULL)
);
-- A lo más un aviso de tope pendiente por persona y semana.
CREATE UNIQUE INDEX notice_one_open_overtime_limit ON app.notice (company_id, user_id, work_date)
  WHERE read_at IS NULL AND kind = 'overtime-limit';

-- Aislamiento por compañía, igual que el resto de las tablas de negocio.
ALTER TABLE app.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.company_settings FORCE  ROW LEVEL SECURITY;
ALTER TABLE app.commission       ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.commission       FORCE  ROW LEVEL SECURITY;
CREATE POLICY company_isolation ON app.company_settings
  USING (company_id = app.current_company_id()) WITH CHECK (company_id = app.current_company_id());
CREATE POLICY company_isolation ON app.commission
  USING (company_id = app.current_company_id()) WITH CHECK (company_id = app.current_company_id());

-- Los ajustes se crean y se cambian; una comisión se cancela (UPDATE) pero no se borra.
GRANT SELECT, INSERT, UPDATE ON app.company_settings, app.commission TO tempora_app;
