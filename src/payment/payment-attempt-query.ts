import { PaymentAttempt, Prisma } from '@prisma/client';

export async function lockPaymentAttempt(
  tx: Prisma.TransactionClient,
  reference: string,
): Promise<PaymentAttempt | null> {
  const rows = await tx.$queryRaw<PaymentAttempt[]>`
    SELECT * FROM "PaymentAttempt" WHERE reference = ${reference} FOR UPDATE
  `;
  return rows[0] ?? null;
}
