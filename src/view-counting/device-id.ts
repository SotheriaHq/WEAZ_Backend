export const ARU_DEVICE_ID_HEADER = 'x-aru-device-id';
export const LEGACY_DEVICE_ID_HEADER = 'x-wiez-device-id';
export const DEVICE_ID_HEADER = ARU_DEVICE_ID_HEADER;

const MAX_DEVICE_ID_LENGTH = 128;

const sanitizeDeviceId = (raw: unknown): string | null => {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_DEVICE_ID_LENGTH) return null;
  return /^[A-Za-z0-9._-]+$/.test(trimmed) ? trimmed : null;
};

export function readDeviceId(req: any): string | null {
  return (
    sanitizeDeviceId(req?.headers?.[ARU_DEVICE_ID_HEADER]) ??
    sanitizeDeviceId(req?.headers?.[LEGACY_DEVICE_ID_HEADER])
  );
}
