import type * as Sentry from '@sentry/nestjs';
import type { Breadcrumb, ErrorEvent, Event, Log } from '@sentry/nestjs';
import { selectedSetupTelemetryRoute } from '../http/selected-sit-setup-path';

type InitOptions = NonNullable<Parameters<typeof Sentry.init>[0]>;
type SpanJSON = Parameters<NonNullable<InitOptions['beforeSendSpan']>>[0];
type TransactionEvent = Parameters<
  NonNullable<InitOptions['beforeSendTransaction']>
>[0];


const SAFE_HEADERS = new Set([
  'accept',
  'content-type',
  'user-agent',
  'x-request-id',
  'x-aru-platform',
  'x-wiez-platform',
]);

const SENSITIVE_KEY =
  /pass(word|code)?|secret|token|authori[sz]ation|cookie|signature|api[-_]?key|private[-_]?key|cvv|card[-_]?number|account[-_]?number|refresh|proof|recovery[-_]?codes?|credential|nonce|ciphertext|capability|totp|factor[-_]?id/i;
const EXACT_SENSITIVE_KEY = /^(code|otp|pin|auth|key|email)$/i;

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY.test(key) || EXACT_SENSITIVE_KEY.test(key);
}

export function redactSensitiveText(value: string): string {
  return (
    value
      .replace(/otpauth:\/\/[^\s"'<>]+/gi, '<authenticator-enrollment>')
      // These segments are checkout recovery credentials, not resource IDs.
      .replace(
        /(\/custom-orders\/(?:checkout-sessions\/)?resume\/)[^\s/?#"'<>),;]+/gi,
        '$1<token>',
      )
      .replace(
        /([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi,
        '$1<credentials>@',
      )
      .replace(/(https?:\/\/[^\s?#"'<>]+)\?[^\s"'<>]*/gi, '$1?<query>')
      .replace(/(https?:\/\/[^\s?#"'<>]+)#[^\s"'<>]*/gi, '$1#<fragment>')
      .replace(/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, '<jwt>')
      .replace(/\b(sk|rk)_(live|test)_[A-Za-z0-9]+/g, '<provider-secret>')
      .replace(/\bAUTH_[A-Za-z0-9]{6,}\b/g, '<authorization-code>')
      .replace(
        /X-Amz-(Signature|Credential|Security-Token)=[^&\s"']+/gi,
        'X-Amz-$1=<redacted>',
      )
      .replace(/[^\s@"'<>(),;:]+@[^\s@"'<>(),;:]+\.[a-z]{2,}/gi, '<email>')
      .replace(/\b(bearer)\s+[\w.~+/-]+=*/gi, '$1 <redacted>')
      .replace(
        /\b(token|secret|password|authorization|api[_-]?key)\b(\s*[:=]\s*)[^\s,;&"']+/gi,
        '$1$2<redacted>',
      )
      .replace(/\b[A-Za-z0-9_-]{40,}\b/g, '<redacted>')
  );
}

export function stripQuery(url: string): string {
  return redactSensitiveText(url.replace(/[?#].*$/, ''));
}

function scrubValue(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return redactSensitiveText(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= 6) return '<truncated>';
  if (Array.isArray(value))
    return value.map((entry) => scrubValue(entry, depth + 1));
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    result[key] = isSensitiveKey(key)
      ? '<redacted>'
      : scrubValue(entry, depth + 1);
  }
  return result;
}

function scrubUrlFields(data: Record<string, unknown> | undefined) {
  if (!data) return data;
  const result = scrubValue(data) as Record<string, unknown>;
  for (const key of [
    'url',
    'http.url',
    'url.full',
    'http.query',
    'url.query',
    'from',
    'to',
  ]) {
    const value = data[key];
    if (typeof value === 'string') {
      result[key] = key.endsWith('query') ? '<query>' : stripQuery(value);
    }
  }
  return result;
}

export function scrubBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb {
  return {
    ...breadcrumb,
    ...(breadcrumb.message
      ? { message: redactSensitiveText(breadcrumb.message) }
      : {}),
    ...(breadcrumb.data ? { data: scrubUrlFields(breadcrumb.data) } : {}),
  };
}

export function scrubSpan(span: SpanJSON): SpanJSON {
  return {
    ...span,
    ...(span.description
      ? { description: redactSensitiveText(span.description) }
      : {}),
    ...(span.data
      ? { data: scrubUrlFields(span.data) as SpanJSON['data'] }
      : {}),
  };
}

export function scrubEvent<T extends Event>(event: T): T {
  if (event.request) {
    const request = event.request;
    if (request.url) request.url = stripQuery(request.url);
    delete request.query_string;
    delete request.cookies;
    delete request.data;
    if (request.headers) {
      request.headers = Object.fromEntries(
        Object.entries(request.headers).filter(([name]) =>
          SAFE_HEADERS.has(name.toLowerCase()),
        ),
      );
    }
  }
  if (typeof event.message === 'string')
    event.message = redactSensitiveText(event.message);
  if (event.logentry?.message)
    event.logentry.message = redactSensitiveText(event.logentry.message);
  for (const exception of event.exception?.values ?? []) {
    if (exception.value) exception.value = redactSensitiveText(exception.value);
  }
  if (event.transaction)
    event.transaction = redactSensitiveText(stripQuery(event.transaction));
  if (event.extra) event.extra = scrubValue(event.extra) as Event['extra'];
  if (event.contexts)
    event.contexts = scrubValue(event.contexts) as Event['contexts'];
  if (event.tags) event.tags = scrubValue(event.tags) as Event['tags'];
  if (event.user)
    event.user = event.user.id ? { id: event.user.id } : undefined;
  if (event.breadcrumbs)
    event.breadcrumbs = event.breadcrumbs.map(scrubBreadcrumb);
  if (event.spans) event.spans = event.spans.map(scrubSpan);
  return event;
}

export function scrubLog(log: Log): Log {
  return {
    ...log,
    message:
      typeof log.message === 'string'
        ? redactSensitiveText(log.message)
        : log.message,
    ...(log.attributes
      ? { attributes: scrubValue(log.attributes) as Log['attributes'] }
      : {}),
  };
}

function selectedSetupTelemetryValue(value:unknown,depth=0):boolean {
  if(typeof value==='string')return selectedSetupTelemetryRoute(value);
  if(!value||typeof value!=='object'||depth>=6)return false;
  if(Array.isArray(value))return value.some(v=>selectedSetupTelemetryValue(v,depth+1));
  return Object.values(value).some(v=>selectedSetupTelemetryValue(v,depth+1));
}
const selectedSetupEvent = (event:Event) => selectedSetupTelemetryRoute(event.request?.url)||selectedSetupTelemetryRoute(event.transaction);
export const sentryScrubHooks = {
  beforeSend: (event: ErrorEvent) => selectedSetupEvent(event)?null:scrubEvent(event),
  beforeSendTransaction: (event: TransactionEvent) => selectedSetupEvent(event)?null:scrubEvent(event),
  // Sentry span hook must return a span, never emit selected request data.
  beforeSendSpan: (span: SpanJSON) => selectedSetupTelemetryValue(span.description)||selectedSetupTelemetryValue(span.data)
    ? {trace_id:span.trace_id,span_id:span.span_id,parent_span_id:span.parent_span_id,start_timestamp:span.start_timestamp,timestamp:span.timestamp,description:'selected-setup-private',data:{}} as SpanJSON : scrubSpan(span),
  beforeBreadcrumb: (breadcrumb: Breadcrumb) => selectedSetupTelemetryValue(breadcrumb.message)||selectedSetupTelemetryValue(breadcrumb.data)?null:scrubBreadcrumb(breadcrumb),
  beforeSendLog: (log: Log) => selectedSetupTelemetryValue(log.message)||selectedSetupTelemetryValue(log.attributes)?null:scrubLog(log),
};
