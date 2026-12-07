import * as express from 'express';
import * as request from 'supertest';
import {
  createBodyParsers,
  GLOBAL_BODY_LIMIT_CEILING_BYTES,
  parseByteSize,
  resolveGlobalBodyLimit,
} from './body-limits';

const MiB = 1024 * 1024;


function buildApp(configuredLimit?: unknown) {
  const reached: Array<{ path: string; rawBody?: string; body: unknown }> = [];
  const app = express();
  const verify = (req: any, _res: unknown, buf: Buffer) => {
    if (String(req.originalUrl).includes('/webhooks/paystack'))
      req.rawBody = buf.toString('utf8');
  };
  for (const handler of createBodyParsers({ configuredLimit, verify }).handlers)
    app.use(handler);
  app.use((req: any, res: express.Response) => {
    reached.push({ path: req.path, rawBody: req.rawBody, body: req.body });
    res.status(200).json({ ok: true });
  });
  return { app, reached };
}

const jsonOf = (bytes: number) =>
  JSON.stringify({ padding: 'x'.repeat(Math.max(0, bytes - 15)) });

describe('H-CLOSE-02 request body limits', () => {
  it('reads byte sizes the way BODY_LIMIT is written', () => {
    expect(parseByteSize('1mb')).toBe(MiB);
    expect(parseByteSize('512KB')).toBe(512 * 1024);
    expect(parseByteSize('2048')).toBe(2048);
    expect(parseByteSize(4096)).toBe(4096);
    for (const bad of ['', 'ten', '-1mb', '1tb', null, {}, 0, Number.NaN])
      expect(parseByteSize(bad)).toBeNull();
  });

  it('lets BODY_LIMIT lower the ceiling but never raise it (SIT carries 10mb)', () => {
    expect(resolveGlobalBodyLimit(undefined)).toEqual({ limitBytes: MiB });
    expect(resolveGlobalBodyLimit('512kb')).toEqual({ limitBytes: 512 * 1024 });
    const raised = resolveGlobalBodyLimit('10mb');
    expect(raised.limitBytes).toBe(GLOBAL_BODY_LIMIT_CEILING_BYTES);
    expect(raised.warning).toMatch(/above the 1 MiB ceiling/);
    const garbage = resolveGlobalBodyLimit('lots');
    expect(garbage.limitBytes).toBe(MiB);
    expect(garbage.warning).toMatch(/not a byte size/);
  });

  it('refuses an oversized JSON body with 413 before any handler or validation runs', async () => {
    const { app, reached } = buildApp('10mb');
    await request(app)
      .post('/products')
      .set('Content-Type', 'application/json')
      .send(jsonOf(MiB + 1024))
      .expect(413);
    expect(reached).toHaveLength(0);
  });

  it('refuses an oversized urlencoded body with 413', async () => {
    const { app, reached } = buildApp();
    await request(app)
      .post('/auth/login')
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(`a=${'x'.repeat(MiB + 1024)}`)
      .expect(413);
    expect(reached).toHaveLength(0);
  });

  it('still accepts an ordinary JSON body just under the ceiling', async () => {
    const { app, reached } = buildApp('10mb');
    await request(app)
      .post('/brands/b1/collections')
      .set('Content-Type', 'application/json')
      .send(jsonOf(MiB - 4096))
      .expect(200);
    expect(reached).toHaveLength(1);
  });

  it('gives the verification signature route its own 2 MiB limit, and only that route', async () => {
    const { app, reached } = buildApp('10mb');
    const largestSignature = JSON.stringify({
      signatureImage: `data:image/png;base64,${'A'.repeat(1_000_000 - 22)}`,
      signatureMethod: 'DRAWN',
      letterVersion: 1,
      typedSignatureText: 'x'.repeat(200 * 1024),
    });
    expect(Buffer.byteLength(largestSignature)).toBeGreaterThan(MiB);
    await request(app)
      .post('/brands/brand-1/verification/letter/sign?x=1')
      .set('Content-Type', 'application/json')
      .send(largestSignature)
      .expect(200);
    await request(app)
      .post('/brands/brand-1/verification/letter/sign')
      .set('Content-Type', 'application/json')
      .send(jsonOf(2 * MiB + 1024))
      .expect(413);

    await request(app)
      .post('/brands/brand-1/verification/letter/sign/extra')
      .set('Content-Type', 'application/json')
      .send(largestSignature)
      .expect(413);
    await request(app)
      .patch('/brands/brand-1/verification/letter/sign')
      .set('Content-Type', 'application/json')
      .send(largestSignature)
      .expect(413);
    expect(reached).toHaveLength(1);
  });

  it('keeps the old 10 MiB limit for store policies, whose size chart image travels inline', async () => {
    const { app, reached } = buildApp('10mb');
    const chart = JSON.stringify({
      sizeChart: {
        url: `data:image/jpeg;base64,${'A'.repeat(6 * MiB)}`,
        system: 'custom',
      },
    });
    await request(app)
      .patch('/store/policies')
      .set('Content-Type', 'application/json')
      .send(chart)
      .expect(200);
    await request(app)
      .patch('/store/policies')
      .set('Content-Type', 'application/json')
      .send(jsonOf(10 * MiB + 1024))
      .expect(413);
    await request(app)
      .patch('/store/profile')
      .set('Content-Type', 'application/json')
      .send(chart)
      .expect(413);
    expect(reached).toHaveLength(1);
  });

  it('keeps the exact webhook bytes for signature checks', async () => {
    const { app, reached } = buildApp();
    const payload = '{"event":"charge.success", "data":{"id":1}}';
    await request(app)
      .post('/webhooks/paystack')
      .set('Content-Type', 'application/json')
      .send(payload)
      .expect(200);
    expect(reached[0].rawBody).toBe(payload);
  });

  it('leaves multipart bodies to the upload interceptors', async () => {
    const { app, reached } = buildApp();
    await request(app)
      .post('/upload')
      .attach('file', Buffer.alloc(MiB + 4096, 1), 'big.bin')
      .expect(200);
    expect(reached).toHaveLength(1);

    expect(reached[0].body ?? {}).toEqual({});
  });
});
