import { TokenService } from './general.helper';
import { issueOfflineLogoutProof } from './offline-logout-proof';

describe('deferred logout revocation target', () => {
  it('returns a revocation-only proof to browser logins and leaves refresh credentials mobile-only', async () => {
    const session = { accessToken: 'access', refreshToken: 'refresh', ttl: 12000,
      logoutRevocationProof: 'proof', logoutRevocationExpiresAt: new Date(Date.now() + 10000).toISOString() };
    const createBoundSession = jest.fn().mockResolvedValue(session);
    const isMobileClient = jest.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    const service = Object.assign(Object.create(TokenService.prototype), { createBoundSession, isMobileClient }) as TokenService;
    const args = [{ id: 'user', authVersion: 1 }, {}, {}] as unknown as Parameters<TokenService['generateTokens']>;
    const browser = await service.generateTokens(...args);
    expect(browser).toEqual({ accessToken: 'access', logoutRevocationProof: 'proof', logoutRevocationExpiresAt: session.logoutRevocationExpiresAt });
    expect(browser).not.toHaveProperty('refreshToken');
    expect(await service.generateTokens(...args)).toEqual({ ...browser, refreshToken: 'refresh' });
  });
  it('serializes and deletes only the issued session in both initial and repeated requests', async () => {
    const target = {
      sid: '123e4567-e89b-12d3-a456-426614174000',
      sub: '123e4567-e89b-12d3-a456-426614174001',
      authVersion: 4,
    };
    const secret = 'synthetic-refresh-pepper';
    const deleteMany = jest.fn().mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    const tx = { $queryRaw: jest.fn().mockResolvedValue([]), refreshToken: { deleteMany } };
    const transact = jest.fn(async (work) => work(tx));
    const service = Object.assign(Object.create(TokenService.prototype), {
      configService: { get: (key: string) => key === 'REFRESH_TOKEN_HASH_SECRET' ? secret : undefined },
      prisma: { $transaction: transact },
    }) as TokenService;
    const { logoutRevocationProof } = issueOfflineLogoutProof(target, Date.now() + 10000, secret);

    await expect(service.revokeOfflineLogoutProof(undefined)).resolves.toBeUndefined();
    expect(transact).not.toHaveBeenCalled();
    await expect(service.revokeOfflineLogoutProof(logoutRevocationProof)).resolves.toBeUndefined();
    await expect(service.revokeOfflineLogoutProof(logoutRevocationProof)).resolves.toBeUndefined();
    expect(tx.$queryRaw).toHaveBeenCalledTimes(2);
    expect(deleteMany.mock.calls).toEqual(Array.from({ length: 2 }, () => [{
      where: { id: target.sid, userId: target.sub, sessionVersion: 1, issuedAuthVersion: target.authVersion },
    }]));
  });
});
