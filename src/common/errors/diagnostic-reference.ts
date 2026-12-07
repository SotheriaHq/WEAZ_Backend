const REFERENCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;

type RequestWithId = {
  requestId?: unknown;
  headers?: Record<string, string | string[] | undefined>;
};

export function diagnosticReference(
  request: RequestWithId | null | undefined,
): string | undefined {
  if (!request) return undefined;
  const header = request.headers?.['x-request-id'];
  const candidate =
    request.requestId ?? (Array.isArray(header) ? header[0] : header);
  if (typeof candidate !== 'string') return undefined;
  const value = candidate.trim();
  return REFERENCE_PATTERN.test(value) ? value : undefined;
}
