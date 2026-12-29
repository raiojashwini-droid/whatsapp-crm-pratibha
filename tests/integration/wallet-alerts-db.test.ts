/**
 * Payment and low-balance alerts against a real PostgreSQL, with Meta faked.
 * Skipped unless TEST_DATABASE_URL points at a migrated database on 127.0.0.1.
 */
import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('argon2', () => ({ default: {} }));

import { MetaGraphError } from '../../src/common/services/metaGraphClient';
import { parseEnv } from '../../src/config/env';
import { WhatsAppAlertService } from '../../src/modules/notifications/whatsappAlerts';
import { updateWalletAutomationDtoSchema } from '../../src/modules/wallet/wallet.dto';
import { WalletService } from '../../src/modules/wallet/wallet.service';

const url = process.env.TEST_DATABASE_URL;
if (url) {
  const host = new URL(url).hostname;
  if (host !== '127.0.0.1') {
    throw new Error(`Refusing to run: TEST_DATABASE_URL host must be 127.0.0.1, got ${host}`);
  }
  process.env.DATABASE_URL = url;
}

const base = {
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
};
const off = parseEnv(base);
const on = parseEnv({
  ...base,
  PLATFORM_WHATSAPP_PHONE_NUMBER_ID: '111',
  PLATFORM_WHATSAPP_ACCESS_TOKEN: 'fake-token',
  WHATSAPP_TEMPLATE_PAYMENT_SUCCESS: 'payment_ok',
  WHATSAPP_TEMPLATE_PAYMENT_FAILED: 'payment_failed',
});

describe.skipIf(!url)('wallet payment alerts (real PostgreSQL)', () => {
  let db: PrismaClient;

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: url as string } } });
    // Rows left by other test files would otherwise be picked up by the sender.
    await db.whatsAppAlert.deleteMany();
  });

  afterAll(async () => {
    await db?.$disconnect();
  });

  const pay = async (env: typeof on, status: 'Success' | 'Failed') => {
    const { id } = await db.customer.create({
      data: {
        workspaceCode: `al-${crypto.randomUUID()}`,
        companyName: 'Alert Co',
        contactPerson: 'A',
        email: 'a@x.test',
        phone: '+919999999999',
      },
    });
    const orderId = `order_${crypto.randomUUID()}`;
    await db.rechargeOrder.create({
      data: { customerId: id, orderReference: orderId, amount: 500, currency: 'INR', paymentMethod: 'Razorpay' },
    });
    const wallet = new WalletService(() => db, env);
    const event = {
      gatewayReference: `pay_${crypto.randomUUID()}`,
      orderId,
      amount: 500,
      currency: 'INR',
      paymentMethod: 'Razorpay',
      status,
    };
    await wallet.processWebhook(event);
    await wallet.processWebhook(event);
    return id;
  };

  it('notifies once in the app and sends the template once', async () => {
    const id = await pay(on, 'Success');
    const failedId = await pay(on, 'Failed');
    expect(await db.notification.count({ where: { customerId: id, type: 'WALLET_PAYMENT_SUCCESS' } })).toBe(1);
    expect(await db.notification.count({ where: { customerId: failedId, type: 'WALLET_PAYMENT_FAILED' } })).toBe(1);

    const meta = { sendWhatsAppMessage: vi.fn(async () => ({ externalMessageId: 'wamid.1', raw: {} })) };
    const sender = new WhatsAppAlertService(() => db, on, meta);
    await Promise.all([sender.sendPending(), sender.sendPending()]);
    expect(meta.sendWhatsAppMessage).toHaveBeenCalledTimes(2);
    expect(meta.sendWhatsAppMessage).toHaveBeenCalledWith(
      expect.objectContaining({ templateName: 'payment_ok', to: '+919999999999', phoneNumberId: '111' })
    );
    expect((await db.whatsAppAlert.findFirstOrThrow({ where: { customerId: id } })).status).toBe('Sent');
  });

  it('sends nothing when unconfigured, and does not resend after an unclear failure', async () => {
    const quiet = await pay(off, 'Success');
    expect((await db.whatsAppAlert.findFirstOrThrow({ where: { customerId: quiet } })).status).toBe('Off');

    const busy = await pay(on, 'Success');
    const meta = {
      sendWhatsAppMessage: vi
        .fn()
        .mockRejectedValueOnce(new MetaGraphError('Rate limited', 429))
        .mockRejectedValueOnce(new Error('timeout')),
    };
    const sender = new WhatsAppAlertService(() => db, on, meta);
    await sender.sendPending();
    const row = () => db.whatsAppAlert.findFirstOrThrow({ where: { customerId: busy } });
    expect((await row()).status).toBe('Pending');
    await sender.sendPending(new Date(Date.now() + 10 * 60_000));
    expect((await row()).status).toBe('Failed');
    await sender.sendPending(new Date(Date.now() + 60 * 60_000));
    expect(meta.sendWhatsAppMessage).toHaveBeenCalledTimes(2);
  });
});

describe('no auto-recharge', () => {
  it('refuses the removed settings', () => {
    for (const key of ['autoRechargeEnabled', 'autoRechargeThreshold', 'autoRechargeAmount']) {
      expect(updateWalletAutomationDtoSchema.safeParse({ [key]: 1 }).success).toBe(false);
    }
  });
});
