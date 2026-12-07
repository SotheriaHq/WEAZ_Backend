import { Prisma } from '@prisma/client';
import { parseMarketSnapshot } from './market-cursor';

export function marketPriceWritesSinceSql(snapshot: string): Prisma.Sql {
  const { xmax, active } = parseMarketSnapshot(snapshot);
  const future = Prisma.sql`EXISTS (
    SELECT 1 FROM "Product" price_future
    WHERE price_future."priceChangeXid" >= ${xmax}::xid8
  )`;
  if (!active.length) return future;
  const inFlight = Prisma.sql`EXISTS (
    SELECT 1 FROM "Product" price_inflight
    WHERE price_inflight."priceChangeXid" IN (
      ${Prisma.join(active.map((transaction) => Prisma.sql`${transaction}::xid8`))}
    )
  )`;
  return Prisma.sql`(${future} OR ${inFlight})`;
}
