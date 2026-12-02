import { PaymentMethod } from '@prisma/client';

// Only scalar fields from the supported payment contracts belong in a snapshot.
function fields(input: Record<string, unknown>, keys: string[]) {
  const result: Record<string, unknown> = {};
  for (const key of keys) {
    const value = input[key];
    if (
      value === null ||
      typeof value === 'string' ||
      typeof value === 'boolean' ||
      typeof value === 'number'
    ) {
      result[key] = value;
    }
  }
  return result;
}

export function paymentRequestSnapshot(
  method: PaymentMethod,
  input: Record<string, unknown>,
) {
  const result = fields(input, [
    'method',
    'channel',
    'email',
    'phone',
    'consentAccepted',
    'billingSameAsShipping',
    'mockScenario',
  ]);
  const nested = (key: string, keys: string[]) => {
    const value = input[key];
    if (value === null) result[key] = null;
    else if (typeof value === 'object' && !Array.isArray(value))
      result[key] = fields(value as Record<string, unknown>, keys);
  };
  nested('billingAddress', [
    'firstName',
    'lastName',
    'street',
    'apartment',
    'city',
    'state',
    'postalCode',
    'country',
    'phone',
  ]);
  if (Array.isArray(input.legalAcceptances)) {
    result.legalAcceptances = input.legalAcceptances
      .filter(
        (entry) => entry && typeof entry === 'object' && !Array.isArray(entry),
      )
      .map((entry) => fields(entry, ['documentKey', 'version']));
  }
  if (method === PaymentMethod.PAYSTACK) {
    Object.assign(
      result,
      fields(input, ['useSavedCard', 'savedCardId', 'saveNewCard']),
    );
    nested('savedCardDisplay', [
      'id',
      'brand',
      'bank',
      'last4',
      'expMonth',
      'expYear',
      'reusable',
      'lastUsedAt',
    ]);
  } else if (method === PaymentMethod.FLUTTERWAVE) {
    nested('bankAccount', [
      'bankCode',
      'bankName',
      'accountNumber',
      'accountName',
    ]);
    nested('ussd', ['bankCode', 'bankName']);
    nested('mobileMoney', ['countryCode', 'networkId', 'networkName', 'phone']);
  } else if (method === PaymentMethod.BANK_TRANSFER) {
    Object.assign(
      result,
      fields(input, [
        'senderName',
        'senderPhone',
        'senderBankName',
        'transferPurpose',
      ]),
    );
  }
  return result;
}
