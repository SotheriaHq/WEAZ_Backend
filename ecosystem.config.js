const path = require('node:path');

const APP_DIR = __dirname;

const common = {
  cwd: APP_DIR,
  exec_mode: 'fork',
  instances: 1,
  autorestart: true,

  exp_backoff_restart_delay: 2_000,
  min_uptime: 30_000,
  max_restarts: 10,

  kill_timeout: 10_000,

  time: true,
  merge_logs: true,
};

module.exports = {
  apps: [
    {
      ...common,
      name: 'weaz-api',
      script: path.join(APP_DIR, 'dist', 'main.js'),
      node_args: [
        '--max-old-space-size=768',
        '-r',
        'module-alias/register',
        '-r',
        'dotenv/config',
      ],
      max_memory_restart: '1100M',
    },
    {
      ...common,
      name: 'weaz-worker',
      script: path.join(APP_DIR, 'dist', 'worker.js'),
      node_args: ['-r', 'module-alias/register', '-r', 'dotenv/config'],
      max_memory_restart: '700M',
    },
  ],
};
