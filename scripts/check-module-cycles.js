#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');

const SRC = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(__dirname, '..', 'src');

function moduleFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) moduleFiles(full, out);
    else if (entry.name.endsWith('.module.ts')) out.push(full);
  }
  return out;
}

function moduleArrayBlock(source, key) {
  const start = source.indexOf('@Module(');
  if (start === -1) return null;

  let depth = 0;
  let end = -1;
  for (let i = start + '@Module'.length; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  if (end === -1) return null;

  const decorator = source.slice(start, end);
  const keyAt = decorator.indexOf(`${key}:`);
  if (keyAt === -1) return null;

  const open = decorator.indexOf('[', keyAt);
  if (open === -1) return null;

  let bracket = 0;
  for (let i = open; i < decorator.length; i += 1) {
    const ch = decorator[i];
    if (ch === '[') bracket += 1;
    else if (ch === ']') {
      bracket -= 1;
      if (bracket === 0) return decorator.slice(open + 1, i);
    }
  }
  return null;
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/^[^\n]*?\/\/[^\n]*$/gm, (line) => line.replace(/\/\/.*$/, ' '));
}

const files = moduleFiles(SRC);

const graph = new Map();

for (const file of files) {
  const raw = fs.readFileSync(file, 'utf8');
  const source = stripComments(raw);

  const declared = /export\s+class\s+(\w+)/.exec(source);
  if (!declared) continue;
  const self = declared[1];

  const block = moduleArrayBlock(source, 'imports');
  const edges = new Map();

  if (block) {
    for (const m of block.matchAll(/forwardRef\s*\(\s*\(\s*\)\s*=>\s*(\w+)/g)) {
      edges.set(m[1], true);
    }
    for (const m of block.matchAll(/(^|[,[\s])([A-Z]\w*Module)\b/g)) {
      if (!edges.has(m[2])) edges.set(m[2], false);
    }
  }

  graph.set(self, {
    file: path.relative(path.join(SRC, '..'), file),
    basename: path.basename(file),
    edges,
    providers: moduleArrayBlock(source, 'providers') ?? '',
  });
}

const cycles = new Map();

function walk(node, pathSoFar, seen) {
  const entry = graph.get(node);
  if (!entry) return;

  for (const next of entry.edges.keys()) {
    if (!graph.has(next)) continue;

    const at = pathSoFar.indexOf(next);
    if (at !== -1) {
      const ring = pathSoFar.slice(at);
      const lowest = ring.indexOf([...ring].sort()[0]);
      const rotated = [...ring.slice(lowest), ...ring.slice(0, lowest)];
      cycles.set(rotated.join('->'), rotated);
      continue;
    }
    if (seen.has(next)) continue;

    seen.add(next);
    walk(next, [...pathSoFar, next], seen);
  }
}

for (const node of graph.keys()) walk(node, [node], new Set([node]));

const offenders = new Map();
for (const ring of cycles.values()) {
  for (let i = 0; i < ring.length; i += 1) {
    const from = ring[i];
    const to = ring[(i + 1) % ring.length];
    if (graph.get(from).edges.get(to) === true) continue;

    const key = `${from}->${to}`;
    if (!offenders.has(key)) offenders.set(key, { from, to, rings: [] });
    offenders.get(key).rings.push(ring);
  }
}

const duplicatePrisma = [];
for (const [name, entry] of graph) {
  if (entry.basename === 'prisma.module.ts') continue;
  if (/\bPrismaService\b/.test(entry.providers)) {
    duplicatePrisma.push({ name, file: entry.file });
  }
}

const total = cycles.size;

if (offenders.size === 0 && duplicatePrisma.length === 0) {
  console.log(
    `[module-cycles] OK — ${graph.size} modules, ${total} cycle(s), every edge in a cycle deferred with forwardRef; one PrismaService.`,
  );
  process.exit(0);
}

if (offenders.size > 0) {
  console.error(
    `\n[module-cycles] ${offenders.size} module import(s) inside a cycle are NOT wrapped in forwardRef.\n`,
  );
  console.error(
    'Each can throw "Cannot access \'X\' before initialization" at boot, depending on\n' +
      'which entry point (main.ts or worker.ts) loads the graph first — the failure that\n' +
      'restarted the SIT worker 74,771 times. Wrap the import in forwardRef(() => X).\n',
  );

  for (const { from, to, rings } of offenders.values()) {
    console.error(`  ${graph.get(from).file}`);
    console.error(`    imports ${to} directly; wrap it: forwardRef(() => ${to})`);
    console.error(`    cycle: ${[...rings[0], rings[0][0]].join(' -> ')}`);
    console.error('');
  }
}

if (duplicatePrisma.length > 0) {
  console.error(
    `\n[module-cycles] ${duplicatePrisma.length} module(s) declare PrismaService in their own providers.\n`,
  );
  console.error(
    'PrismaModule is @Global and already exports it. A module-local declaration\n' +
      'creates a SECOND PrismaClient with its own connection pool — remove the entry\n' +
      'and the import; injection keeps working through the global module.\n',
  );
  for (const { file } of duplicatePrisma) console.error(`  ${file}`);
  console.error('');
}

process.exit(1);
