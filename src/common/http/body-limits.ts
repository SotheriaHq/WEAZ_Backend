import * as bodyParser from 'body-parser';
import type { Request, RequestHandler, Response } from 'express';












export const GLOBAL_BODY_LIMIT_CEILING_BYTES = 1024 * 1024;


export const ROUTE_BODY_LIMITS: ReadonlyArray<{
  name: string;
  method: 'POST' | 'PUT' | 'PATCH';
  pattern: RegExp;
  limitBytes: number;
}> = [
  {


    name: 'verification-letter-signature',
    method: 'POST',
    pattern: /^\/brands\/[^/]+\/verification\/letter\/sign\/?$/,
    limitBytes: 2 * 1024 * 1024,
  },
  {




    name: 'store-policies-inline-size-chart',
    method: 'PATCH',
    pattern: /^\/store\/policies\/?$/,
    limitBytes: 10 * 1024 * 1024,
  },
];

const UNITS: Record<string, number> = {
  '': 1,
  b: 1,
  kb: 1024,
  mb: 1024 * 1024,
  gb: 1024 * 1024 * 1024,
};


export function parseByteSize(value: unknown): number | null {
  if (typeof value === 'number')
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
  if (typeof value !== 'string') return null;
  const match = /^\s*(\d+(?:\.\d+)?)\s*([kmg]?b)?\s*$/i.exec(value);
  if (!match) return null;
  const bytes = Number(match[1]) * UNITS[(match[2] ?? '').toLowerCase()];
  return Number.isFinite(bytes) && bytes > 0 ? Math.floor(bytes) : null;
}

export interface ResolvedBodyLimit {
  limitBytes: number;

  warning?: string;
}

export function resolveGlobalBodyLimit(configured: unknown): ResolvedBodyLimit {
  const ceiling = GLOBAL_BODY_LIMIT_CEILING_BYTES;
  if (configured === undefined || configured === null || configured === '')
    return { limitBytes: ceiling };
  const parsed = parseByteSize(configured);
  if (parsed === null)
    return {
      limitBytes: ceiling,
      warning: 'BODY_LIMIT is not a byte size; using the 1 MiB ceiling',
    };
  if (parsed > ceiling)
    return {
      limitBytes: ceiling,
      warning: `BODY_LIMIT (${parsed} bytes) is above the 1 MiB ceiling; using the ceiling`,
    };
  return { limitBytes: parsed };
}

type RawBodyVerifier = (req: Request, res: Response, buf: Buffer) => void;

function pathOf(req: Request): string {
  const raw = String(req.originalUrl ?? req.url ?? '');
  const query = raw.indexOf('?');
  return query === -1 ? raw : raw.slice(0, query);
}






export function createBodyParsers(options: {
  configuredLimit: unknown;
  verify: RawBodyVerifier;
}): { handlers: RequestHandler[]; resolved: ResolvedBodyLimit } {
  const resolved = resolveGlobalBodyLimit(options.configuredLimit);
  const routeParsers: RequestHandler[] = ROUTE_BODY_LIMITS.map((route) => {
    const parser = bodyParser.json({
      limit: route.limitBytes,
      verify: options.verify,
    }) as RequestHandler;
    return (req, res, next) => {
      if (req.method !== route.method || !route.pattern.test(pathOf(req)))
        return next();
      return parser(req, res, next);
    };
  });
  return {
    resolved,
    handlers: [
      ...routeParsers,
      bodyParser.json({
        limit: resolved.limitBytes,
        verify: options.verify,
      }) as RequestHandler,
      bodyParser.urlencoded({
        extended: true,
        limit: resolved.limitBytes,
        verify: options.verify,
      }) as RequestHandler,
    ],
  };
}
