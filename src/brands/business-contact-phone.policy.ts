import { BadRequestException } from '@nestjs/common';
import { normalizePhoneToE164 } from '../common/utils/phone-number';

export type BusinessContactPhone = { businessContactPhone: string | null; businessContactPhonePublic: boolean };
const canonicalPhone = (value: unknown) => typeof value === 'string' && /^\+[1-9]\d{6,14}$/.test(value) && normalizePhoneToE164(value) === value ? value : null;
export function parseBusinessContactPhone(body: unknown): BusinessContactPhone {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BadRequestException('Invalid business phone settings');
  const value = body as Record<string, unknown>;
  if (Object.keys(value).length !== 2 || !('businessContactPhone' in value) || typeof value.businessContactPhonePublic !== 'boolean') throw new BadRequestException('Provide the number and explicit public visibility');
  if (value.businessContactPhone === null || value.businessContactPhone === '') return { businessContactPhone: null, businessContactPhonePublic: false };
  const phone = canonicalPhone(value.businessContactPhone);
  if (!phone) throw new BadRequestException('Enter a valid international business phone number');
  return { businessContactPhone: phone, businessContactPhonePublic: value.businessContactPhonePublic };
}
export function readOwnerBusinessContactPhone(record: BusinessContactPhone | null): BusinessContactPhone {
  const phone = canonicalPhone(record?.businessContactPhone);
  return { businessContactPhone: phone, businessContactPhonePublic: Boolean(phone && record?.businessContactPhonePublic === true) };
}
export function presentBusinessContactPhone(record: BusinessContactPhone | null, owner: boolean) {
  const valid = canonicalPhone(record?.businessContactPhone);
  const publicPhone = valid && record?.businessContactPhonePublic === true ? valid : null;
  return { phone: publicPhone, businessPhone: null, businessPhonePublic: owner ? Boolean(publicPhone) : null };
}
