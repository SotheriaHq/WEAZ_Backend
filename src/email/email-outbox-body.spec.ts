import { randomBytes } from 'crypto';
import { protectOutboxBody, readOutboxBody, terminalOutboxBodyFields, validateOutboxBodySettings } from './email-outbox-body';

describe('Queued email body protection', () => {
  const row = {
    id: 'mail-row',
    recipientEmailSnapshot: 'recipient@example.invalid',
    scenarioKey: 'auth.password_reset',
    subject: 'Reset',
  };
  const body = { html: '<p>synthetic message</p>', text: 'synthetic code text' };
  const key = () => randomBytes(32).toString('base64');
  const configuration = () => ({ EMAIL_OUTBOX_ENCRYPT_BODIES: 'true', EMAIL_OUTBOX_BODY_KEY: key() });

  it('stores neither body in plaintext and reads legacy rows during rollout', () => {
    const env = configuration();
    const stored = protectOutboxBody(row, body, env);
    expect(stored.html).not.toContain(body.html);
    expect(stored.html).not.toContain(body.text);
    expect(stored.text).toBeNull();
    expect(readOutboxBody({ ...row, ...stored }, env)).toEqual(body);
    expect(readOutboxBody({ ...row, ...body }, {})).toEqual(body);
  });

  it('opens earlier messages with the previous key but seals with the current key', () => {
    const prior = configuration();
    const active = { ...configuration(), EMAIL_OUTBOX_BODY_KEY_PREVIOUS: prior.EMAIL_OUTBOX_BODY_KEY };
    const old = protectOutboxBody(row, body, prior);
    const current = protectOutboxBody(row, body, active);
    expect(readOutboxBody({ ...row, ...old }, active)).toEqual(body);
    expect(readOutboxBody({ ...row, ...current }, active)).toEqual(body);
    expect(() => readOutboxBody({ ...row, ...current }, prior)).toThrow('EMAIL_OUTBOX_BODY_UNAVAILABLE');
  });

  it('rejects tampered content, mismatched binding and missing keys', () => {
    const env = configuration();
    const sealed = protectOutboxBody(row, body, env);
    const fields = sealed.html.split('.');
    fields[fields.length - 1] = (fields.at(-1)?.startsWith('A') ? 'B' : 'A') + fields.at(-1)?.slice(1);
    expect(() => readOutboxBody({ ...row, ...sealed, html: fields.join('.') }, env)).toThrow('EMAIL_OUTBOX_BODY_UNAVAILABLE');
    expect(() => readOutboxBody({ ...row, ...sealed, recipientEmailSnapshot: 'other@example.invalid' }, env)).toThrow('EMAIL_OUTBOX_BODY_UNAVAILABLE');
    expect(() => validateOutboxBodySettings({ EMAIL_OUTBOX_ENCRYPT_BODIES: 'true' })).toThrow('EMAIL_OUTBOX_BODY_UNAVAILABLE');
  });

  it('clears terminal bodies without clearing a retryable one', () => {
    const sealed = protectOutboxBody(row, body, configuration());
    expect(terminalOutboxBodyFields({ ...row, ...sealed }, 'COMPLETED', false)).toEqual({ html: '', text: null });
    expect(terminalOutboxBodyFields({ ...row, ...sealed }, 'FAILED', true)).toEqual({ html: '', text: null });
    expect(terminalOutboxBodyFields({ ...row, ...sealed }, 'FAILED', false)).toEqual({});
  });
});
