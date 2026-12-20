import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';

export const EMAIL_OUTBOX_BODY_PREFIX = 'aru-mail:v1.';
const BODY_LIMIT = 1024 * 1024;

type Body = { html: string; text: string | null };
type Binding = { id: string; scenarioKey: string; recipientEmailSnapshot: string; subject: string };
type Config = Record<string, string | undefined>;

function unavailable(): Error {
  return new Error('EMAIL_OUTBOX_BODY_UNAVAILABLE');
}

function configuredKey(value: string | undefined): Buffer {
  if (!value) throw unavailable();
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length !== 32 || bytes.toString('base64') !== value) throw unavailable();
  return bytes;
}

function keyId(key: Buffer): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 24);
}

function bindingBytes(row: Binding): Buffer {
  return Buffer.from(JSON.stringify(['aru:email-outbox:v1', row.id, row.scenarioKey, row.recipientEmailSnapshot, row.subject]));
}

function decode(value: string, size?: number): Buffer {
  const bytes = Buffer.from(value, 'base64url');
  if (!bytes.length || bytes.toString('base64url') !== value || (size !== undefined && bytes.length !== size)) {
    throw unavailable();
  }
  return bytes;
}

export function validateOutboxBodySettings(env: Config = process.env): void {
  const enabled = env.EMAIL_OUTBOX_ENCRYPT_BODIES;
  if (enabled !== undefined && enabled !== '' && enabled !== 'true' && enabled !== 'false') throw unavailable();
  if (enabled === 'true' || env.EMAIL_OUTBOX_BODY_KEY) configuredKey(env.EMAIL_OUTBOX_BODY_KEY);
  if (env.EMAIL_OUTBOX_BODY_KEY_PREVIOUS) configuredKey(env.EMAIL_OUTBOX_BODY_KEY_PREVIOUS);
}

export function protectOutboxBody(row: Binding, body: Body, env: Config = process.env): Body {
  if (env.EMAIL_OUTBOX_ENCRYPT_BODIES !== 'true') return body;
  const key = configuredKey(env.EMAIL_OUTBOX_BODY_KEY);
  const payload = JSON.stringify(body);
  if (Buffer.byteLength(payload) > BODY_LIMIT) throw unavailable();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  cipher.setAAD(bindingBytes(row));
  const sealed = Buffer.concat([cipher.update(payload, 'utf8'), cipher.final()]);
  const fields = [keyId(key), iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), sealed.toString('base64url')];
  return { html: EMAIL_OUTBOX_BODY_PREFIX + fields.join('.'), text: null };
}

export function readOutboxBody(row: Binding & Body, env: Config = process.env): Body {
  if (!row.html.startsWith('aru-mail:')) return { html: row.html, text: row.text };
  try {
    if (!row.html.startsWith(EMAIL_OUTBOX_BODY_PREFIX) || row.text !== null ||
        row.html.length > Math.ceil(BODY_LIMIT * 4 / 3) + 128) throw unavailable();
    const [id, nonce, tag, data, extra] = row.html.slice(EMAIL_OUTBOX_BODY_PREFIX.length).split('.');
    if (extra !== undefined || !/^[0-9a-f]{24}$/.test(id)) throw unavailable();
    const key = [env.EMAIL_OUTBOX_BODY_KEY, env.EMAIL_OUTBOX_BODY_KEY_PREVIOUS]
      .filter(Boolean).map(configuredKey).find((candidate) => keyId(candidate) === id);
    if (!key) throw unavailable();
    const iv = decode(nonce, 12);
    const authTag = decode(tag, 16);
    const sealed = decode(data);
    if (sealed.length > BODY_LIMIT) throw unavailable();
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    decipher.setAAD(bindingBytes(row));
    decipher.setAuthTag(authTag);
    const decoded = JSON.parse(Buffer.concat([decipher.update(sealed), decipher.final()]).toString('utf8')) as Partial<Body>;
    if (typeof decoded?.html !== 'string' || (decoded.text !== null && typeof decoded.text !== 'string')) throw unavailable();
    return { html: decoded.html, text: decoded.text };
  } catch {
    throw unavailable();
  }
}

export function terminalOutboxBodyFields(
  row: Body & { scenarioKey: string },
  status: unknown,
  exhausted: boolean,
): Partial<Body> {
  if ((status === 'COMPLETED' || (status === 'FAILED' && exhausted)) &&
      (row.scenarioKey.startsWith('auth.') || row.html.startsWith('aru-mail:'))) {
    return { html: '', text: null };
  }
  return {};
}
