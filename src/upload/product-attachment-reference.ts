import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

/** Direct-only staging keys may not be admitted as arbitrary URLs while pending.
 * Committed keys remain compatible with existing draft and display references.
 * The private namespace is never exposed to a caller before the attach commits.
 */
export function isProductAttachmentReference(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  let decoded = value;
  try { decoded = decodeURIComponent(value); } catch { /* invalid escape is not a known key */ }
  return decoded.includes('/product-attachment-staging/') || decoded.includes('/product-attachment-input/');
}

export async function assertCommittedProductAttachmentReferences(
  db: Pick<Prisma.TransactionClient, 'fileUpload'>,
  values: readonly unknown[],
  authorizedOwnerIds?: string | readonly string[],
): Promise<void> {
  const owners = typeof authorizedOwnerIds==='string' ? [authorizedOwnerIds] : authorizedOwnerIds ? [...new Set(authorizedOwnerIds)] : undefined;
  for (const value of values) {
    if (typeof value !== 'string') continue;
    let decoded = value;
    try { decoded = decodeURIComponent(value); } catch { /* ordinary legacy URLs unchanged */ }
    if (!decoded.includes('/product-attachment-staging/') && !decoded.includes('/product-attachment-input/')) continue;
    if (decoded.includes('/product-attachment-input/')) throw new BadRequestException('Product media is not available');
    let path = decoded;
    try { path = new URL(decoded).pathname; } catch { /* accept only the exact storage key below */ }
    const match = path.match(/(?:^|\/)(POST_IMAGE\/[0-9a-f-]+\/product-attachment-staging\/[0-9a-f-]+\/[0-9a-f-]+\.[a-z0-9]+)$/i);
    if (!match) throw new BadRequestException('Product media is not available');
    const committed = await db.fileUpload.findFirst({
      where: { s3Key: match[1], fileType: 'POST_IMAGE', productAttachmentPendingAt: null, ...(owners ? {userId: {in:owners}} : {}) },
      select: { id: true },
    });
    if (!committed) throw new BadRequestException('Product media is not available');
  }
}
