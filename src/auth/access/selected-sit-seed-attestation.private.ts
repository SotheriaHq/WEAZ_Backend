import { createHash, verify, type KeyObject } from 'node:crypto';
import { isEmail } from 'class-validator';
import { seedReservationDigest, type SeedReservationIntent } from './seeded-superadmin-reservation.stage-a';

/**
 * Source-only proof contract. Never import from a live module/CLI until actual
 * protected SIT deployment/owner issuers are independently established.
 * Pure validation: no DB, network, account, credentials, mail, or flag changes.
 * A verified result is NOT consumed authority; Stage A's atomic unique nonce
 * reservation and B1 recheck must enforce replay/collision/cap at invocation.
 */
export type SelectedSeedClaim = Readonly<{
  version: 'aru-selected-sit-seed-v1';
  audience: 'aru-sit-selected-superadmin';
  repository: 'SotheriaHq/WEAZ_Backend';
  environment: 'sit';
  commit: string;
  tree: string;
  workflow: string;
  runId: string;
  runAttempt: number;
  actor: string;
  ownerApprovalId: string;
  email: string;
  cap: 1 | 2;
  issuedAt: string;
  expiresAt: string;
  nonce: string;
}>;
type TrustedContext = Readonly<{
  // Provision from independent actual protected deployment boundary, NEVER user
  // input, workflow_dispatch fields, self-minted digest or arbitrary env vars.
  commit: string; tree: string; workflow: string;
  runId: string; runAttempt: number; actor: string;
  ownerIssuer: KeyObject; deploymentIssuer: KeyObject;
  now: Date;
}>;
const hex40 = /^[0-9a-f]{40}$/;
const hex64 = /^[0-9a-f]{64}$/;
const ident = /^[A-Za-z0-9_.:/@-]{1,180}$/;
const deny = (): never => { throw new Error('Selected SIT seed proof denied'); };
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const exactIso = (s: string) => { const d = new Date(s); return Number.isFinite(d.getTime()) && d.toISOString() === s; };
const keys = ['version','audience','repository','environment','commit','tree','workflow','runId','runAttempt','actor','ownerApprovalId','email','cap','issuedAt','expiresAt','nonce'] as const;
export const selectedSeedCanonical = (claim: SelectedSeedClaim) =>
  JSON.stringify(keys.map(k => claim[k]));
const proofBytes = (role: 'owner' | 'deployment', claim: SelectedSeedClaim) =>
  Buffer.from(JSON.stringify(['aru-selected-sit-seed-attestation-v1', role, selectedSeedCanonical(claim)]));
function keyFingerprint(key: KeyObject) {
  if (key.type !== 'public' || key.asymmetricKeyType !== 'ed25519') return deny();
  return sha256(key.export({ format: 'der', type: 'spki' }));
}
function signatureValid(key: KeyObject, role: 'owner' | 'deployment', claim: SelectedSeedClaim, sig: string) {
  if (typeof sig !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(sig)) return false;
  const bytes = Buffer.from(sig, 'base64url');
  return bytes.length === 64 && bytes.toString('base64url') === sig && verify(null, proofBytes(role, claim), key, bytes);
}
export function verifySelectedSeedClaim(
  claim: SelectedSeedClaim, ownerSignature: string, deploymentSignature: string, trusted: TrustedContext,
): Readonly<{ intent: SeedReservationIntent; authority: { trustedDeploymentVerified: true; ownerAuthorizationVerified: true; ownerAuthorizedRequestDigest: string } }> {
  // Enforce exact shape and pinned context. Protect against extra/ambiguous fields.
  if (!claim || typeof claim !== 'object' || Object.keys(claim).length !== keys.length || !keys.every(k => Object.prototype.hasOwnProperty.call(claim, k)) ||
      claim.version !== 'aru-selected-sit-seed-v1' || claim.audience !== 'aru-sit-selected-superadmin' ||
      claim.repository !== 'SotheriaHq/WEAZ_Backend' || claim.environment !== 'sit' ||
      !hex40.test(claim.commit) || !hex40.test(claim.tree) || claim.commit !== trusted.commit || claim.tree !== trusted.tree ||
      typeof claim.workflow !== 'string' || !ident.test(claim.workflow) || claim.workflow !== trusted.workflow ||
      typeof claim.runId !== 'string' || !/^[1-9][0-9]{0,19}$/.test(claim.runId) || claim.runId !== trusted.runId ||
      !Number.isSafeInteger(claim.runAttempt) || claim.runAttempt !== 1 || claim.runAttempt !== trusted.runAttempt ||
      typeof claim.actor !== 'string' || !ident.test(claim.actor) || claim.actor !== trusted.actor ||
      typeof claim.ownerApprovalId !== 'string' || !ident.test(claim.ownerApprovalId) ||
      typeof claim.email !== 'string' || claim.email !== claim.email.trim().toLowerCase() || claim.email.length > 254 || !isEmail(claim.email) ||
      (claim.cap !== 1 && claim.cap !== 2) || typeof claim.nonce !== 'string' || !hex64.test(claim.nonce) ||
      typeof claim.issuedAt !== 'string' || typeof claim.expiresAt !== 'string' || !exactIso(claim.issuedAt) || !exactIso(claim.expiresAt)) return deny();
  const now = trusted.now.getTime(), start = Date.parse(claim.issuedAt), end = Date.parse(claim.expiresAt);
  if (!Number.isFinite(now) || start > now || end <= now || end <= start || end - start > 15 * 60_000) return deny();
  if (keyFingerprint(trusted.ownerIssuer) === keyFingerprint(trusted.deploymentIssuer) ||
      !signatureValid(trusted.ownerIssuer, 'owner', claim, ownerSignature) ||
      !signatureValid(trusted.deploymentIssuer, 'deployment', claim, deploymentSignature)) return deny();
  const intent: SeedReservationIntent = Object.freeze({
    email: claim.email, configuredCap: claim.cap, expiresAt: claim.expiresAt, actionExpiresAt: claim.expiresAt,
    nonceDigest: sha256(claim.nonce),
    deploymentActorDigest: sha256(JSON.stringify(['aru-sit-deployer-v1', claim.repository, claim.environment, claim.actor, claim.workflow, claim.runId, claim.runAttempt, claim.commit, claim.tree])),
    ownerAuthorityDigest: sha256(JSON.stringify(['aru-sit-owner-v1', claim.ownerApprovalId, ownerSignature])),
  });
  return Object.freeze({ intent, authority: Object.freeze({
    trustedDeploymentVerified: true as const, ownerAuthorizationVerified: true as const,
    ownerAuthorizedRequestDigest: seedReservationDigest(intent),
  }) });
}
