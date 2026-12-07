import { readDeviceId } from './device-id';

export type ViewRequestContext = {
  viewerRole?: string | null;
  deviceId?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  eventId?: string | null;
};

export function viewContextFromRequest(req: any): ViewRequestContext {
  return {
    viewerRole: req?.user?.role ?? null,
    deviceId: readDeviceId(req),
    ipAddress: req?.ip || req?.connection?.remoteAddress || null,
    userAgent: req?.headers?.['user-agent'] ?? null,
  };
}
