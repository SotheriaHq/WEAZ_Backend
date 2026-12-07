const { spawnSync } = require('node:child_process');

if (process.env.SKIP_PRISMA_POSTINSTALL === '1') {
  console.log(
    '[postinstall] SKIP_PRISMA_POSTINSTALL=1 — skipping prisma generate (the caller runs it separately).',
  );
  process.exit(0);
}

const result = spawnSync('npx', ['prisma', 'generate'], {
  stdio: 'inherit',
  shell: process.platform === 'win32',
});

if (result.error) {
  console.error('[postinstall] prisma generate failed to start:', result.error);
  process.exit(1);
}

process.exit(result.status ?? 1);
