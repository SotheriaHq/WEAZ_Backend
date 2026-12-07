import 'dotenv/config';
import { defineConfig } from 'prisma/config';
import { withUtcDatabaseUrl } from './src/prisma/database-connection';

const PLACEHOLDER_DATABASE_URL =
  'postgresql://placeholder:placeholder@localhost:5432/placeholder';

const skipConfiguredSeed = process.env.THREADLY_PRISMA_SKIP_SEED === 'true';

export default defineConfig({
  schema: './prisma/schema.prisma',
  ...(skipConfiguredSeed
    ? {}
    : {
        migrations: {
          seed: 'npm run prisma:seed',
        },
      }),
  datasource: {
    url: withUtcDatabaseUrl(process.env.DATABASE_URL ?? PLACEHOLDER_DATABASE_URL),
  },
});
