const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { Client } = require('pg');
const path = require('node:path');

async function main() {
  console.log('[SELECTED_SIT_DISPOSABLE_PHASE] REAUTH_RUNNER_PREFLIGHT');
  assert(process.env.GITHUB_ACTIONS === 'true' && process.env.SELECTED_SIT_SUPERADMIN_DISPOSABLE_TEST === '1',
    'Official isolated CI and explicit disposable opt-in required');
  assert(process.env.DATABASE_URL === 'postgresql://postgres:ci-disposable-only@localhost:5432/postgres',
    'Exact official disposable database service required');
  const database = 'wiez_seed_reauth_test_' + randomUUID().replaceAll('-', '');
  assert(/^wiez_seed_reauth_test_[a-f0-9]{32}$/.test(database));
  const source = new URL(process.env.DATABASE_URL);
  const testUrl = new URL(source); testUrl.pathname = '/' + database;
  const admin = new Client({ connectionString: source.toString() });
  const originalUrl = process.env.DATABASE_URL;
  let prisma, created = false, passed = false, cleanupPassed = false;
  try {
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] REAUTH_TEMP_DB_CONNECT_CREATE');
    await admin.connect();
    await admin.query('CREATE DATABASE "' + database + '"'); created = true;
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] REAUTH_MIGRATION_DEPLOY');
    const result = spawnSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], {
      cwd: path.resolve(__dirname, '..'), env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
        DATABASE_URL: testUrl.toString(), NODE_ENV: 'test', THREADLY_PRISMA_SKIP_SEED: 'true' }, encoding: 'utf8', timeout: 300_000,
    });
    assert.equal(result.status, 0, 'Disposable migrations failed (connection details withheld)');
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] REAUTH_PRISMA_BOOTSTRAP');
    process.env.DATABASE_URL = testUrl.toString();
    require('ts-node').register({ transpileOnly: true });
    require('tsconfig-paths/register');
    const { PrismaService } = require('../src/prisma/prisma.service');
    prisma = new PrismaService(); await prisma.onModuleInit();
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] REAUTH_FACTOR_SCENARIOS');
    await require('./selected-sit-superadmin-reauthorization-scenarios.cjs')({ prisma, database });
    passed = true;
  } finally {
    try { if (prisma) await prisma.$disconnect(); }
    finally {
      try {
        if (created) {
          await admin.query('DROP DATABASE "' + database + '" WITH (FORCE)');
          cleanupPassed = (await admin.query('SELECT 1 FROM pg_database WHERE datname=$1', [database])).rowCount === 0;
        }
      } finally {
        await admin.end().catch(() => undefined);
        process.env.DATABASE_URL = originalUrl;
      }
    }
  }
  console.log('[SELECTED_SIT_DISPOSABLE_PHASE] REAUTH_CLEANUP_VERIFICATION');
  assert(cleanupPassed, 'Disposable database cleanup unverified');
  console.log(JSON.stringify({ proof: 'SELECTED_SIT_SUPERADMIN_DISPOSABLE_REAUTHORIZATION', passed, cleanupPassed,
    liveAccountCreated: false, liveCredentialIssued: false, liveRoleChanged: false, providerActions: 0 }));
}
main().catch(error => {
  // Fixed diagnostic categories and an allowlisted fixture filename/line only;
  // never print error.message, full stack, request values, DB URLs or secrets.
  const category=typeof error?.code==='string'&&/^(P[0-9]{4}|MODULE_NOT_FOUND|ERR_ASSERTION|ERR_INVALID_ARG_TYPE)$/.test(error.code)?error.code:'OTHER';
  const location=typeof error?.stack==='string'?(error.stack.match(/(?:selected-sit-superadmin-reauthorization-scenarios\.cjs|verify-selected-sit-superadmin-reauthorization\.cjs):[0-9]+:[0-9]+/)?.[0]??'unavailable'):'unavailable';
  console.error('Disposable selected reauthorization scenarios failed (sanitized): '+category+' '+location);
  process.exitCode = 1;
});
