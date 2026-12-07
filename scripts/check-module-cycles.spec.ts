import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';


const CHECKER = path.join(__dirname, 'check-module-cycles.js');

function check(modules: Record<string, string>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cycles-'));
  try {
    for (const [name, source] of Object.entries(modules)) {
      fs.writeFileSync(path.join(root, name), source);
    }
    try {
      const stdout = execFileSync(process.execPath, [CHECKER, root], {
        encoding: 'utf8',
      });
      return { code: 0, output: stdout };
    } catch (error: any) {
      return {
        code: error.status as number,
        output: `${error.stdout ?? ''}${error.stderr ?? ''}`,
      };
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const mod = (name: string, imports: string) =>
  `import { Module, forwardRef } from '@nestjs/common';
@Module({ imports: [${imports}] })
export class ${name} {}`;

describe('check-module-cycles', () => {
  it('passes a graph with no cycles', () => {
    const result = check({
      'a.module.ts': mod('AModule', 'BModule'),
      'b.module.ts': mod('BModule', ''),
    });

    expect(result.code).toBe(0);
    expect(result.output).toContain('OK');
  });

  it('fails a two-module cycle with no forwardRef', () => {
    const result = check({
      'a.module.ts': mod('AModule', 'BModule'),
      'b.module.ts': mod('BModule', 'AModule'),
    });

    expect(result.code).toBe(1);
    expect(result.output).toContain('forwardRef(() => BModule)');
  });

  it('passes a two-module cycle deferred on both sides', () => {
    const result = check({
      'a.module.ts': mod('AModule', 'forwardRef(() => BModule)'),
      'b.module.ts': mod('BModule', 'forwardRef(() => AModule)'),
    });

    expect(result.code).toBe(0);
  });

  it('fails the three-module ring that killed the worker, even with ONE forwardRef', () => {
    const result = check({
      'store.module.ts': mod('StoreModule', 'CategoriesModule'),
      'categories.module.ts': mod(
        'CategoriesModule',
        'forwardRef(() => CollectionsModule)',
      ),
      'collections.module.ts': mod('CollectionsModule', 'StoreModule'),
    });

    expect(result.code).toBe(1);
    expect(result.output).toContain('forwardRef(() => CategoriesModule)');
    expect(result.output).toContain('forwardRef(() => StoreModule)');
  });

  it('passes that same ring once every bare edge is deferred', () => {
    const result = check({
      'store.module.ts': mod('StoreModule', 'forwardRef(() => CategoriesModule)'),
      'categories.module.ts': mod(
        'CategoriesModule',
        'forwardRef(() => CollectionsModule)',
      ),
      'collections.module.ts': mod(
        'CollectionsModule',
        'forwardRef(() => StoreModule)',
      ),
    });

    expect(result.code).toBe(0);
  });

  it('ignores a commented-out import rather than reporting a phantom cycle', () => {
    const result = check({
      'a.module.ts': mod('AModule', 'BModule'),
      'b.module.ts': `import { Module } from '@nestjs/common';
@Module({ imports: [/* AModule, */] })
export class BModule {}`,
    });

    expect(result.code).toBe(0);
  });

  describe('single PrismaService', () => {
    const prismaModule = `import { Global, Module } from '@nestjs/common';
import { PrismaService } from './prisma.service';
@Global()
@Module({ providers: [PrismaService], exports: [PrismaService] })
export class PrismaModule {}`;

    it('allows the declaration in prisma.module.ts itself', () => {
      const result = check({
        'prisma.module.ts': prismaModule,
        'a.module.ts': mod('AModule', ''),
      });

      expect(result.code).toBe(0);
    });

    it('fails a module that re-declares PrismaService', () => {
      const result = check({
        'prisma.module.ts': prismaModule,
        'a.module.ts': `import { Module } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
@Module({ imports: [], providers: [AService, PrismaService] })
export class AModule {}`,
      });

      expect(result.code).toBe(1);
      expect(result.output).toContain('a.module.ts');
      expect(result.output).toContain('SECOND PrismaClient');
    });

    it('does not fire on a module that merely INJECTS it', () => {
      const result = check({
        'prisma.module.ts': prismaModule,
        'a.module.ts': `import { Module } from '@nestjs/common';
// AService injects PrismaService via the @Global PrismaModule.
@Module({ imports: [], providers: [AService] })
export class AModule {}`,
      });

      expect(result.code).toBe(0);
    });
  });

  it('reports the live repository as clean', () => {
    const result = check({});
    const real = execFileSync(process.execPath, [CHECKER], { encoding: 'utf8' });

    expect(result.code).toBe(0);
    expect(real).toContain('every edge in a cycle deferred');
  });
});
