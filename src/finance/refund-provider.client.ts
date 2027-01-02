import { originatingPaystackSecret, requirePaystackExecution, sandboxActorAllowed } from '../common/utils/paystack-secret';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { presentPaymentBreakdown } from '../payment/payment-breakdown';
import { checkedAdmissionGross, markExactAdmissionSubmitted, markExactAdmissionVerified, type ExactTestFeeRefundAdmission } from './sit-test-fee-refund-permit';
import { checkedStandardAdmissionGross, isStandardTestRefundAdmission, markStandardAdmissionVerified, markStandardAdmissionSubmitted, type StandardTestRefundAdmission } from './standard-test-refund-admission';
type ScopedRefundAdmission = ExactTestFeeRefundAdmission | StandardTestRefundAdmission;

export type RefundGateway = 'PAYSTACK' | 'FLUTTERWAVE';
type JsonObject = Record<string, unknown>;

export const REFUND_PROVIDER_BASE_URLS = 'REFUND_PROVIDER_BASE_URLS';
const DEFAULT_BASE_URLS: Record<RefundGateway, string> = {
  PAYSTACK: 'https://api.paystack.co',
  FLUTTERWAVE: 'https://api.flutterwave.com',
};
const TIMEOUT_MS = 15000;

const object = (value: unknown): JsonObject =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonObject)
    : {};
const text = (value: unknown) =>
  typeof value === 'string' || typeof value === 'number' ? String(value) : '';

/** A silent or partial provider refund list must never admit a new POST. */
export function exactTestRefundHistoryEmpty(payload:Record<string,unknown>):boolean {
  const meta=object(payload.meta);
  return payload.status===true && Array.isArray(payload.data) && payload.data.length===0 &&
    meta.page===1 && (meta.pageCount===0||meta.pageCount===1) &&
    meta.total===0 && meta.skipped===0 &&
    (meta.failedRefundCount===undefined||meta.failedRefundCount===0);
}
export class RefundProviderError extends Error {
  constructor(
    readonly code: string,
    readonly definitelyNotSubmitted: boolean,
  ) {
    super(code);
  }
}

export type RefundCapture = {
  reference: string;
  provider: string;
  providerMode: string;
  paystackMerchantId?: string | null;
  paystackEnvironment?: string | null;
  providerTransactionId: string | null;
  amount: Prisma.Decimal;
  currency: string;
  settlementAmount: Prisma.Decimal | null;
  settlementCurrency: string | null;
  status?: string;
  requestSnapshot?: Prisma.JsonValue;
  responseSnapshot?: Prisma.JsonValue;
  refundByTransactionId?: boolean;
  sandboxSubjectId?: string | null;
};

export type RefundTarget = { amount: Prisma.Decimal; currency: string };

export type ProviderRefundState =
  | 'PENDING'
  | 'PROCESSED'
  | 'FAILED'
  | 'NEEDS_ATTENTION';

export type ProviderRefund = {
  id: string;
  state: ProviderRefundState;
  rawStatus: string;
  amount: Prisma.Decimal;
  currency: string;
  transactionReference: string;
  transactionId: string;
  note: string;
};

const FLUTTERWAVE_SETTLED = [
  'completed-bank-transfer',
  'completed-momo',
  'completed-mpgs',
  'completed-offline',
  'completed-preauth',
];

@Injectable()
export class RefundProviderClient {
  private readonly baseUrls: Record<RefundGateway, string>;

  constructor(
    @Optional()
    @Inject(REFUND_PROVIDER_BASE_URLS)
    baseUrls?: Partial<Record<RefundGateway, string>>,
  ) {
    this.baseUrls = { ...DEFAULT_BASE_URLS, ...(baseUrls ?? {}) };
  }

  gateway(provider: string): RefundGateway {
    const value = String(provider || '').toUpperCase();
    if (value !== 'PAYSTACK' && value !== 'FLUTTERWAVE')
      throw new RefundProviderError('REFUND_UNSUPPORTED_PROVIDER', true);
    return value;
  }

