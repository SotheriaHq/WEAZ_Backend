import 'reflect-metadata';

import { createServer, type Server as HttpServer } from 'http';
import type { AddressInfo } from 'net';

import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { Server } from 'socket.io';
// The backend compiles without esModuleInterop; `ws` is CommonJS (same
// pattern as `import * as request from 'supertest'` in other specs).
import * as WebSocket from 'ws';

import { CreateUserDto } from 'src/auth/dto/create-auth.dto';
import { GoogleAuthDto } from 'src/auth/dto/google-auth.dto';
import { BrandsService } from 'src/brands/brands.service';
import { toSingleLineEmailSubject } from 'src/email/email.service';
import {
  allowRealtimeHandshake,
  resetRealtimeOriginPolicyForTests,
} from 'src/realtime/events.gateway';
import {
  createOriginPolicy,
  DEV_BROWSER_ORIGINS,
  isRealtimeHandshakeAllowed,
} from './origin-policy';

/**
 * Cycle H (traditional cybersecurity) backend regressions.
 *
 * - CYCLE-H-H09-01: one origin policy for HTTP CORS and the realtime socket;
 *   the WebSocket upgrade itself refuses foreign origins.
 * - CYCLE-H-H15-02: email subjects are a single header line.
 * - REVIEW-G-G03-02: signup brand names share the 120-character profile cap.
 * - REVIEW-G-G02-01: the unbound legacy verification writer is gone.
 */
