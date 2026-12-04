-- CreateTable
CREATE TABLE "app"."crew" (
    "id" UUID NOT NULL,
    "company_id" TEXT NOT NULL,
    "site_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "rest_days" INTEGER[],
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "crew_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app"."crew_member" (
    "id" UUID NOT NULL,
    "company_id" TEXT NOT NULL,
    "site_id" TEXT NOT NULL,
    "crew_id" UUID NOT NULL,
    "user_id" TEXT NOT NULL,
    "added_by" TEXT NOT NULL,
    "added_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "crew_member_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app"."attempt_counter" (
    "company_id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "count" INTEGER NOT NULL,
    "window_starts_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "attempt_counter_pkey" PRIMARY KEY ("company_id","key")
);

-- CreateIndex
CREATE UNIQUE INDEX "crew_id_company_id_key" ON "app"."crew"("id", "company_id");

-- CreateIndex
CREATE UNIQUE INDEX "crew_id_company_id_site_id_key" ON "app"."crew"("id", "company_id", "site_id");

-- CreateIndex
CREATE UNIQUE INDEX "crew_company_id_site_id_name_key" ON "app"."crew"("company_id", "site_id", "name");

-- CreateIndex
CREATE INDEX "crew_member_company_id_crew_id_idx" ON "app"."crew_member"("company_id", "crew_id");

-- CreateIndex
CREATE UNIQUE INDEX "crew_member_company_id_site_id_user_id_key" ON "app"."crew_member"("company_id", "site_id", "user_id");

-- AddForeignKey
ALTER TABLE "app"."crew" ADD CONSTRAINT "crew_site_id_company_id_fkey" FOREIGN KEY ("site_id", "company_id") REFERENCES "app"."site"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "app"."crew_member" ADD CONSTRAINT "crew_member_crew_id_company_id_site_id_fkey" FOREIGN KEY ("crew_id", "company_id", "site_id") REFERENCES "app"."crew"("id", "company_id", "site_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------------------------
-- A mano (ADR 0020): reglas, aislamiento por compañía y permisos del rol de la API.

ALTER TABLE app.crew ALTER COLUMN rest_days SET NOT NULL;
ALTER TABLE app.crew ADD CONSTRAINT crew_name CHECK (length(trim(name)) BETWEEN 1 AND 60);
-- Igual que los descansos de la sede: días 0 a 6 y al menos uno laborable.
ALTER TABLE app.crew ADD CONSTRAINT crew_rest_days CHECK (
  rest_days <@ ARRAY[0, 1, 2, 3, 4, 5, 6] AND cardinality(rest_days) <= 6
);
ALTER TABLE app.attempt_counter ADD CONSTRAINT attempt_counter_count CHECK (count > 0);

ALTER TABLE app.crew            ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.crew            FORCE  ROW LEVEL SECURITY;
ALTER TABLE app.crew_member     ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.crew_member     FORCE  ROW LEVEL SECURITY;
ALTER TABLE app.attempt_counter ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.attempt_counter FORCE  ROW LEVEL SECURITY;
CREATE POLICY company_isolation ON app.crew
  USING (company_id = app.current_company_id()) WITH CHECK (company_id = app.current_company_id());
CREATE POLICY company_isolation ON app.crew_member
  USING (company_id = app.current_company_id()) WITH CHECK (company_id = app.current_company_id());
CREATE POLICY company_isolation ON app.attempt_counter
  USING (company_id = app.current_company_id()) WITH CHECK (company_id = app.current_company_id());

-- Las cuadrillas son configuración (se editan y se borran vacías; la auditoría guarda el historial).
GRANT SELECT, INSERT, UPDATE, DELETE ON app.crew, app.crew_member TO tempora_app;
GRANT SELECT, INSERT, UPDATE ON app.attempt_counter TO tempora_app;
