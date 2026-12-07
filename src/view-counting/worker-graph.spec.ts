import { readFileSync } from 'fs';
import { join } from 'path';

const readModule = (relativePath: string) =>
  readFileSync(join(__dirname, '..', relativePath), 'utf8');

const importsModule = (source: string, moduleName: string) => {
  const importsBlock = source.match(/imports:\s*\[/);
  if (!importsBlock) return false;
  return new RegExp(`\\b${moduleName}\\b`).test(source);
};

describe('worker dependency graph', () => {
  const appModule = readModule('app.module.ts');
  const workerModule = readModule('queue/queue-worker.module.ts');

  it('the API graph has ViewCountingModule', () => {
    expect(importsModule(appModule, 'ViewCountingModule')).toBe(true);
  });

  it('the worker graph has ViewCountingModule', () => {
    expect(importsModule(workerModule, 'ViewCountingModule')).toBe(true);
  });

  it('any graph carrying StoreModule or CollectionsService also carries ViewCountingModule', () => {
    for (const [name, source] of [
      ['app.module.ts', appModule],
      ['queue/queue-worker.module.ts', workerModule],
    ] as const) {
      const needsIt =
        /\bStoreModule\b/.test(source) || /\bCollectionsService\b/.test(source);
      if (!needsIt) continue;
      expect({ module: name, hasViewCounting: importsModule(source, 'ViewCountingModule') })
        .toEqual({ module: name, hasViewCounting: true });
    }
  });
});
