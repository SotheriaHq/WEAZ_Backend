import { buildPinoModuleParams } from './pino.config';

describe('CYCLE-J-J02-01 request log serializer', () => {
  const serializers = (buildPinoModuleParams().pinoHttp as any).serializers;

  it('drops the query string, where email and reset links carry live tokens', () => {
    const marker = 'SYNTHETIC-RESET-TOKEN-7f3a9c';
    const logged = serializers.req({
      method: 'GET',
      url: `/auth/app-link/reset-password?token=${marker}&next=%2F`,
      ip: '127.0.0.1',
      headers: { authorization: 'Bearer synthetic', cookie: 'rt=synthetic' },
      body: { password: 'synthetic' },
    });
    expect(logged).toEqual({
      method: 'GET',
      url: '/auth/app-link/reset-password',
      ip: '127.0.0.1',
    });
    expect(JSON.stringify(logged)).not.toContain(marker);
  });

  it('keeps the path and masks a checkout recovery token held in the path', () => {
    expect(
      serializers.req({
        method: 'GET',
        url: '/custom-orders/resume/abc123?x=1',
        ip: '::1',
      }).url,
    ).toBe('/custom-orders/resume/<token>');
    expect(
      serializers.req({
        method: 'POST',
        url: '/brands/00000000-0000-4000-8000-000000000001/orders',
        ip: '::1',
      }).url,
    ).toBe('/brands/00000000-0000-4000-8000-000000000001/orders');
  });

  it('logs only the response status', () => {
    expect(
      serializers.res({
        statusCode: 401,
        getHeaders: () => ({ 'set-cookie': 'x' }),
      }),
    ).toEqual({ statusCode: 401 });
  });
});

describe('recovery path redaction', () => {
  it('removes recovery path secrets as well as query tokens', () => {
    const config: any = buildPinoModuleParams();
    const logger = Array.isArray(config.pinoHttp) ? config.pinoHttp[0] : config.pinoHttp;
    expect(logger.serializers.req({ method: 'GET', url: '/custom-orders/resume/private-fixture?token=another' }).url).not.toContain('private-fixture');
  });
});
