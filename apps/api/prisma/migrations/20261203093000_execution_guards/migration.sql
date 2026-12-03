CREATE TABLE "execution_attempts" (
  "idempotency_key" TEXT NOT NULL,
  "signal_id" TEXT,
  "portfolio_id" TEXT,
  "connection_id" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "broker_order_id" TEXT,
  "result" JSONB,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "execution_attempts_pkey" PRIMARY KEY ("idempotency_key")
);
CREATE UNIQUE INDEX "execution_attempts_broker_order_id_key" ON "execution_attempts"("broker_order_id");
CREATE INDEX "execution_attempts_status_created_at_idx" ON "execution_attempts"("status", "created_at");
CREATE INDEX "execution_attempts_signal_id_portfolio_id_idx" ON "execution_attempts"("signal_id", "portfolio_id");
