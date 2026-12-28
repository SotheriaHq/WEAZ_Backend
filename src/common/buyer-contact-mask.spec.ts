import { CustomOrderStatus, OrderStatus } from '@prisma/client';
import {
  CUSTOM_ORDER_CONTACT_NOTES,
  customOrderBuyerContactView,
  hasCustomOrderReachedReadyForDispatch,
  isCustomOrderDispatched,
  maskContactFields,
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

  describe('custom order contact view', () => {
    it('shows the phone from READY_FOR_DISPATCH and the email from dispatch', () => {
      expect(
        customOrderBuyerContactView({
          status: CustomOrderStatus.IN_PRODUCTION,
        }),
      ).toEqual({
        contactMasked: true,
        contactMaskedUntil: 'DISPATCH',
        emailMasked: true,
        phoneMasked: true,
        emailVisibleFrom: 'DISPATCH',
        phoneVisibleFrom: 'READY_FOR_DISPATCH',
        contactVisibilityNote: CUSTOM_ORDER_CONTACT_NOTES.beforeReady,
      });
      expect(
        customOrderBuyerContactView({
          status: CustomOrderStatus.READY_FOR_DISPATCH,
        }),
      ).toEqual({
        contactMasked: true,
        contactMaskedUntil: 'DISPATCH',
        emailMasked: true,
        phoneMasked: false,
        emailVisibleFrom: 'DISPATCH',
        phoneVisibleFrom: null,
        contactVisibilityNote: CUSTOM_ORDER_CONTACT_NOTES.readyNotDispatched,
      });
      expect(
        customOrderBuyerContactView({
          status: CustomOrderStatus.IN_TRANSIT,
          lane: 'IN_DELIVERY',
        }),
      ).toEqual({
        contactMasked: false,
        contactMaskedUntil: null,
        emailMasked: false,
        phoneMasked: false,
        emailVisibleFrom: null,
        phoneVisibleFrom: null,
        contactVisibilityNote: null,
      });
    });

    it('keeps both masked when a dispute, cancel or refund starts before READY_FOR_DISPATCH', () => {
      for (const status of [
        CustomOrderStatus.DISPUTED,
        CustomOrderStatus.DELIVERY_ISSUE_REPORTED,
        CustomOrderStatus.REFUND_IN_PROGRESS,
        CustomOrderStatus.CANCELLED_BY_BUYER_PRE_ACCEPTANCE,
        CustomOrderStatus.REJECTED_BY_BRAND,
        CustomOrderStatus.CLOSED,
      ]) {
        const view = customOrderBuyerContactView({
          status,
          lane: 'ACTIVE',
          currentProgressStage: 'FINAL_TOUCHES_AND_PACKAGING',
        });
        expect(view.phoneMasked).toBe(true);
        expect(view.emailMasked).toBe(true);
        expect(view.phoneVisibleFrom).toBeNull();
        expect(view.emailVisibleFrom).toBeNull();
        expect(view.contactVisibilityNote).not.toBeNull();
      }
    });

    it('keeps the phone shown when a dispute or refund starts after READY_FOR_DISPATCH', () => {
      const disputed = customOrderBuyerContactView({
        status: CustomOrderStatus.DISPUTED,
        lane: 'ACTIVE',
        currentProgressStage: 'READY_FOR_DELIVERY',
      });
      expect(disputed.phoneMasked).toBe(false);
      expect(disputed.emailMasked).toBe(true);
      expect(disputed.emailVisibleFrom).toBe('DISPATCH');

      const refundedAndClosed = customOrderBuyerContactView({
        status: CustomOrderStatus.CLOSED,
        lane: 'TERMINAL',
        currentProgressStage: 'READY_FOR_DELIVERY',
      });
      expect(refundedAndClosed.phoneMasked).toBe(false);
      expect(refundedAndClosed.emailMasked).toBe(true);
      expect(refundedAndClosed.emailVisibleFrom).toBeNull();
      expect(refundedAndClosed.contactVisibilityNote).toBe(
        CUSTOM_ORDER_CONTACT_NOTES.endedBeforeDispatch,
      );
    });

    it('counts READY_FOR_DISPATCH from the status, the stage or dispatch', () => {
      expect(
        hasCustomOrderReachedReadyForDispatch({
          status: CustomOrderStatus.IN_PRODUCTION,
          currentProgressStage: 'DESIGN_MODE',
        }),
      ).toBe(false);
      expect(
        hasCustomOrderReachedReadyForDispatch({
          status: CustomOrderStatus.READY_FOR_DISPATCH,
        }),
      ).toBe(true);
      expect(
        hasCustomOrderReachedReadyForDispatch({
          status: CustomOrderStatus.COMPLETED,
        }),
      ).toBe(true);
    });

    it('masks only the fields asked for', () => {
      const record = { email: 'dami.ade@gmail.com', phone: '+2348012345678' };
      expect(maskContactFields(record, { email: true, phone: false })).toEqual({
        email: `d${DOTS}@gmail.com`,
        phone: '+2348012345678',
      });
      expect(maskContactFields(record, { email: false, phone: false })).toBe(
        record,
      );
    });
  });
});