  secret(gateway: RefundGateway, mode: string, capture?: RefundCapture): string {
    const normalized = String(mode || '').toLowerCase();
    if (normalized !== 'live' && normalized !== 'test')
      throw new RefundProviderError('REFUND_UNKNOWN_PROVIDER_MODE', true);
    if (gateway === 'PAYSTACK') {
      try {
        return originatingPaystackSecret(capture?.paystackMerchantId, capture?.paystackEnvironment);
      } catch {
        throw new RefundProviderError('REFUND_PROVIDER_ORIGIN_UNAVAILABLE', true);
      }
    }
    const secret = process.env.FLUTTERWAVE_SECRET_KEY;
    if (!secret)
      throw new RefundProviderError(
        'REFUND_PROVIDER_CREDENTIALS_UNAVAILABLE',
        true,
      );
    const isTestKey = secret.includes('_TEST');
    if (normalized === 'test' && !isTestKey)
      throw new RefundProviderError(
        'REFUND_PROVIDER_MODE_CREDENTIAL_MISMATCH',
        true,
      );
    if (normalized === 'live' && isTestKey)
      throw new RefundProviderError(
        'REFUND_PROVIDER_MODE_CREDENTIAL_MISMATCH',
        true,
      );
    return secret;
  }

  chargedAmount(capture: RefundCapture, admission?:ScopedRefundAdmission): RefundTarget {
    if(admission) {
      try {const gross=isStandardTestRefundAdmission(admission)?checkedStandardAdmissionGross(capture,admission):checkedAdmissionGross(capture,admission);return {currency:'NGN',amount:new Prisma.Decimal(gross.toString()).div(100)};}
      catch {throw new RefundProviderError('SIT_EXACT_TEST_REFUND_PERMIT_INVALID',true);}
    }
    const amount = new Prisma.Decimal(capture.amount);
    const allowedTestReferences = (process.env.PAYSTACK_FEE_REFUND_TEST_REFERENCES ?? '')
      .split(',').map(reference => reference.trim()).filter(Boolean);
    const breakdown = capture.providerMode === 'test' && capture.paystackEnvironment === 'test' &&
      allowedTestReferences.includes(capture.reference) ? presentPaymentBreakdown(capture) : undefined;
    const provenGross = breakdown?.evidence === 'VERIFIED' &&
      breakdown.processingFeeMinor !== null && breakdown.processingFeeMinor > 0 &&
      breakdown.totalDebitedMinor !== null
      ? new Prisma.Decimal(breakdown.totalDebitedMinor).div(100)
      : amount;
    return { currency: capture.currency.toUpperCase(), amount: provenGross };
  }

  async verifyCapture(capture: RefundCapture, admission?:ScopedRefundAdmission): Promise<void> {
    if(admission && capture.refundByTransactionId)throw new RefundProviderError('SIT_EXACT_TEST_REFUND_PERMIT_INVALID',true);
    if(admission)this.chargedAmount(capture,admission);
    if (capture.refundByTransactionId)
      return this.verifyTransactionById(capture);
    const gateway = this.gateway(capture.provider);
    const secret = this.secret(gateway, capture.providerMode, capture);
    const url =
      gateway === 'PAYSTACK'
        ? `${this.baseUrls.PAYSTACK}/transaction/verify/${encodeURIComponent(capture.reference)}`
        : `${this.baseUrls.FLUTTERWAVE}/v3/transactions/${encodeURIComponent(this.flutterwaveTransaction(capture))}/verify`;
    const { ok, payload } = await this.request(url, secret).catch(() => {
      throw new RefundProviderError(
        'REFUND_CAPTURE_VERIFICATION_UNAVAILABLE',
        true,
      );
    });
    if (!ok)
      throw new RefundProviderError(
        'REFUND_CAPTURE_VERIFICATION_UNAVAILABLE',
        true,
      );
    const data = object(payload.data);
    const charged = this.chargedAmount(capture,admission);
    const amount = this.money(data.amount, gateway === 'PAYSTACK');
    if (
      (payload.status !== true && payload.status !== 'success') ||
      !['success', 'successful'].includes(text(data.status).toLowerCase()) ||
      text(data.reference ?? data.tx_ref) !== capture.reference ||
      (capture.providerTransactionId &&
        text(data.id) !== capture.providerTransactionId) ||
      text(data.currency).toUpperCase() !== charged.currency ||
      !amount ||
      !amount.equals(charged.amount)
    )
      throw new RefundProviderError(
        'REFUND_ORIGINAL_CAPTURE_VERIFICATION_MISMATCH',
        true,
      );
    if(admission) {
      // Exact transaction, all historical refunds, not merely ARU's note.
      // Any nonempty/uncertain result is fail-closed before submission.
      const query=new URLSearchParams({transaction:isStandardTestRefundAdmission(admission)?admission.scope.transactionId:admission.transactionId,perPage:'100',page:'1'});
      const history=await this.request(`${this.baseUrls.PAYSTACK}/refund?${query}`,secret).catch(()=>null);
      if(!history?.ok||!exactTestRefundHistoryEmpty(history.payload))
        throw new RefundProviderError('SIT_EXACT_TEST_REFUND_PROVIDER_HISTORY_UNCERTAIN',true);
      try {if(isStandardTestRefundAdmission(admission))markStandardAdmissionVerified(capture,admission);else markExactAdmissionVerified(capture,admission);}catch{throw new RefundProviderError('SIT_EXACT_TEST_REFUND_PERMIT_INVALID',true);}
    }
  }

