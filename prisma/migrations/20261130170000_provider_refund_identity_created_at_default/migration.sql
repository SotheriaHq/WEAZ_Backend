-- schema.prisma has always declared ProviderRefundIdentity.createdAt with
-- @default(now()), but 20261028093000_provider_refund_identity created the
-- column without a database default. Prisma supplied the value on every
-- insert, so existing rows are unaffected; this aligns the database with the
-- schema. Metadata only: no row is rewritten.
ALTER TABLE "ProviderRefundIdentity" ALTER COLUMN "createdAt" SET DEFAULT CURRENT_TIMESTAMP;
