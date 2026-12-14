export type MessagingReceiptPrivacy = {
  readReceipts: boolean;
  deliveryReceipts: boolean;
};

export type OutgoingDeliveryStatus = 'SENT' | 'DELIVERED' | 'READ';

export type DeliveryReceiptState = {
  recipientId: string;
  deliveredAt: Date | null;
  readAt: Date | null;
};

const DEFAULT_PRIVACY: MessagingReceiptPrivacy = {
  readReceipts: true,
  deliveryReceipts: true,
};

export function resolveOutgoingDeliveryStatus(input: {
  actorId: string | null | undefined;
  senderUserId: string | null | undefined;
  participantIds: readonly string[];
  receipts: readonly DeliveryReceiptState[];
  privacy: ReadonlyMap<string, MessagingReceiptPrivacy>;
}): OutgoingDeliveryStatus {
  const { actorId, senderUserId, participantIds, receipts, privacy } = input;
  if (!actorId || senderUserId !== actorId) return 'SENT';

  const others = participantIds.filter((id) => id !== actorId);
  if (others.length === 0) return 'SENT';

  const actorPrivacy = privacy.get(actorId) ?? DEFAULT_PRIVACY;
  const privacyOf = (id: string) => privacy.get(id) ?? DEFAULT_PRIVACY;
  if (!actorPrivacy.deliveryReceipts) return 'SENT';
  if (!others.every((id) => privacyOf(id).deliveryReceipts)) return 'SENT';

  const relevant = receipts.filter((receipt) =>
    others.includes(receipt.recipientId),
  );
  const allDelivered = others.every((id) =>
    relevant.some(
      (receipt) => receipt.recipientId === id && receipt.deliveredAt,
    ),
  );
  if (!allDelivered) return 'SENT';

  if (!actorPrivacy.readReceipts) return 'DELIVERED';
  if (!others.every((id) => privacyOf(id).readReceipts)) return 'DELIVERED';

  const allRead = others.every((id) =>
    relevant.some((receipt) => receipt.recipientId === id && receipt.readAt),
  );
  return allRead ? 'READ' : 'DELIVERED';
}