  async verifyTransactionById(capture: RefundCapture): Promise<void> {
    const gateway = this.gateway(capture.provider);
    if (gateway !== 'PAYSTACK')
      throw new RefundProviderError('REFUND_UNSUPPORTED_PROVIDER', true);
    const transactionId = this.paystackTransactionId(capture);
    const secret = this.secret(gateway, capture.providerMode, capture);
    const { ok, payload } = await this.request(
      `${this.baseUrls.PAYSTACK}/transaction/${encodeURIComponent(transactionId)}`,
      secret,
    ).catch(() => {
      throw new RefundProviderError(
        'REFUND_CAPTURE_VERIFICATION_UNAVAILABLE',
        true,
      );
    });
    if (!ok)
      throw new RefundProviderError(
        'REFUND_CAPTURE_VERIFICATION_UNAVAILABLE',
        true,
      );
    const data = object(payload.data);
    const charged = this.chargedAmount(capture);
    const amount = this.money(data.amount, true);
    if (
      payload.status !== true ||
      text(data.status).toLowerCase() !== 'success' ||
      text(data.id) !== transactionId ||
      text(data.reference) !== capture.reference ||
      text(data.currency).toUpperCase() !== charged.currency ||
      !amount ||
      !amount.equals(charged.amount)
    )
      throw new RefundProviderError(
        'REFUND_ORIGINAL_CAPTURE_VERIFICATION_MISMATCH',
        true,
      );
  }

  async submit(
    capture: RefundCapture,
    target: RefundTarget,
    note: string,
    admission?:ScopedRefundAdmission,
  ): Promise<ProviderRefund> {
    if(admission) {
      this.chargedAmount(capture,admission);
      if(isStandardTestRefundAdmission(admission)) {
        try {markStandardAdmissionSubmitted(capture,target,admission);}catch{throw new RefundProviderError('SIT_EXACT_TEST_REFUND_PERMIT_INVALID',true);}
      } else {
        if(capture.refundByTransactionId||capture.sandboxSubjectId!==admission.buyerId || target.currency!=='NGN' ||
           !target.amount.equals(new Prisma.Decimal(admission.netMinor.toString()).div(100)))
          throw new RefundProviderError('SIT_EXACT_TEST_REFUND_PERMIT_TARGET_MISMATCH',true);
        try {markExactAdmissionSubmitted(capture,admission);}catch{throw new RefundProviderError('SIT_EXACT_TEST_REFUND_PERMIT_INVALID',true);}
      }
    }
    const gateway = this.gateway(capture.provider);
    const secret = this.secret(gateway, capture.providerMode, capture);
    const url =
      gateway === 'PAYSTACK'
        ? `${this.baseUrls.PAYSTACK}/refund`
        : `${this.baseUrls.FLUTTERWAVE}/v3/transactions/${encodeURIComponent(this.flutterwaveTransaction(capture))}/refund`;
    if (gateway === 'PAYSTACK') {
      try {
        // Only an opaque, checked, one-use standard TEST admission can use this exact
        // scoped execution path while the ordinary global refund switch stays false.
        if(!isStandardTestRefundAdmission(admission))requirePaystackExecution('REFUND');
      }
      catch { throw new RefundProviderError('REFUND_EXECUTION_SUSPENDED', true); }
      if (!sandboxActorAllowed(capture.sandboxSubjectId))
        throw new RefundProviderError('REFUND_EXECUTION_SUSPENDED', true);
    }
    const body =
      gateway === 'PAYSTACK'
        ? {
            transaction: capture.refundByTransactionId
              ? this.paystackTransactionId(capture)
              : capture.reference,
            amount: target.amount.times(100).toNumber(),
            currency: target.currency,
            merchant_note: note,
          }
        : { amount: target.amount.toNumber(), comments: note };
    let response: { ok: boolean; status: number; payload: JsonObject };
    try {
      response = await this.request(url, secret, body);
    } catch {
      throw new RefundProviderError('REFUND_GATEWAY_OUTCOME_UNKNOWN', false);
    }
    if (!response.ok)
      throw new RefundProviderError(
        `REFUND_GATEWAY_HTTP_${response.status}`,
        [400, 401, 403, 404, 422].includes(response.status),
      );
    if (
      response.payload.status !== true &&
      response.payload.status !== 'success'
    )
      throw new RefundProviderError('REFUND_GATEWAY_RESPONSE_UNCERTAIN', false);
    const refund = await this.normalize(
      gateway,
      capture,
      object(response.payload.data),
    );
    if (!refund.id)
      throw new RefundProviderError('REFUND_GATEWAY_RESPONSE_MISMATCH', false);
    return refund;
  }

