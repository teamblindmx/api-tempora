-- Semana 10: disputa de justificaciones con Recursos Humanos (regla 12), cambio de sede con historial
-- y aviso (regla 14) y designación de encargado con reglas (ADR 0019). La parte de abajo (CHECK, RLS y
-- permisos) se escribió a mano.
-- AlterTable
ALTER TABLE "app"."justification" ADD COLUMN     "arbitrated_at" TIMESTAMPTZ(3),
ADD COLUMN     "arbitrated_by" TEXT,
ADD COLUMN     "arbitration_comment" TEXT,
ADD COLUMN     "dispute_comment" TEXT,
ADD COLUMN     "disputed_at" TIMESTAMPTZ(3),
ADD COLUMN     "disputed_by" TEXT;

-- CreateTable
CREATE TABLE "app"."site_transfer" (
    "id" UUID NOT NULL,
    "company_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "from_site_id" TEXT NOT NULL,
    "to_site_id" TEXT NOT NULL,
    "role_keys" TEXT[],
    "reason" TEXT NOT NULL,
    "moved_by" TEXT NOT NULL,
    "moved_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "site_transfer_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app"."acting_leader" (
    "id" UUID NOT NULL,
    "company_id" TEXT NOT NULL,
    "site_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "assignment_id" TEXT NOT NULL,
    "designated_by" TEXT NOT NULL,
    "designated_at" TIMESTAMPTZ(3) NOT NULL,
    "until" TIMESTAMPTZ(3) NOT NULL,
    "reason" TEXT NOT NULL,
    "revoked_at" TIMESTAMPTZ(3),
    "revoked_by" TEXT,
    "revoke_reason" TEXT,

    CONSTRAINT "acting_leader_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "site_transfer_company_id_user_id_moved_at_idx" ON "app"."site_transfer"("company_id", "user_id", "moved_at");

-- CreateIndex
CREATE INDEX "site_transfer_company_id_from_site_id_moved_at_idx" ON "app"."site_transfer"("company_id", "from_site_id", "moved_at");

-- CreateIndex
CREATE INDEX "site_transfer_company_id_to_site_id_moved_at_idx" ON "app"."site_transfer"("company_id", "to_site_id", "moved_at");

-- CreateIndex
CREATE INDEX "acting_leader_company_id_site_id_until_idx" ON "app"."acting_leader"("company_id", "site_id", "until");

-- CreateIndex
CREATE UNIQUE INDEX "acting_leader_id_company_id_key" ON "app"."acting_leader"("id", "company_id");

-- AddForeignKey
ALTER TABLE "app"."site_transfer" ADD CONSTRAINT "site_transfer_from_site_id_company_id_fkey" FOREIGN KEY ("from_site_id", "company_id") REFERENCES "app"."site"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "app"."site_transfer" ADD CONSTRAINT "site_transfer_to_site_id_company_id_fkey" FOREIGN KEY ("to_site_id", "company_id") REFERENCES "app"."site"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "app"."acting_leader" ADD CONSTRAINT "acting_leader_site_id_company_id_fkey" FOREIGN KEY ("site_id", "company_id") REFERENCES "app"."site"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Justificaciones: la escribe el trabajador o el líder; la otra parte la confirma o la rechaza; quien
-- no está de acuerdo la disputa y Recursos Humanos decide.
ALTER TABLE app.justification DROP CONSTRAINT justification_status;
ALTER TABLE app.justification ADD CONSTRAINT justification_status CHECK (
  (status = 'pending' AND resolved_by IS NULL AND resolved_at IS NULL AND resolution_comment IS NULL
    AND disputed_at IS NULL AND arbitrated_at IS NULL)
  -- Confirmada o rechazada por la otra parte, sin disputa.
  OR (status IN ('approved', 'rejected') AND resolved_by IS NOT NULL AND resolved_at IS NOT NULL
    AND disputed_at IS NULL AND arbitrated_at IS NULL
    AND (status = 'approved' OR coalesce(length(trim(resolution_comment)), 0) > 0))
  -- En disputa: espera a Recursos Humanos.
  OR (status = 'disputed' AND disputed_at IS NOT NULL AND arbitrated_at IS NULL)
  -- Decidida por Recursos Humanos después de una disputa.
  OR (status IN ('approved', 'rejected') AND disputed_at IS NOT NULL AND arbitrated_at IS NOT NULL)
);
ALTER TABLE app.justification ADD CONSTRAINT justification_disputed CHECK (
  (disputed_at IS NULL) = (disputed_by IS NULL)
  AND (disputed_at IS NULL) = (dispute_comment IS NULL)
  AND (dispute_comment IS NULL OR length(trim(dispute_comment)) >= 5)
  -- Solo el trabajador disputa (lo que escribió el líder, o el rechazo de lo suyo).
  AND (disputed_by IS NULL OR disputed_by = user_id)
);
ALTER TABLE app.justification ADD CONSTRAINT justification_arbitrated CHECK (
  (arbitrated_at IS NULL) = (arbitrated_by IS NULL)
  AND (arbitrated_at IS NULL) = (arbitration_comment IS NULL)
  AND (arbitration_comment IS NULL OR length(trim(arbitration_comment)) >= 5)
);
-- Nadie resuelve lo que escribió, y Recursos Humanos no decide si es parte.
ALTER TABLE app.justification DROP CONSTRAINT justification_not_self;
ALTER TABLE app.justification ADD CONSTRAINT justification_not_self CHECK (
  (resolved_by IS NULL OR resolved_by <> submitted_by)
  AND (
    arbitrated_by IS NULL
    OR (
      arbitrated_by <> user_id
      AND arbitrated_by <> submitted_by
      AND arbitrated_by IS DISTINCT FROM resolved_by
    )
  )
);
-- La escribe el trabajador, o alguien más por él (el líder): entonces la confirma el trabajador.
ALTER TABLE app.justification ADD CONSTRAINT justification_resolver CHECK (
  submitted_by = user_id OR resolved_by IS NULL OR resolved_by = user_id
);

ALTER TABLE app.site_transfer ADD CONSTRAINT site_transfer_sites CHECK (from_site_id <> to_site_id);
ALTER TABLE app.site_transfer ADD CONSTRAINT site_transfer_reason CHECK (length(trim(reason)) >= 5);
ALTER TABLE app.site_transfer ADD CONSTRAINT site_transfer_roles CHECK (cardinality(role_keys) > 0);
ALTER TABLE app.site_transfer ADD CONSTRAINT site_transfer_not_self CHECK (moved_by <> user_id);

ALTER TABLE app.acting_leader ADD CONSTRAINT acting_leader_reason CHECK (length(trim(reason)) >= 5);
ALTER TABLE app.acting_leader ADD CONSTRAINT acting_leader_until CHECK (until > designated_at);
ALTER TABLE app.acting_leader ADD CONSTRAINT acting_leader_not_self CHECK (designated_by <> user_id);
ALTER TABLE app.acting_leader ADD CONSTRAINT acting_leader_revoked CHECK (
  (revoked_at IS NULL) = (revoked_by IS NULL)
);

-- Avisos nuevos: disputa (para el líder; RH tiene su propia lista), cambio de sede y encargado.
ALTER TABLE app.notice DROP CONSTRAINT notice_kind;
ALTER TABLE app.notice ADD CONSTRAINT notice_kind CHECK (kind IN (
  'attendance-review', 'justification', 'overtime-limit', 'justification-dispute', 'site-change',
  'acting-leader'
));
ALTER TABLE app.notice DROP CONSTRAINT notice_target;
ALTER TABLE app.notice ADD CONSTRAINT notice_target CHECK (
  (kind = 'attendance-review' AND attendance_record_id IS NOT NULL AND justification_id IS NULL)
  OR (kind IN ('justification', 'justification-dispute') AND justification_id IS NOT NULL)
  OR (kind = 'overtime-limit' AND attendance_record_id IS NOT NULL AND justification_id IS NULL)
  OR (kind IN ('site-change', 'acting-leader') AND attendance_record_id IS NULL AND justification_id IS NULL)
);

-- Aislamiento por compañía, igual que el resto de las tablas de negocio.
ALTER TABLE app.site_transfer ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.site_transfer FORCE  ROW LEVEL SECURITY;
ALTER TABLE app.acting_leader ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.acting_leader FORCE  ROW LEVEL SECURITY;
CREATE POLICY company_isolation ON app.site_transfer
  USING (company_id = app.current_company_id()) WITH CHECK (company_id = app.current_company_id());
CREATE POLICY company_isolation ON app.acting_leader
  USING (company_id = app.current_company_id()) WITH CHECK (company_id = app.current_company_id());

-- El historial de cambios de sede es de solo inserción; una designación se revoca (UPDATE).
GRANT SELECT, INSERT ON app.site_transfer TO tempora_app;
GRANT SELECT, INSERT, UPDATE ON app.acting_leader TO tempora_app;