describe('Cycle H traditional cybersecurity', () => {
  const SITE = 'https://weaz.me';

  describe('CYCLE-H-H09-01 origin policy', () => {
    const production = createOriginPolicy({
      configuredOrigins: `${SITE}, https://www.weaz.me`,
      nodeEnv: 'production',
    });

    it('keeps local development origins out of production', () => {
      for (const origin of DEV_BROWSER_ORIGINS) {
        expect(production.isAllowed(origin)).toBe(false);
      }
      expect(production.allowedOrigins).toEqual([SITE, 'https://www.weaz.me']);
    });

    it('adds them outside production only', () => {
      const development = createOriginPolicy({
        configuredOrigins: SITE,
        nodeEnv: 'development',
      });
      expect(development.isAllowed('http://localhost:5173')).toBe(true);
      expect(development.isAllowed('http://127.0.0.1:5173')).toBe(true);
    });

    it.each([
      'https://evil.example',
      'null',
      'https://weaz.me.evil.example',
      'https://evilweaz.me',
      'http://weaz.me',
      'javascript:alert(1)',
    ])('refuses %s', (origin) => {
      expect(production.isAllowed(origin)).toBe(false);
    });

    it('admits private-network origins only when explicitly enabled', () => {
      expect(production.isAllowed('http://192.168.1.20:5173')).toBe(false);
      const lan = createOriginPolicy({
        configuredOrigins: SITE,
        nodeEnv: 'production',
        allowPrivateNetwork: true,
      });
      expect(lan.isAllowed('http://192.168.1.20:5173')).toBe(true);
      expect(lan.isAllowed('https://evil.example')).toBe(false);
    });

    describe('handshake', () => {
      const headers = (extra: Record<string, string>) => ({
        host: 'api.weaz.me',
        ...extra,
      });

      it('admits the web app and clients that send no Origin', () => {
        expect(
          isRealtimeHandshakeAllowed(headers({ origin: SITE }), production),
        ).toBe(true);
        expect(isRealtimeHandshakeAllowed(headers({}), production)).toBe(true);
      });

      it("admits React Native's own-origin header (Origin = the API host)", () => {
        expect(
          isRealtimeHandshakeAllowed(
            headers({ origin: 'https://api.weaz.me' }),
            production,
          ),
        ).toBe(true);
        // Behind the proxy the upstream Host may differ; X-Forwarded-Host holds it.
        expect(
          isRealtimeHandshakeAllowed(
            {
              host: '127.0.0.1:3040',
              'x-forwarded-host': 'api.weaz.me',
              origin: 'https://api.weaz.me',
            },
            production,
          ),
        ).toBe(true);
        // Expo on a LAN: Origin and Host are the same development address.
        expect(
          isRealtimeHandshakeAllowed(
            {
              host: '192.168.1.20:3040',
              origin: 'http://192.168.1.20:3040',
            },
            production,
          ),
        ).toBe(true);
      });

      it.each([
        'https://evil.example',
        'http://localhost:5173',
        'null',
        'https://api.weaz.me.evil.example',
        'file://api.weaz.me',
      ])('refuses a %s page', (origin) => {
        expect(
          isRealtimeHandshakeAllowed(headers({ origin }), production),
        ).toBe(false);
      });
    });
  });

  /**
   * A real Socket.IO server with the gateway's `allowRequest`, on loopback.
   * Raw WebSocket upgrades prove the upgrade itself is refused: the old
   * configuration answered `101 Switching Protocols` to any Origin.
   */
  describe('CYCLE-H-H09-01 real Socket.IO handshake', () => {
    let httpServer: HttpServer;
    let io: Server;
    let port: number;
    const saved = {
      origins: process.env.CORS_ALLOWED_ORIGINS,
      nodeEnv: process.env.NODE_ENV,
      lan: process.env.CORS_ALLOW_PRIVATE_NETWORK,
    };

    beforeAll(async () => {
      process.env.CORS_ALLOWED_ORIGINS = SITE;
      process.env.NODE_ENV = 'production';
      delete process.env.CORS_ALLOW_PRIVATE_NETWORK;
      resetRealtimeOriginPolicyForTests();
      httpServer = createServer();
      io = new Server(httpServer, { allowRequest: allowRealtimeHandshake });
      io.on('connection', (socket) => socket.emit('hello'));
      await new Promise<void>((resolve) =>
        httpServer.listen(0, '127.0.0.1', resolve),
      );
      port = (httpServer.address() as AddressInfo).port;
    });

    afterAll(async () => {
      await new Promise<void>((resolve) => io.close(() => resolve()));
      for (const [key, value] of [
        ['CORS_ALLOWED_ORIGINS', saved.origins],
        ['NODE_ENV', saved.nodeEnv],
        ['CORS_ALLOW_PRIVATE_NETWORK', saved.lan],
      ] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      resetRealtimeOriginPolicyForTests();
    });

    const upgrade = (origin?: string) =>
      new Promise<number>((resolve, reject) => {
        const socket = new WebSocket(
          `ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`,
          origin ? { origin } : {},
        );
        const timer = setTimeout(() => reject(new Error('timeout')), 5000);
        socket.on('open', () => {
          clearTimeout(timer);
          socket.close();
          resolve(101);
        });
        socket.on('unexpected-response', (_req, res) => {
          clearTimeout(timer);
          resolve(res.statusCode ?? 0);
          socket.terminate();
        });
        socket.on('error', () => undefined);
      });

    const poll = (origin?: string) =>
      fetch(`http://127.0.0.1:${port}/socket.io/?EIO=4&transport=polling`, {
        headers: origin ? { Origin: origin } : {},
      }).then((response) => response.status);

    it('refuses a WebSocket upgrade from a foreign origin', async () => {
      const status = await upgrade('https://evil.example');
      expect(status).not.toBe(101);
      expect(status).toBeGreaterThanOrEqual(400);
    });

    it('refuses the localhost development origin in production', async () => {
      expect(await upgrade('http://localhost:5173')).not.toBe(101);
    });

    it('accepts the configured web origin and clients without an Origin', async () => {
      expect(await upgrade(SITE)).toBe(101);
      expect(await upgrade()).toBe(101);
    });

    it('accepts an Origin naming the API host itself (React Native)', async () => {
      expect(await upgrade(`http://127.0.0.1:${port}`)).toBe(101);
    });

    it('applies the same rule to long-polling', async () => {
      expect(await poll('https://evil.example')).toBe(403);
      expect(await poll(SITE)).toBe(200);
    });
  });

  describe('CYCLE-H-H15-02 email subject', () => {
    it('folds CR, LF and Unicode line separators into one line', () => {
      expect(
        toSingleLineEmailSubject(
          '✅ "Evil\r\nBcc: victim@example.com" is now verified on ARU',
        ),
      ).toBe('✅ "Evil Bcc: victim@example.com" is now verified on ARU');
      expect(toSingleLineEmailSubject('A\u2028B\u2029C\tD')).toBe('A B C D');
    });

    it('leaves ordinary subjects, emoji and accents untouched', () => {
      const subject = "🏷️ You've been invited to join Àdìrẹ́ House on ARU";
      expect(toSingleLineEmailSubject(subject)).toBe(subject);
    });
  });

  describe('REVIEW-G-G03-02 signup brand name length', () => {
    const errorsFor = async (cls: any, brandFullName: string) => {
      const dto = plainToInstance(cls, {
        email: 'brand@example.com',
        password: 'Correct-horse-battery-9',
        type: 'BRAND',
        brandFullName,
        idToken: 'x',
      });
      const errors = await validate(dto as object);
      return errors.filter((error) => error.property === 'brandFullName');
    };

    it.each([
      ['CreateUserDto', CreateUserDto],
      ['GoogleAuthDto', GoogleAuthDto],
    ])(
      '%s refuses a name over 120 characters and keeps 120',
      async (_n, cls) => {
        expect(await errorsFor(cls, 'A'.repeat(121))).toHaveLength(1);
        expect(await errorsFor(cls, 'A'.repeat(120))).toHaveLength(0);
      },
    );
  });

  it('REVIEW-G-G02-01: BrandsService no longer writes unbound verification keys', () => {
    expect(
      (BrandsService.prototype as unknown as Record<string, unknown>)
        .submitVerification,
    ).toBeUndefined();
  });
});
