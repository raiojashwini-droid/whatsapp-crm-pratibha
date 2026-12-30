import crypto from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { resolveCountryCodeFromPhone } from '../../src/common/utils/phoneCountry';
import { resolveRate } from '../../src/modules/rates/rateCard';
import { SubscriptionBillingService } from '../../src/modules/subscriptions/subscriptionBilling.service';
import { messageChargeKey } from '../../src/modules/wallet/wallet.service';

describe('Platform-Fee Pricing, Country Resolution & Subscription Billing', () => {
  it('resolves E.164 phone numbers to ISO-2 country codes', () => {
    expect(resolveCountryCodeFromPhone('+919876543210')).toBe('IN');
    expect(resolveCountryCodeFromPhone('+14155552671')).toBe('US');
    expect(resolveCountryCodeFromPhone('+447700900077')).toBe('GB');
    expect(resolveCountryCodeFromPhone('+971501234567')).toBe('AE');
    expect(resolveCountryCodeFromPhone('')).toBeNull();
  });

  it('deducts ONLY platform fee (margin) when platformFeeOnly=true and excludes metaCost', async () => {
    const db = {
      customer: { findUnique: vi.fn().mockResolvedValue({ currency: 'INR' }) },
      rateCardVersion: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: 'v-in',
            currency: 'INR',
            countryCode: 'IN',
            category: 'Marketing',
            customerId: null,
            metaCost: '0.8000',
            margin: '0.2500',
            platformFeeOnly: true,
            isActive: true,
            useStandard: false,
            effectiveFrom: new Date('2026-01-01T00:00:00Z'),
            cancelledAt: null,
          },
        ]),
      },
    } as any;

    const rate = await resolveRate(db, {
      category: 'Marketing',
      customerId: 'cust-1',
      currency: 'INR',
      recipientPhone: '+919876543210',
    });

    expect(rate).not.toBeNull();
    expect(rate?.price).toBe(0.25);
    expect(rate?.metaCost).toBe(0.8);
    expect(rate?.platformFeeOnly).toBe(true);
    expect(rate?.countryCode).toBe('IN');
  });

  it('preserves legacy metaCost + margin when platformFeeOnly=false', async () => {
    const db = {
      customer: { findUnique: vi.fn().mockResolvedValue({ currency: 'INR' }) },
      rateCardVersion: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: 'v-legacy',
            currency: 'INR',
            countryCode: null,
            category: 'Utility',
            customerId: null,
            metaCost: '0.3000',
            margin: '0.2500',
            platformFeeOnly: false,
            isActive: true,
            useStandard: false,
            effectiveFrom: new Date('2025-01-01T00:00:00Z'),
            cancelledAt: null,
          },
        ]),
      },
    } as any;

    const rate = await resolveRate(db, {
      category: 'Utility',
      customerId: 'cust-1',
      currency: 'INR',
    });

    expect(rate?.price).toBe(0.55);
    expect(rate?.platformFeeOnly).toBe(false);
  });

  it('resolves customer+country override before global standard rate', async () => {
    const db = {
      customer: { findUnique: vi.fn().mockResolvedValue({ currency: 'INR' }) },
      rateCardVersion: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: 'v-cust-us',
            currency: 'INR',
            countryCode: 'US',
            category: 'Marketing',
            customerId: 'cust-1',
            metaCost: null,
            margin: '0.4000',
            platformFeeOnly: true,
            isActive: true,
            useStandard: false,
            effectiveFrom: new Date('2026-01-01T00:00:00Z'),
            cancelledAt: null,
          },
          {
            id: 'v-std-global',
            currency: 'INR',
            countryCode: null,
            category: 'Marketing',
            customerId: null,
            metaCost: null,
            margin: '1.0000',
            platformFeeOnly: true,
            isActive: true,
            useStandard: false,
            effectiveFrom: new Date('2026-01-01T00:00:00Z'),
            cancelledAt: null,
          },
        ]),
      },
    } as any;

    const usRate = await resolveRate(db, {
      category: 'Marketing',
      customerId: 'cust-1',
      currency: 'INR',
      recipientPhone: '+14155552671',
    });
    expect(usRate?.price).toBe(0.4);
    expect(usRate?.source).toBe('custom');
    expect(usRate?.countryCode).toBe('US');
  });

  it('generates attempt-scoped chargeKey for retried messages while keeping attempt 1 backward-compatible', () => {
    expect(messageChargeKey('msg-123', 1)).toBe('wa_msg_msg-123');
    expect(messageChargeKey('msg-123', 2)).toBe('wa_msg_msg-123:attempt_2');
    expect(messageChargeKey('msg-123', 3)).toBe('wa_msg_msg-123:attempt_3');
  });

  it('uses custom per-business subscription price in quote when configured', async () => {
    const prisma = {
      customer: {
        findFirst: vi.fn().mockResolvedValue({
          currency: 'INR',
          customSubscriptionPrices: { INR: 1499 },
        }),
      },
      platformSetting: {
        findUnique: vi.fn().mockResolvedValue({ value: { monthlyPrice: { INR: 1999 } } }),
      },
      coupon: { findUnique: vi.fn().mockResolvedValue(null) },
    } as any;

    const service = new SubscriptionBillingService(() => prisma);
    const quote = await service.quote('cust-1', 2);
    expect(quote.unitPrice).toBe(1499);
    expect(quote.isCustomPrice).toBe(true);
    expect(quote.netAmount).toBe(2998);
  });

  it('handles subscription webhook idempotently and ignores duplicate approval', async () => {
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      subscriptionPayment: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'pay-1',
          customerId: 'cust-1',
          status: 'Approved',
          gatewayPaymentId: 'pay_rzp_1',
          months: 1,
          netAmount: '1999.00',
          currency: 'INR',
        }),
      },
    };
    const prisma = {
      subscriptionPayment: {
        findUnique: vi.fn().mockResolvedValue({ id: 'pay-1', customerId: 'cust-1' }),
      },
      $transaction: vi.fn(async (fn: any) => fn(tx)),
    } as any;

    const service = new SubscriptionBillingService(() => prisma);
    const res = await service.processWebhook({
      orderId: 'order_1',
      gatewayReference: 'pay_rzp_1',
      status: 'Success',
      amount: 1999,
      currency: 'INR',
    });

    expect(res).toEqual({ idempotent: true, status: 'Approved', paymentId: 'pay-1' });
  });

  it('verifies Razorpay subscription signature without activating until webhook arrives', async () => {
    const secret = 'test_rzp_secret_12345';
    const orderId = 'order_sub_1';
    const paymentId = 'pay_sub_1';
    const sig = crypto.createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex');

    const prisma = {
      subscriptionPayment: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'sub-pay-1',
          customerId: 'cust-1',
          orderReference: orderId,
          status: 'Pending',
        }),
      },
    } as any;

    const service = new SubscriptionBillingService(() => prisma, {
      NODE_ENV: 'test',
      RAZORPAY_KEY_SECRET: secret,
    } as any);

    const res = await service.verifyOnlinePayment('cust-1', {
      razorpayOrderId: orderId,
      razorpayPaymentId: paymentId,
      razorpaySignature: sig,
    });

    expect(res.status).toBe('Pending');
    expect(res.activated).toBe(false);
  });
});
