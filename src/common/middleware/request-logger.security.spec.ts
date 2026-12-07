import { Logger } from '@nestjs/common';
import { requestLoggerMiddleware } from './request-logger.middleware';

describe('HTTP recovery credential redaction', () => {
  it('does not log path or query credentials when a request finishes', () => {
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    let finish = () => {};
    const response: any = { statusCode: 200, setHeader: jest.fn(), on: (_event: string, callback: () => void) => { finish = callback; } };
    requestLoggerMiddleware({ method: 'GET', headers: {}, originalUrl: '/custom-orders/resume/private-fixture?token=other-fixture' } as any, response, () => {});
    finish();
    expect(log).toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toContain('private-fixture');
    expect(JSON.stringify(log.mock.calls)).not.toContain('other-fixture');
    log.mockRestore();
  });
});
