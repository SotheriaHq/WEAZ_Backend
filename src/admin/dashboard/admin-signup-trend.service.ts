import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';

type Point = { date: string; count: number };
type Snapshot = { endDateExclusive: string; asOf: Date; counts: unknown };
const DAY = 86_400_000;
const dateKey = (date: Date) => date.toISOString().slice(0, 10);
const endDateSql = Prisma.sql`date_trunc('day', statement_timestamp() AT TIME ZONE 'UTC')`;
const aggregateSql = Prisma.sql`
  WITH bounds AS (SELECT ${endDateSql} AS "endDate"),
  totals AS (
    SELECT "createdAt"::date AS day, count(*) AS count
    FROM "User", bounds
    WHERE "role" <> 'SuperAdmin'
      AND "createdAt" >= "endDate" - interval '30 days'
      AND "createdAt" < "endDate"
    GROUP BY "createdAt"::date
  )
  SELECT to_char("endDate", 'YYYY-MM-DD') AS "endDateExclusive",
    statement_timestamp() AS "asOf",
    jsonb_agg(jsonb_build_object('date', to_char(days.day, 'YYYY-MM-DD'),
      'count', COALESCE(totals.count, 0)) ORDER BY days.day) AS counts
  FROM bounds
  CROSS JOIN LATERAL generate_series("endDate" - interval '30 days',
    "endDate" - interval '1 day', interval '1 day') AS days(day)
  LEFT JOIN totals ON totals.day = days.day::date
  GROUP BY "endDate"
`;

@Injectable()
export class AdminSignupTrendService {
  private readonly logger = new Logger(AdminSignupTrendService.name);
  constructor(private readonly prisma: PrismaService) {}

  private get enabled() {
    return process.env.APP_ENV?.trim().toLowerCase() === 'sit' &&
      process.env.ADMIN_SIGNUP_TREND_ROLLUP === 'true';
  }

  async getTrend() {
    if (this.enabled) {
      try {
        const [saved] = await this.prisma.$queryRaw<Snapshot[]>`
          SELECT "endDateExclusive", "asOf", "counts" FROM "AdminSignupTrendSnapshot"
          WHERE "id" = 1 AND "endDateExclusive" = to_char(${endDateSql}, 'YYYY-MM-DD')
            AND "asOf" BETWEEN statement_timestamp() - interval '20 minutes' AND statement_timestamp()
        `;
        if (saved) return this.toResponse(saved, 'rollup');
      } catch {
        this.logger.warn('Signup trend snapshot unavailable; using raw counts');
      }
    }
    const [live] = await this.prisma.$queryRaw<Snapshot[]>(aggregateSql);
    return this.toResponse(live, 'raw');
  }

  private toResponse(row: Snapshot, source: 'raw' | 'rollup') {
    const end = Date.parse(row.endDateExclusive + 'T00:00:00.000Z');
    if (!Number.isFinite(end) || dateKey(new Date(end)) !== row.endDateExclusive ||
        !Array.isArray(row.counts) || row.counts.length !== 30 ||
        row.counts.some((point: Point, index) => !point ||
          point.date !== dateKey(new Date(end - (30 - index) * DAY)) ||
          !Number.isSafeInteger(point.count) || point.count < 0)) {
      throw new Error('Invalid signup trend snapshot');
    }

    return {
      timezone: 'UTC' as const,
      startDate: dateKey(new Date(end - 30 * DAY)),
      endDateExclusive: row.endDateExclusive,
      points: row.counts as Point[],
      source,
      asOf: row.asOf.toISOString(),
    };
  }

  @Cron('0 */5 * * * *')
  async refresh() {
    if (!this.enabled) return;
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL statement_timeout = '8s'`;
        const [lock] = await tx.$queryRaw<{ acquired: boolean }[]>`
          SELECT pg_try_advisory_xact_lock(17294081, 1) AS acquired
        `;
        if (!lock.acquired) return;
        const [existing] = await tx.$queryRaw<{ id: number }[]>`
          SELECT "id" FROM "AdminSignupTrendSnapshot"
          WHERE "id" = 1 AND "endDateExclusive" = to_char(${endDateSql}, 'YYYY-MM-DD')
            AND "asOf" > statement_timestamp() - interval '4 minutes'
        `;
        if (existing) return;
        await tx.$executeRaw`
          INSERT INTO "AdminSignupTrendSnapshot" ("id", "endDateExclusive", "asOf", "counts")
          SELECT 1, "endDateExclusive", "asOf", "counts" FROM (${aggregateSql}) AS snapshot
          ON CONFLICT ("id") DO UPDATE SET "endDateExclusive" = EXCLUDED."endDateExclusive",
            "asOf" = EXCLUDED."asOf", "counts" = EXCLUDED."counts"
        `;
      }, { timeout: 10_000 });
    } catch {
      this.logger.warn('Signup trend refresh failed; last published snapshot is unchanged');
    }
  }
}
