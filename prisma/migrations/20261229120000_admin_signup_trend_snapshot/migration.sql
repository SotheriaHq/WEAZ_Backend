CREATE TABLE "AdminSignupTrendSnapshot" (
  "id" INTEGER PRIMARY KEY CHECK ("id" = 1),
  "endDateExclusive" TEXT NOT NULL,
  "asOf" TIMESTAMPTZ(3) NOT NULL,
  "counts" JSONB NOT NULL
);
