import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { withUtcDatabaseUrl } from '../src/prisma/database-connection';
import { seedSizeCharts } from './seed_size_charts';


const datasourceUrl = process.env.DATABASE_URL;

if (!datasourceUrl) {
  throw new Error('DATABASE_URL must be set to seed size charts.');
}

const pool = new Pool({ connectionString: withUtcDatabaseUrl(datasourceUrl) });
const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter });

async function countUsableCharts() {
  return (prisma as any).sizeChart.count({
    where: {
      status: 'APPROVED',
      versions: { some: { rows: { some: {} } } },
    },
  });
}

async function main() {
  const before = await countUsableCharts();
  await seedSizeCharts(prisma);
  const after = await countUsableCharts();

  console.log(`Approved size charts with rows: before=${before} after=${after}`);

  if (after === 0) {
    throw new Error(
      'Seed completed but no approved chart carries rows — computed sizes will still be unavailable.',
    );
  }
}

main()
  .then(async () => {
    await prisma.$disconnect();
    await pool.end();
  })
  .catch(async (error) => {
    console.error(error);
    await prisma.$disconnect();
    await pool.end();
    process.exit(1);
  });
