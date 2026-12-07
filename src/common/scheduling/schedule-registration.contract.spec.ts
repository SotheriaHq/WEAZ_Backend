import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';











const SRC = join(__dirname, '..', '..');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return name.endsWith('.ts') && !name.endsWith('.spec.ts') ? [path] : [];
  });
}

describe('scheduler registration (CYCLE-I-I14-01)', () => {
  const files = sourceFiles(SRC).map((path) => ({
    path: relative(SRC, path).split(sep).join('/'),
    text: readFileSync(path, 'utf8'),
  }));

  it('registers ScheduleModule.forRoot() in AppModule only', () => {
    const registrations = files
      .filter((file) =>
        /ScheduleModule\s*\.\s*forRoot(Async)?\s*\(/.test(file.text),
      )
      .map((file) => file.path);
    expect(registrations).toEqual(['app.module.ts']);
  });

  it('boots the queue worker from QueueWorkerModule, never AppModule', () => {
    const importsAppModule = /from\s+['"][^'"]*app\.module['"]/;
    const worker = files.find((file) => file.path === 'worker.ts');
    expect(worker?.text).toMatch(
      /createApplicationContext\(\s*QueueWorkerModule/,
    );
    expect(worker?.text).not.toMatch(importsAppModule);
    const workerModule = files.find(
      (file) => file.path === 'queue/queue-worker.module.ts',
    );
    expect(workerModule?.text).toBeDefined();
    expect(workerModule?.text).not.toMatch(importsAppModule);
  });
});
