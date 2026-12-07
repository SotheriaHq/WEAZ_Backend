import { createHash } from 'crypto';

export const monitoringKeys = (environment: string) => {
  const root = `wiez:tgmon:${environment.toLowerCase()}`;
  return {
    counter: (bucket: string) => `${root}:count:${bucket}`,
    sent: (id: string) => `${root}:sent:${id}`,
    threshold: (eventKey: string, bucket: number) =>
      `${root}:thr:${eventKey}:${bucket}`,
    cooldown: (id: string) => `${root}:cooldown:${id}`,
    report: (kind: string, windowEndIso: string) =>
      `${root}:report:${kind}:${windowEndIso}`,
    reportLog: () => `${root}:report-log`,
    watchState: () => `${root}:watch:state`,
    queueFailed: () => `${root}:watch:queue-failed`,
  };
};

export const COUNTER_TTL_SECONDS = 8 * 24 * 60 * 60;
export const SENT_MARKER_TTL_SECONDS = 14 * 24 * 60 * 60;
export const REPORT_RECORD_TTL_SECONDS = 35 * 24 * 60 * 60;

export function stableId(
  ...parts: Array<string | number | null | undefined>
): string {
  return createHash('sha256')
    .update(parts.map((part) => String(part ?? '')).join('\u001f'))
    .digest('hex')
    .slice(0, 40);
}
