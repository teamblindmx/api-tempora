-- Integración con GestorGlobal (ADR 0022). Esquema aparte, sin RLS: no es de una compañía sino de la
-- plataforma, y se lee por tenantId (eventos) y para todas las compañías (métricas, reconciliación).
-- Solo guarda la foto de derechos que manda la plataforma, nunca datos de nómina.

-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "platform";

-- CreateTable
CREATE TABLE "platform"."instance" (
    "tenant_id" TEXT NOT NULL,
    "company_id" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "access" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "reason" TEXT,
    "plan_code" TEXT NOT NULL,
    "plan_name" TEXT NOT NULL,
    "limits" JSONB NOT NULL,
    "features" JSONB NOT NULL,
    "trial_ends_at" TIMESTAMPTZ(3),
    "period_ends_at" TIMESTAMPTZ(3),
    "cancel_at_period_end" BOOLEAN NOT NULL DEFAULT false,
    "issued_at" TIMESTAMPTZ(3) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "instance_pkey" PRIMARY KEY ("tenant_id")
);

-- CreateTable
CREATE TABLE "platform"."received_event" (
    "id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "tenant_id" TEXT,
    "result" TEXT NOT NULL,
    "received_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "received_event_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "instance_company_id_key" ON "platform"."instance"("company_id");


-- La API (tempora_app) lee y escribe; nunca borra.
GRANT USAGE ON SCHEMA platform TO tempora_app;
GRANT SELECT, INSERT, UPDATE ON platform.instance, platform.received_event TO tempora_app;
-- El gancho de Better Auth (pool de tempora_auth) revisa el acceso y los límites antes de invitar,
-- asignar o crear sedes por las rutas de Axeda: solo lectura de la foto.
GRANT USAGE ON SCHEMA platform TO tempora_auth;
GRANT SELECT ON platform.instance TO tempora_auth;
