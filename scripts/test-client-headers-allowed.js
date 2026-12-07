const fs = require('fs');
const path = require('path');

const mainPath = path.join(__dirname, '..', 'src', 'main.ts');
const clientPath = path.join(
  __dirname,
  '..',
  '..',
  'fthreadly',
  'src',
  'api',
  'httpClient.ts',
);

const allowedFromServer = () => {
  const source = fs.readFileSync(mainPath, 'utf8');
  const block = source.match(/\[\s*\n(?:\s*'[^']+',\s*\n)+\s*\]\.forEach\(\(h\) => allowedHeadersSet\.add\(h\)\)/);
  if (!block) {
    console.error('Could not find the always-allowed header array in main.ts.');
    process.exit(1);
  }
  return new Set(
    Array.from(block[0].matchAll(/'([^']+)'/g)).map((match) =>
      match[1].toLowerCase(),
    ),
  );
};

const sentByClient = () => {
  const source = fs.readFileSync(clientPath, 'utf8');
  const found = new Set();
  for (const match of source.matchAll(/headers\.set\(\s*'([^']+)'/g)) {
    found.add(match[1].toLowerCase());
  }
  const constants = Array.from(
    source.matchAll(/headers\.set\(\s*([A-Z_][A-Z0-9_]*)\s*,/g),
  ).map((match) => match[1]);

  if (constants.length > 0) {
    const clientSrc = path.join(__dirname, '..', '..', 'fthreadly', 'src');
    const files = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.tsx?$/.test(entry.name)) files.push(full);
      }
    };
    walk(clientSrc);

    for (const constant of constants) {
      let resolved = null;
      for (const file of files) {
        const declared = fs
          .readFileSync(file, 'utf8')
          .match(new RegExp(`\\b${constant}\\s*=\\s*'([^']+)'`));
        if (declared) {
          resolved = declared[1];
          break;
        }
      }
      if (!resolved) {
        console.error(
          `Could not resolve the value of ${constant}, which the client sets as a header.`,
        );
        console.error(
          'Declare it as a string literal so this check can see it, or the',
        );
        console.error('allow-list cannot be verified.');
        process.exit(1);
      }
      found.add(resolved.toLowerCase());
    }
  }

  return found;
};

if (!fs.existsSync(clientPath)) {
  console.log(
    'client header contract skipped — fthreadly is not checked out beside this repo',
  );
  process.exit(0);
}

const allowed = allowedFromServer();
const sent = sentByClient();

const CORS_SAFELISTED = new Set([
  'accept',
  'accept-language',
  'content-language',
  'content-type',
  'authorization', // always in the base allow-list; checked below anyway
  'range',
]);

const missing = Array.from(sent).filter(
  (header) => !CORS_SAFELISTED.has(header) && !allowed.has(header),
);

if (missing.length > 0) {
  console.error('CORS allow-list is missing headers the web client sends:\n');
  for (const header of missing) {
    console.error(`  ${header}`);
  }
  console.error(
    '\nAdd them to the always-allowed array in bthreadly/src/main.ts.',
  );
  console.error(
    'Without this the browser blocks the request at preflight and the whole',
  );
  console.error('web app loses the API — it will look fine locally.');
  process.exit(1);
}

console.log(
  `client header contract passed (${sent.size} client headers, all permitted by CORS)`,
);
