-- AlterTable
-- A mano: primero sin valor por omisión, para que los avisos que ya existen no manden push al
-- desplegar; luego con now(), para los nuevos (ADR 0021).
ALTER TABLE "app"."notice" ADD COLUMN     "push_pending_since" TIMESTAMPTZ(3);
ALTER TABLE "app"."notice" ALTER COLUMN "push_pending_since" SET DEFAULT now();

-- CreateTable
CREATE TABLE "app"."push_subscription" (
    "id" UUID NOT NULL,
    "company_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "endpoint" TEXT NOT NULL,
    "p256dh" TEXT NOT NULL,
    "auth" TEXT NOT NULL,
    "user_agent" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "last_sent_at" TIMESTAMPTZ(3),

    CONSTRAINT "push_subscription_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "push_subscription_company_id_user_id_idx" ON "app"."push_subscription"("company_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "push_subscription_company_id_endpoint_key" ON "app"."push_subscription"("company_id", "endpoint");

-- ---------------------------------------------------------------------------------------------
-- A mano (ADR 0021): reglas, aislamiento por compañía y permisos del rol de la API.

-- Los avisos que esperan su push: pocos a la vez, así que el índice parcial es chico.
CREATE INDEX notice_push_pending_idx ON app.notice (company_id) WHERE push_pending_since IS NOT NULL;

-- Solo servicios de push por https (la API ya filtra los dominios conocidos).
ALTER TABLE app.push_subscription ADD CONSTRAINT push_subscription_endpoint
  CHECK (endpoint LIKE 'https://%' AND length(endpoint) <= 1024);
ALTER TABLE app.push_subscription ADD CONSTRAINT push_subscription_keys
  CHECK (length(p256dh) BETWEEN 80 AND 100 AND length(auth) BETWEEN 16 AND 32);

ALTER TABLE app.push_subscription ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.push_subscription FORCE  ROW LEVEL SECURITY;
CREATE POLICY company_isolation ON app.push_subscription
  USING (company_id = app.current_company_id()) WITH CHECK (company_id = app.current_company_id());

-- Una suscripción se borra cuando el navegador la da de baja o el servicio dice que ya no existe.
GRANT SELECT, INSERT, UPDATE, DELETE ON app.push_subscription TO tempora_app;
