import { CustomOrderStatus, OrderStatus } from '@prisma/client';
import {
  isCustomOrderDispatched,
  isStandardOrderDispatched,
  maskContactRecord,
  maskEmail,
  maskPhone,
  toBrandStandardOrder,
} from './buyer-contact-mask';

const DOTS = '\u2022\u2022\u2022';
const PHONE_DOTS = '\u2022\u2022\u2022\u2022';

describe('buyer contact mask', () => {
  it('keeps the first letter and the domain of an email', () => {
    expect(maskEmail('dami.ade@gmail.com')).toBe(`d${DOTS}@gmail.com`);
    expect(maskEmail('  x@weaz.me ')).toBe(`x${DOTS}@weaz.me`);
    expect(maskEmail('no-at-sign')).toBe(DOTS);
    expect(maskEmail('@gmail.com')).toBe(DOTS);
    expect(maskEmail('')).toBeNull();
    expect(maskEmail(null)).toBeNull();
  });

  it('keeps only the last four digits of a phone number', () => {
    expect(maskPhone('+234 801 234 5678')).toBe(`${PHONE_DOTS} 5678`);
    expect(maskPhone(2348012345678)).toBe(`${PHONE_DOTS} 5678`);
    expect(maskPhone('123')).toBe(PHONE_DOTS);
    expect(maskPhone('n/a')).toBeNull();
    expect(maskPhone(undefined)).toBeNull();
  });

  it('masks every email and phone key of a record and keeps the rest', () => {
    expect(
      maskContactRecord({
        customerName: 'Dami Ade',
        email: 'dami.ade@gmail.com',
        phoneNumber: '+2348012345678',
        whatsapp: '+2348099990000',
        alternateEmail: { value: 'x@y.z' },
        street: '12 Allen Avenue',
      }),
    ).toEqual({
      customerName: 'Dami Ade',
      email: `d${DOTS}@gmail.com`,
      phoneNumber: `${PHONE_DOTS} 5678`,
      whatsapp: `${PHONE_DOTS} 0000`,
      alternateEmail: null,
      street: '12 Allen Avenue',
    });
    expect(maskContactRecord(null)).toBeNull();
  });

  it('treats a custom order as dispatched from IN_TRANSIT onwards', () => {
    expect(
      isCustomOrderDispatched({
        status: CustomOrderStatus.READY_FOR_DISPATCH,
        lane: 'ACTIVE',
      }),
    ).toBe(false);
    expect(
      isCustomOrderDispatched({ status: CustomOrderStatus.IN_TRANSIT }),
    ).toBe(true);
    expect(
      isCustomOrderDispatched({
        status: CustomOrderStatus.DISPUTED,
        lane: 'IN_DELIVERY',
      }),
    ).toBe(true);
    expect(
      isCustomOrderDispatched({
        status: CustomOrderStatus.DISPUTED,
        lane: 'ACTIVE',
      }),
    ).toBe(false);
    expect(
      isCustomOrderDispatched({
        status: CustomOrderStatus.REJECTED_BY_BRAND,
        lane: 'TERMINAL',
      }),
    ).toBe(false);
    expect(
      isCustomOrderDispatched({
        status: CustomOrderStatus.CLOSED,
        lane: 'TERMINAL',
        completedAt: new Date(),
      }),
    ).toBe(true);
  });

  it('treats a standard order as dispatched from SHIPPED onwards', () => {
    expect(isStandardOrderDispatched({ status: OrderStatus.PROCESSING })).toBe(
      false,
    );
    expect(isStandardOrderDispatched({ status: OrderStatus.CANCELLED })).toBe(
      false,
    );
    expect(isStandardOrderDispatched({ status: OrderStatus.SHIPPED })).toBe(
      true,
    );
    expect(isStandardOrderDispatched({ status: OrderStatus.RETURNED })).toBe(
      true,
    );
  });

  it('does not add contact fields a standard order does not carry', () => {
    expect(
      toBrandStandardOrder({ id: 'o1', status: OrderStatus.PENDING }),
    ).toEqual({
      id: 'o1',
      status: OrderStatus.PENDING,
      contactMasked: true,
      contactMaskedUntil: 'DISPATCH',
    });
  });
});