  async fetch(
    capture: RefundCapture,
    providerRefundId: string,
  ): Promise<ProviderRefund> {
    const gateway = this.gateway(capture.provider);
    const secret = this.secret(gateway, capture.providerMode, capture);
    const url =
      gateway === 'PAYSTACK'
        ? `${this.baseUrls.PAYSTACK}/refund/${encodeURIComponent(providerRefundId)}`
        : `${this.baseUrls.FLUTTERWAVE}/v3/refunds/${encodeURIComponent(providerRefundId)}`;
    const { ok, payload } = await this.request(url, secret);
    if (!ok || (payload.status !== true && payload.status !== 'success'))
      throw new RefundProviderError('REFUND_STATUS_LOOKUP_UNAVAILABLE', false);
    const data = object(payload.data);
    if (text(data.id) !== providerRefundId)
      throw new RefundProviderError('REFUND_STATUS_IDENTITY_MISMATCH', false);
    return this.normalize(gateway, capture, data);
  }

  async findByNote(
    capture: RefundCapture,
    marker: string | readonly string[],
    since?: Date,
  ): Promise<ProviderRefund[] | null> {
    const markers = new Set(typeof marker === 'string' ? [marker] : marker);
    const gateway = this.gateway(capture.provider);
    if (gateway !== 'PAYSTACK') return null;
    const transaction = capture.providerTransactionId;
    if (!transaction || !/^\d+$/.test(transaction)) return null;
    const secret = this.secret(gateway, capture.providerMode, capture);
    const matches: ProviderRefund[] = [];
    const ids = new Set<string>();
    for (let page = 1; page <= 10; page++) {
      const query = new URLSearchParams({
        transaction,
        perPage: '100',
        page: String(page),
        ...(since
          ? { from: new Date(since.getTime() - 10 * 60 * 1000).toISOString() }
          : {}),
      });
      const { ok, payload } = await this.request(
        `${this.baseUrls.PAYSTACK}/refund?${query}`,
        secret,
      );
      if (
        !ok ||
        payload.status !== true ||
        !Array.isArray(payload.data) ||
        payload.data.length > 100
      )
        return null;
      for (const item of payload.data) {
        const refund = await this.normalize(gateway, capture, object(item));
        if (!markers.has(refund.note.trim())) continue;
        if (!refund.id || ids.has(refund.id)) return null;
        ids.add(refund.id);
        matches.push(refund);
      }
      const meta = object(payload.meta);
      if (meta.page != null && Number(meta.page) !== page) return null;
      if (meta.pageCount != null) {
        const pageCount = Number(meta.pageCount);
        if (
          !Number.isSafeInteger(pageCount) ||
          pageCount < 0 ||
          pageCount > 10 ||
          (pageCount < page && payload.data.length !== 0)
        )
          return null;
        if (page >= pageCount) return matches;
      } else if (payload.data.length < 100) return matches;
    }
    return null;
  }

  matches(
    capture: RefundCapture,
    target: RefundTarget,
    refund: ProviderRefund,
  ): boolean {
    if (capture.refundByTransactionId) {
      return (
        Boolean(capture.providerTransactionId) &&
        refund.transactionId === capture.providerTransactionId &&
        (!refund.transactionReference ||
          refund.transactionReference === capture.reference) &&
        refund.currency === target.currency &&
        refund.amount.equals(target.amount)
      );
    }
    const sameTransaction =
      (!refund.transactionReference ||
        refund.transactionReference === capture.reference) &&
      (!refund.transactionId ||
        !capture.providerTransactionId ||
        refund.transactionId === capture.providerTransactionId) &&
      Boolean(
        refund.transactionReference === capture.reference ||
          (capture.providerTransactionId &&
            refund.transactionId === capture.providerTransactionId),
      );
    return (
      sameTransaction &&
      refund.currency === target.currency &&
      refund.amount.equals(target.amount)
    );
  }

