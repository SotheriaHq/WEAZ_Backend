import { ConfigService } from '@nestjs/config';
import { EventEmitter } from 'node:events';
import Redis from 'ioredis';
import { lastValueFrom, of, throwError, type Observable } from 'rxjs';
import { MultipartUploadBudget, multipartBudgetConfig, withMultipartReservation } from './multipart-upload-budget';

jest.mock('ioredis', () => ({ __esModule: true, default: jest.fn() }));
const evalLua = jest.fn(), zrem = jest.fn(), disconnect = jest.fn();
const config = (mode: string) => new ConfigService({
  MULTIPART_UPLOAD_BUDGET_MODE: mode,
  MULTIPART_UPLOAD_BUDGET_COUNT: 4,
  MULTIPART_UPLOAD_BUDGET_BYTES: 200 * 1024 * 1024,
});

beforeEach(() => {
  jest.resetAllMocks();
  zrem.mockResolvedValue(1);
  jest.mocked(Redis).mockImplementation(() => ({
    status: 'ready', eval: evalLua, zrem, disconnect, on: jest.fn(),
  } as unknown as Redis));
});

it('is off by default and refuses a byte cap that could permanently block a supported file type', () => {
  expect(multipartBudgetConfig(undefined, undefined, undefined).mode).toBe('off');
  expect(() => multipartBudgetConfig('enforce', 4, 1)).toThrow();
  new MultipartUploadBudget(new ConfigService());
  expect(Redis).not.toHaveBeenCalled();
});

it('uses configured count and byte limits, anonymizes the key and releases once', async () => {
  evalLua.mockResolvedValue(1);
  const budget = new MultipartUploadBudget(config('enforce'));
  const release = await budget.acquire('fixture-account', 1024);
  const [, , key, count, bytes, cost, member] = evalLua.mock.calls[0];
  expect(key).not.toContain('fixture-account');
  expect([count, bytes, cost]).toEqual([4, 200 * 1024 * 1024, 1024]);
  release(); release();
  expect(zrem).toHaveBeenCalledTimes(1);
  expect(zrem).toHaveBeenCalledWith(key, member);
  budget.onModuleDestroy();
  expect(disconnect).toHaveBeenCalledTimes(1);
});

it('distinguishes full and unavailable capacity in enforce mode, while observe preserves the request', async () => {
  evalLua.mockResolvedValueOnce(0).mockRejectedValueOnce(new Error('fixture unavailable')).mockResolvedValueOnce(0);
  const enforced = new MultipartUploadBudget(config('enforce'));
  await expect(enforced.acquire('actor', 1024)).rejects.toMatchObject({ status: 429 });
  await expect(enforced.acquire('actor', 1024)).rejects.toMatchObject({ status: 503 });
  await expect(new MultipartUploadBudget(config('observe')).acquire('actor', 1024)).resolves.toEqual(expect.any(Function));
});

it('releases reservations after completion and errors', async () => {
  const transport = new EventEmitter();
  const release = jest.fn();
  const run = (start: () => Observable<unknown>) =>
    lastValueFrom(withMultipartReservation(async () => release, start, () => false, transport as never));
  await expect(run(() => of('finished'))).resolves.toBe('finished');
  await expect(run(() => throwError(() => new Error('fixture failure')))).rejects.toThrow('fixture failure');
  expect(release).toHaveBeenCalledTimes(2);
  expect(transport.listenerCount('close')).toBe(0);
});

it('releases a reservation that resolves after a disconnected request', async () => {
  const transport = new EventEmitter();
  const start = jest.fn(), release = jest.fn();
  let confirm!: (release: () => void) => void;
  const acquired = new Promise<() => void>(resolve => { confirm = resolve; });
  withMultipartReservation(() => acquired, start, () => false, transport as never).subscribe();
  transport.emit('close');
  confirm(release);
  await acquired;
  expect(start).not.toHaveBeenCalled();
  expect(release).toHaveBeenCalledTimes(1);
});
