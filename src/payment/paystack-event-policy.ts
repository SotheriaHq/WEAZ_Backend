export type PaystackEventFamily =
  | 'CHARGE_SUCCESS'
  | 'DISPUTE'
  | 'REFUND'
  | 'TRANSFER'
  | 'IDENTITY'
  | 'UNSUPPORTED';

const DISPUTE_EVENTS = new Set([
  'charge.dispute.create',
  'charge.dispute.remind',
  'charge.dispute.resolve',
]);
const TRANSFER_EVENTS = new Set(['transfer.success', 'transfer.failed', 'transfer.reversed']);
const IDENTITY_EVENTS = new Set([
  'customeridentification.success',
  'customeridentification.failed',
]);

export function paystackEventName(event: unknown): string {
  return typeof event === 'string' ? event.trim().toLowerCase() : '';
}

export function paystackEventFamily(event: unknown): PaystackEventFamily {
  const name = paystackEventName(event);
  if (name === 'charge.success') return 'CHARGE_SUCCESS';
  if (DISPUTE_EVENTS.has(name)) return 'DISPUTE';
  if (/^refund\.[a-z_-]{1,40}$/.test(name)) return 'REFUND';
  if (TRANSFER_EVENTS.has(name)) return 'TRANSFER';
  if (IDENTITY_EVENTS.has(name)) return 'IDENTITY';
  return 'UNSUPPORTED';
}

const RECEIPT_DATA_FIELDS = [
  'id',
  'domain',
  'status',
  'reference',
  'amount',
  'currency',
  'channel',
  'paid_at',
  'created_at',
  'updated_at',
  'resolution',
  'refund_amount',
  'due_at',
  'resolved_at',
  'category',
  'transaction_id',
] as const;

const RECEIPT_TRANSACTION_FIELDS = ['id', 'reference', 'amount', 'currency', 'domain', 'status'] as const;

function scalar(value: unknown): string | number | boolean | null {
  if (typeof value === 'string') return value.slice(0, 200);
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'boolean') return value;
  return null;
}

function pick(source: unknown, fields: readonly string[]): Record<string, string | number | boolean> {
  const result: Record<string, string | number | boolean> = {};
  if (!source || typeof source !== 'object' || Array.isArray(source)) return result;
  for (const field of fields) {
    const value = scalar((source as Record<string, unknown>)[field]);
    if (value !== null) result[field] = value;
  }
  return result;
}

export function minimalPaystackReceipt(payload: Record<string, unknown>): Record<string, unknown> {
  const data =
    payload?.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
      ? (payload.data as Record<string, unknown>)
      : {};
  const minimal: Record<string, unknown> = { ...pick(data, RECEIPT_DATA_FIELDS) };
  for (const name of ['requested_amount','fees'] as const) {
    const raw = data[name];
    const amount = typeof raw === 'number' || (typeof raw === 'string' && /^\d+$/.test(raw)) ? Number(raw) : Number.NaN;
    if (Number.isSafeInteger(amount) && (name === 'fees' ? amount >= 0 : amount > 0)) minimal[name] = amount;
  }
  const transaction = pick(data.transaction, RECEIPT_TRANSACTION_FIELDS);
  if (Object.keys(transaction).length > 0) minimal.transaction = transaction;
  const event = scalar(payload?.event);
  return { receiptVersion: 2, event: typeof event === 'string' ? event : null, data: minimal };
}
