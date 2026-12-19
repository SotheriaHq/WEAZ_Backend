import { Logger } from '@nestjs/common';
import { v4 as uuidv4 } from 'uuid';
import type { NextFunction, Request, Response } from 'express';
import { stripQuery } from '../observability/sentry-scrub';
import { publicSponsoredRequest } from '../../sponsored-placements/sponsored-placements.policy';

const httpLogger = new Logger('HTTP');

export function requestLoggerMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  const existing = req.headers['x-request-id'];
  const requestId =
    (typeof existing === 'string' && existing.trim()) || uuidv4();

  (req as any).requestId = requestId;
  res.setHeader('x-request-id', requestId);

  const start = Date.now();

  res.on('finish', () => {
    if (publicSponsoredRequest(req.originalUrl || req.url || '')) return;
    const durationMs = Date.now() - start;
    const method = req.method;
    const path = stripQuery(req.originalUrl || req.url || '');
    const status = res.statusCode;
    const user = (req as any).user as
      | { id?: string; sub?: string; brandId?: string }
      | undefined;
    const userId = user?.id ?? user?.sub;
    const brandId = user?.brandId;

    const msg = JSON.stringify({
      timestamp: new Date().toISOString(),
      requestId,
      userId: userId ?? null,
      brandId: brandId ?? null,
      method,
      path,
      status,
      durationMs,
      ip: req.ip,
    });

    if (durationMs >= 2000) {
      httpLogger.warn(msg);
    } else {
      httpLogger.log(msg);
    }
  });

  next();
}
