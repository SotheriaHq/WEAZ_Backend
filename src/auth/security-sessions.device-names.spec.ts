import { SecuritySessionsService } from './security-sessions.service';

describe('SecuritySessionsService.listDevices', () => {
  it('returns the newest browser details with each device, so it can be named', async () => {
    const userAgent = 'Mozilla/5.0 (Windows NT 10.0) Chrome/143.0 Safari/537.36';
    const prisma = {
      $queryRaw: jest.fn().mockResolvedValue([
        {
          key: 'a'.repeat(64),
          deviceName: null,
          userAgent,
          sessionCount: 2n,
          activeSessionCount: 1n,
          lastUsedAt: new Date('2026-12-28T00:00:00.000Z'),
          isCurrentDevice: true,
        },
      ]),
    };
    const service = new SecuritySessionsService(prisma as any);

    const page = await service.listDevices('user-1', 'session-1');

    expect(page.items[0]).toEqual(
      expect.objectContaining({
        deviceName: null,
        userAgent,
        sessionCount: 2,
        activeSessionCount: 1,
      }),
    );
    const [query] = prisma.$queryRaw.mock.calls[0];
    expect(query.sql ?? query.strings.join('')).toContain(
      `FILTER (WHERE r."userAgent" IS NOT NULL))[1] AS "userAgent"`,
    );
  });
});