  webhookIdentity(gateway: RefundGateway, payload: unknown) {
    const envelope = object(payload);
    const event = text(envelope.event ?? envelope['event.type']).toLowerCase();
    const raw =
      gateway === 'FLUTTERWAVE' &&
      envelope.TransactionId != null &&
      envelope.AmountRefunded != null;
    if (!event.includes('refund') && !raw) return null;
    const data = raw ? envelope : object(envelope.data);
    return {
      providerRefundId: text(data.id ?? data.refund_id) || null,
      transactionReference:
        text(data.transaction_reference ?? data.tx_ref) || null,
      transactionId:
        text(data.tx_id ?? data.TransactionId ?? data.transaction_id) || null,
    };
  }

  private async normalize(
    gateway: RefundGateway,
    capture: RefundCapture,
    data: JsonObject,
  ): Promise<ProviderRefund> {
    let meta = object(data.meta);
    if (typeof data.meta === 'string') {
      try {
        meta = object(JSON.parse(data.meta));
      } catch {
        meta = {};
      }
    }
    const transaction = object(data.transaction);
    const rawStatus = text(data.status).toLowerCase().replace(/_/g, '-');
    const amount =
      this.money(
        gateway === 'FLUTTERWAVE'
          ? (data.amount_refunded ?? data.AmountRefunded ?? data.amount)
          : data.amount,
        gateway === 'PAYSTACK',
      ) ?? new Prisma.Decimal(-1);
    let currency = text(data.currency).toUpperCase();
    let transactionReference = text(
      data.transaction_reference ?? data.tx_ref ?? transaction.reference,
    );
    const transactionId = text(
      data.transaction_id ??
        data.tx_id ??
        data.TransactionId ??
        transaction.id ??
        (typeof data.transaction !== 'object' ? data.transaction : ''),
    );
    if (gateway === 'FLUTTERWAVE' && !currency) {
      if (!transactionId || transactionId !== capture.providerTransactionId)
        throw new RefundProviderError(
          'REFUND_PROVIDER_TRANSACTION_MISMATCH',
          false,
        );
      const secret = this.secret(gateway, capture.providerMode, capture);
      const { ok, payload } = await this.request(
        `${this.baseUrls.FLUTTERWAVE}/v3/transactions/${encodeURIComponent(transactionId)}/verify`,
        secret,
      );
      const verified = object(payload.data);
      if (
        !ok ||
        payload.status !== 'success' ||
        text(verified.id) !== transactionId
      )
        throw new RefundProviderError(
          'REFUND_TRANSACTION_VERIFICATION_UNAVAILABLE',
          false,
        );
      currency = text(verified.currency).toUpperCase();
      transactionReference = text(verified.tx_ref);
    }
    let state: ProviderRefundState = 'PENDING';
    if (
      gateway === 'FLUTTERWAVE' &&
      text(meta.disburse_status).toLowerCase() === 'failed'
    )
      state = 'FAILED';
    else if (
      (gateway === 'PAYSTACK' && rawStatus === 'processed') ||
      (gateway === 'FLUTTERWAVE' && FLUTTERWAVE_SETTLED.includes(rawStatus))
    )
      state = 'PROCESSED';
    else if (rawStatus === 'failed' || rawStatus === 'cancelled')
      state = 'FAILED';
    else if (rawStatus === 'needs-attention') state = 'NEEDS_ATTENTION';
    return {
      id: text(data.id),
      state,
      rawStatus,
      amount,
      currency,
      transactionReference,
      transactionId,
      note: text(data.merchant_note ?? data.comments ?? data.comment),
    };
  }

  private paystackTransactionId(capture: RefundCapture): string {
    const id = capture.providerTransactionId;
    if (!id || !/^\d+$/.test(id))
      throw new RefundProviderError(
        'REFUND_PROVIDER_TRANSACTION_ID_MISSING',
        true,
      );
    return id;
  }

  private flutterwaveTransaction(capture: RefundCapture): string {
    const id = capture.providerTransactionId;
    if (!id || !/^\d+$/.test(id))
      throw new RefundProviderError(
        'REFUND_PROVIDER_TRANSACTION_ID_MISSING',
        true,
      );
    return id;
  }

  private money(value: unknown, minorUnits: boolean): Prisma.Decimal | null {
    try {
      const amount = new Prisma.Decimal(String(value ?? 'NaN'));
      if (!amount.isFinite() || amount.isNegative()) return null;
      return minorUnits ? amount.dividedBy(100) : amount;
    } catch {
      return null;
    }
  }

  private async request(url: string, secret: string, body?: unknown) {
    const response = await fetch(url, {
      redirect: 'error',
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: `Bearer ${secret}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    let payload: JsonObject = {};
    try {
      payload = object(await response.json());
    } catch {
      payload = {};
    }
    return { ok: response.ok, status: response.status, payload };
  }
}
