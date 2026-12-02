import { SetMetadata } from '@nestjs/common';

export const THROTTLE_BY_CLIENT_ADDRESS_KEY = 'throttleByClientAddress';

/**
 * Count a PUBLIC credential route by client network address only.
 *
 * The rate limiter normally counts a request carrying a valid access token
 * against that token's account (see `throttler-identity.ts`). On public routes
 * that check a guessable credential — sign-in, codes, resets, signup — the
 * token's owner is not the subject of the operation, and the header is chosen
 * by the caller: one address holding tokens for several self-registered
 * accounts would get a separate budget per token.
 *
 * Applied per route, not per controller: routes whose secret is a
 * high-entropy token (refresh, handoff exchange, emailed links) keep the
 * default, so signed-in users behind a shared carrier address are not pooled.
 * Ignored on non-public routes.
 */
export const ThrottleByClientAddress = () =>
  SetMetadata(THROTTLE_BY_CLIENT_ADDRESS_KEY, true);
