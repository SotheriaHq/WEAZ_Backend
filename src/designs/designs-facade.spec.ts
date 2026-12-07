import { readFileSync } from 'fs';
import { join } from 'path';

const source = readFileSync(
  join(__dirname, 'designs.service.ts'),
  'utf8',
);

function methodBodies(text: string): Map<string, string> {
  const bodies = new Map<string, string>();
  const signature = /^ {2}(?:private |public )?async ([A-Za-z0-9_]+)\(/gm;
  let match: RegExpExecArray | null;

  while ((match = signature.exec(text))) {
    const name = match[1];

    let parenDepth = 1;
    let cursor = signature.lastIndex;
    while (cursor < text.length && parenDepth > 0) {
      if (text[cursor] === '(') parenDepth += 1;
      else if (text[cursor] === ')') parenDepth -= 1;
      cursor += 1;
    }

    const bodyStart = text.indexOf('{', cursor);
    if (bodyStart < 0) continue;
    let depth = 0;
    let end = bodyStart;
    for (let i = bodyStart; i < text.length; i += 1) {
      if (text[i] === '{') depth += 1;
      else if (text[i] === '}') {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    bodies.set(name, text.slice(bodyStart, end + 1));
  }

  return bodies;
}

const DELEGATES_ELSEWHERE = new Set([
  'getDesignCustomOrderConfiguration',
  'submitDesignCustomFitInquiry',
]);

describe('DesignsService is a facade, not a second implementation', () => {
  const bodies = methodBodies(source);

  it('finds the service methods', () => {
    expect(bodies.size).toBeGreaterThan(15);
    expect(bodies.has('getDesignDetail')).toBe(true);
  });

  it('every method delegates rather than reimplementing', () => {
    const offenders: string[] = [];

    for (const [name, body] of bodies) {
      if (DELEGATES_ELSEWHERE.has(name)) continue;
      const delegates =
        body.includes('this.collectionsService.') ||
        body.includes('this.customOrderConfigurationsService.');
      if (!delegates) offenders.push(name);
    }

    expect({ offenders }).toEqual({ offenders: [] });
  });

  it('never reaches the database directly', () => {
    expect(source).not.toMatch(/this\.prisma\./);
    expect(source).not.toMatch(/PrismaService/);
  });

  it('getDesignDetail forwards the view context to the shared read', () => {
    const body = bodies.get('getDesignDetail') ?? '';
    expect(body).toContain('this.collectionsService.getCollection(');
    expect(body).toContain('viewContext');
  });
});
