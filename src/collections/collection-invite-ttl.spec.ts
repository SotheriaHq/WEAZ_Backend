import * as crypto from 'crypto';
import { BadRequestException } from '@nestjs/common';
import { CollectionsService } from './collections.service';
import { COLLECTION_INVITE_MAX_TTL_SECONDS } from './dto/collection-request-input.dto';

/** Owner decision (1 December): collection invite links live at most 14 days. */
describe('collection invite link lifetime', () => {
  const KEY = 'test-invite-signing-key';
  const NOW = 1_800_000_000_000;
  let previousKey: string | undefined;
  let upsert: jest.Mock;
  let service: CollectionsService;

  const sign = (payload: Record<string, unknown>) => {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = crypto
      .createHmac('sha256', KEY)
      .update(body)
      .digest('base64url');
    return `${body}.${sig}`;
  };
  const decode = (token: string) =>
    JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString('utf8'));

  beforeEach(() => {
    previousKey = process.env.INVITE_TOKEN_SIGNING_KEY;
    process.env.INVITE_TOKEN_SIGNING_KEY = KEY;
    jest.spyOn(Date, 'now').mockReturnValue(NOW);
    upsert = jest.fn().mockResolvedValue({});
    service = Object.create(CollectionsService.prototype) as CollectionsService;
    Object.assign(service, {
      prisma: { collectionAccess: { upsert } },
      assertOwner: jest.fn().mockResolvedValue(undefined),
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (previousKey === undefined) delete process.env.INVITE_TOKEN_SIGNING_KEY;
    else process.env.INVITE_TOKEN_SIGNING_KEY = previousKey;
  });

  it('never issues a link longer than 14 days', async () => {
    const issued = Math.floor(NOW / 1000);
    const { token } = await service.createInviteLink(
      'c1',
      'owner',
      90 * 24 * 3600,
    );
    expect(decode(token).exp - issued).toBe(COLLECTION_INVITE_MAX_TTL_SECONDS);
    const { token: daily } = await service.createInviteLink('c1', 'owner');
    expect(decode(daily).exp - issued).toBe(86400);
  });

  it('accepts a link inside 14 days of issue', async () => {
    const iat =
      Math.floor(NOW / 1000) - (COLLECTION_INVITE_MAX_TTL_SECONDS - 60);
    await service.acceptInvite(
      sign({ cid: 'c1', iat, exp: iat + COLLECTION_INVITE_MAX_TTL_SECONDS }),
      'viewer',
    );
    expect(upsert).toHaveBeenCalledTimes(1);
  });

  it('refuses a link older than 14 days even if it was issued with a later expiry', async () => {
    const iat = Math.floor(NOW / 1000) - COLLECTION_INVITE_MAX_TTL_SECONDS - 1;
    const token = sign({ cid: 'c1', iat, exp: iat + 90 * 24 * 3600 });
    await expect(service.acceptInvite(token, 'viewer')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(upsert).not.toHaveBeenCalled();
  });

  it('refuses a link without an issue time', async () => {
    const token = sign({ cid: 'c1', exp: Math.floor(NOW / 1000) + 3600 });
    await expect(service.acceptInvite(token, 'viewer')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(upsert).not.toHaveBeenCalled();
  });
});
