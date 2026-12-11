-- Constancia del registro de jornada (ADR 0030): acuerdo del registro electrónico, constancias emitidas
-- con folio y huella, y la conformidad del trabajador con la suya.
-- CreateTable
CREATE TABLE "app"."record_agreement" (
    "id" UUID NOT NULL,
    "company_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "accepted_at" TIMESTAMPTZ(3) NOT NULL,
    "ip" TEXT,
    "user_agent" TEXT,

    CONSTRAINT "record_agreement_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app"."record_certificate" (
    "id" UUID NOT NULL,
    "number" BIGINT NOT NULL,
    "company_id" TEXT NOT NULL,
    "scope_type" TEXT NOT NULL,
    "scope_id" TEXT NOT NULL,
    "user_id" TEXT,
    "period_from" DATE NOT NULL,
    "period_to" DATE NOT NULL,
    "issued_by" TEXT NOT NULL,
    "issued_at" TIMESTAMPTZ(3) NOT NULL,
    "people" INTEGER NOT NULL,
    "records" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "bytes" INTEGER NOT NULL,

    CONSTRAINT "record_certificate_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app"."record_conformity" (
    "id" UUID NOT NULL,
    "company_id" TEXT NOT NULL,
    "certificate_id" UUID NOT NULL,
    "user_id" TEXT NOT NULL,
    "agrees" BOOLEAN NOT NULL,
    "comment" TEXT,
    "responded_at" TIMESTAMPTZ(3) NOT NULL,
    "ip" TEXT,
    "user_agent" TEXT,

    CONSTRAINT "record_conformity_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "record_agreement_company_id_user_id_version_key" ON "app"."record_agreement"("company_id", "user_id", "version");

-- CreateIndex
CREATE UNIQUE INDEX "record_certificate_number_key" ON "app"."record_certificate"("number");

-- CreateIndex
CREATE INDEX "record_certificate_company_id_user_id_period_from_idx" ON "app"."record_certificate"("company_id", "user_id", "period_from");

-- CreateIndex
CREATE UNIQUE INDEX "record_certificate_id_company_id_key" ON "app"."record_certificate"("id", "company_id");

-- CreateIndex
CREATE UNIQUE INDEX "record_conformity_certificate_id_key" ON "app"."record_conformity"("certificate_id");

-- CreateIndex
CREATE INDEX "record_conformity_company_id_user_id_idx" ON "app"."record_conformity"("company_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "record_conformity_certificate_id_company_id_key" ON "app"."record_conformity"("certificate_id", "company_id");

-- AddForeignKey
ALTER TABLE "app"."record_conformity" ADD CONSTRAINT "record_conformity_certificate_id_company_id_fkey" FOREIGN KEY ("certificate_id", "company_id") REFERENCES "app"."record_certificate"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------------------------
-- A mano (ADR 0030): reglas, aislamiento por compañía y permisos del rol de la API.

-- El folio lo reserva la API (nextval) antes de armar el PDF, porque va impreso en cada página.
CREATE SEQUENCE app.record_certificate_number_seq AS BIGINT START 1;

ALTER TABLE app.record_agreement ADD CONSTRAINT record_agreement_version CHECK (length(trim(version)) > 0);
ALTER TABLE app.record_certificate ADD CONSTRAINT record_certificate_scope CHECK (
  scope_type IN ('site', 'business', 'company', 'self')
  AND (scope_type <> 'self' OR user_id IS NOT NULL)
);
ALTER TABLE app.record_certificate ADD CONSTRAINT record_certificate_period CHECK (period_to >= period_from);
ALTER TABLE app.record_certificate ADD CONSTRAINT record_certificate_hash CHECK (sha256 ~ '^[0-9a-f]{64}$');
ALTER TABLE app.record_certificate ADD CONSTRAINT record_certificate_counts CHECK (
  number > 0 AND people >= 0 AND records >= 0 AND bytes > 0
);
-- No estar de acuerdo pide decir por qué.
ALTER TABLE app.record_conformity ADD CONSTRAINT record_conformity_comment CHECK (
  agrees OR coalesce(length(trim(comment)), 0) > 0
);

-- Aviso nuevo para el líder: un trabajador no está de acuerdo con su constancia.
ALTER TABLE app.notice DROP CONSTRAINT notice_kind;
ALTER TABLE app.notice ADD CONSTRAINT notice_kind CHECK (kind IN (
  'attendance-review', 'justification', 'overtime-limit', 'justification-dispute', 'site-change',
  'acting-leader', 'record-disagreement'
));
ALTER TABLE app.notice DROP CONSTRAINT notice_target;
ALTER TABLE app.notice ADD CONSTRAINT notice_target CHECK (
  (kind = 'attendance-review' AND attendance_record_id IS NOT NULL AND justification_id IS NULL)
  OR (kind IN ('justification', 'justification-dispute') AND justification_id IS NOT NULL)
  OR (kind = 'overtime-limit' AND attendance_record_id IS NOT NULL AND justification_id IS NULL)
  OR (kind IN ('site-change', 'acting-leader', 'record-disagreement')
      AND attendance_record_id IS NULL AND justification_id IS NULL)
);

ALTER TABLE app.record_agreement   ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.record_agreement   FORCE  ROW LEVEL SECURITY;
ALTER TABLE app.record_certificate ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.record_certificate FORCE  ROW LEVEL SECURITY;
ALTER TABLE app.record_conformity  ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.record_conformity  FORCE  ROW LEVEL SECURITY;
CREATE POLICY company_isolation ON app.record_agreement
  USING (company_id = app.current_company_id()) WITH CHECK (company_id = app.current_company_id());
CREATE POLICY company_isolation ON app.record_certificate
  USING (company_id = app.current_company_id()) WITH CHECK (company_id = app.current_company_id());
CREATE POLICY company_isolation ON app.record_conformity
  USING (company_id = app.current_company_id()) WITH CHECK (company_id = app.current_company_id());

-- Son evidencia: ni se cambian ni se borran.
GRANT SELECT, INSERT ON app.record_agreement, app.record_certificate, app.record_conformity TO tempora_app;
GRANT USAGE ON SEQUENCE app.record_certificate_number_seq TO tempora_app;
