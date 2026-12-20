-- Tipe pemasukan/pengeluaran untuk transaksi harian manual.
CREATE TABLE "transaction_categories" (
  "id"         TEXT NOT NULL,
  "name"       TEXT NOT NULL,
  "direction"  TEXT NOT NULL,
  "isActive"   BOOLEAN NOT NULL DEFAULT true,
  "sortOrder"  INTEGER NOT NULL DEFAULT 0,
  "createdAt"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"  TIMESTAMP(3) NOT NULL,
  CONSTRAINT "transaction_categories_pkey" PRIMARY KEY ("id")
);

-- LedgerEntry: tipe opsional (hanya entry MANUAL yang memakainya).
ALTER TABLE "ledger_entries" ADD COLUMN "categoryId" TEXT;
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_categoryId_fkey"
  FOREIGN KEY ("categoryId") REFERENCES "transaction_categories"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "ledger_entries_categoryId_idx" ON "ledger_entries"("categoryId");
