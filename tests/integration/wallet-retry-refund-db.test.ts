/**
 * Wallet charge / refund / retry rules against a real PostgreSQL, with a fake Meta client.
 * Skipped unless TEST_DATABASE_URL points at a migrated database on 127.0.0.1.
 */
import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// Nothing here hashes passwords, and the native module is only loaded through an import chain.
vi.mock('argon2', () => ({ default: {} }));

vi.mock('../../src/queues',async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/queues')>()),
  enqueueMessageJob: vi.fn(async () => ({ queued: true })),
}));

import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { QuotaExceededError } from '../../src/common/errors/AppError';
import { MetaGraphError } from '../../src/common/services/metaGraphClient';
import { parseEnv } from '../../src/config/env';
import { BillingService } from '../../src/modules/billing/billing.service';
import { CampaignsService } from '../../src/modules/campaigns/campaigns.service';
import { ConversationsService } from '../../src/modules/conversations/conversations.service';
import { WalletService } from '../../src/modules/wallet/wallet.service';
import { WebhooksService } from '../../src/modules/webhooks/webhooks.service';
import { WhatsAppDispatchService } from '../../src/modules/whatsapp/whatsappDispatch.service';
import { enqueueMessageJob } from '../../src/queues';

const url = process.env.TEST_DATABASE_URL;
if (url) {
  const host = new URL(url).hostname;
  if (host !== '127.0.0.1') {
    throw new Error(`Refusing to run: TEST_DATABASE_URL host must be 127.0.0.1, got ${host}`);
  }
  process.env.DATABASE_URL = url;
}

const env = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
});

const START = 100;
const PRICE = 1;

describe.skipIf(!url)('wallet billing on retry and Meta failure (real PostgreSQL)', () => {
  let db: PrismaClient;
  const getDb = () => db;

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: url as string } } });
    for (const category of ['Service', 'Marketing', 'Utility', 'LeadFinder_Search'] as const) {
      await db.messagePricing.upsert({
        where: { category },
        update: { unitPrice: PRICE },
        create: { category, unitPrice: PRICE, description: category },
      });
    }
  });

  afterAll(async () => {
    await db?.$disconnect();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.mocked(enqueueMessageJob).mockClear();
  });

  /** A fresh workspace with its own channel, plus the services under test. */
  async function workspace(overrides: Record<string, unknown> = {}) {
    const tag = crypto.randomUUID();
    const customer = await db.customer.create({
      data: {
        workspaceCode: tag,
        companyName: 'Test Co',
        contactPerson: 'Tester',
        email: `${tag}@example.test`,
        phone: '+10000000000',
        walletBalance: START,
        ...overrides,
      },
    });
    const phoneNumberId = tag.slice(0, 32);
    await db.channelAccount.create({
      data: {
        customerId: customer.id,
        channelType: 'WhatsApp',
        status: 'connected',
        businessName: 'Test',
        phoneOrUsername: '+10000000000',
        phoneNumberId,
      },
    });

    let outcomes: Array<'ok' | 'reject' | 'retryable'> = [];
    const meta = {
      sendWhatsAppMessage: vi.fn(async () => {
        const next = outcomes.shift() ?? 'ok';
        if (next === 'reject') throw new MetaGraphError('rejected', 400, 100);
        if (next === 'retryable') throw new MetaGraphError('busy', 503);
        return { externalMessageId: `wamid.${crypto.randomUUID()}` };
      }),
    };
    const dispatch = new WhatsAppDispatchService(getDb, env, meta as never, new WalletService(getDb, env), {
      maxAttempts: 1,
      baseRetryDelayMs: 1,
    });
    const credentials = vi.spyOn(dispatch, 'resolveWorkspaceCredentials').mockResolvedValue({
      channelAccountId: crypto.randomUUID(),
      phoneNumberId,
      wabaId: null,
      accessToken: 'fake',
    });
    const conversations = new ConversationsService(getDb, env, meta as never);
    const webhooks = new WebhooksService(getDb, env, meta as never);
    const actor = {
      userId: crypto.randomUUID(),
      role: ACTIVE_ROLES.CUSTOMER_ADMIN,
      dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN,
      tenantCustomerId: customer.id,
    } as never;

    let phone = 0;
    const send = async (campaignId?: string) => {
      const result = await dispatch.sendDirectMessage({
        customerId: customer.id,
        phone: `+1555000${String(++phone).padStart(4, '0')}`,
        type: 'text',
        body: 'hi',
        ...(campaignId ? { campaignId } : {}),
      });
      // Retry of free text needs an open 24h window.
      await db.conversation.updateMany({
        where: { customerId: customer.id },
        data: { lastInboundAt: new Date() },
      });
      return result;
    };

    const status = (externalMessageId: string, value: string) =>
      webhooks.processMetaWebhook({
        object: 'whatsapp_business_account',
        entry: [
          {
            changes: [
              {
                field: 'messages',
                value: {
                  metadata: { phone_number_id: phoneNumberId },
                  statuses: [{ id: externalMessageId, status: value }],
                },
              },
            ],
          },
        ],
      });

    const balance = async () =>
      Number((await db.customer.findUniqueOrThrow({ where: { id: customer.id } })).walletBalance);
    const ledger = () =>
      db.walletTransaction.findMany({
        where: { customerId: customer.id, status: 'Success' },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
    const counts = async () => {
      const rows = await ledger();
      return {
        debits: rows.filter((r) => r.type === 'Deduction').length,
        refunds: rows.filter((r) => r.type === 'Credit').length,
      };
    };
    const message = (id: string) => db.message.findUniqueOrThrow({ where: { id } });
    const retry = (id: string) => conversations.retryMessage(id, actor);

    return {
      customer, meta, dispatch, credentials, send, status, balance, ledger, counts, message, retry, actor,
      plan: (...next: typeof outcomes) => {
        outcomes = next;
      },
    };
  }

  it('send, fail, refund, retry: charged exactly once', async () => {
    const w = await workspace();
    w.plan('reject');
    const first = await w.send();
    expect(first.ok).toBe(false);
    expect(await w.balance()).toBe(START);

    await w.retry(first.messageId);
    await w.dispatch.dispatchQueuedMessage(first.messageId);

    expect((await w.message(first.messageId)).status).toBe('sent');
    expect(await w.balance()).toBe(START - PRICE);
    expect((await w.ledger()).map((r) => r.gatewayReference)).toEqual([
      `wa_msg_${first.messageId}`,
      `wa_msg_${first.messageId}:refund`,
      `wa_msg_${first.messageId}:r1`,
    ]);
  });

  it('retry fails again: refunded, and the next charge is :r2', async () => {
    const w = await workspace();
    w.plan('reject', 'reject');
    const first = await w.send();
    await w.retry(first.messageId);
    await w.dispatch.dispatchQueuedMessage(first.messageId, { isFinalAttempt: true });

    expect(await w.balance()).toBe(START);
    expect(await w.counts()).toEqual({ debits: 2, refunds: 2 });

    await w.retry(first.messageId);
    await w.dispatch.dispatchQueuedMessage(first.messageId);
    expect(await w.balance()).toBe(START - PRICE);
    expect((await w.ledger()).at(-1)?.gatewayReference).toBe(`wa_msg_${first.messageId}:r2`);
  });

  it('BullMQ automatic retry: single debit', async () => {
    const w = await workspace();
    w.plan('reject', 'retryable');
    const first = await w.send();
    await w.retry(first.messageId);

    await expect(
      w.dispatch.dispatchQueuedMessage(first.messageId, { isFinalAttempt: false })
    ).rejects.toThrow('busy');
    await w.dispatch.dispatchQueuedMessage(first.messageId, { isFinalAttempt: false });

    expect((await w.message(first.messageId)).status).toBe('sent');
    expect(await w.counts()).toEqual({ debits: 2, refunds: 1 });
    expect(await w.balance()).toBe(START - PRICE);
  });

  it('retry with low balance: not sent and never negative, even with autoPauseOnZero off', async () => {
    const w = await workspace({ autoPauseOnZero: false });
    w.plan('reject');
    const first = await w.send();
    await db.customer.update({ where: { id: w.customer.id }, data: { walletBalance: PRICE / 2 } });

    await w.retry(first.messageId);
    await w.dispatch.dispatchQueuedMessage(first.messageId);

    expect((await w.message(first.messageId)).errorReason).toBe('Insufficient wallet balance');
    expect(w.meta.sendWhatsAppMessage).toHaveBeenCalledTimes(1);
    expect(await w.balance()).toBe(PRICE / 2);
  });

  it('two simultaneous retries: one job and one charge', async () => {
    const w = await workspace();
    w.plan('reject');
    const first = await w.send();

    const results = await Promise.allSettled([w.retry(first.messageId), w.retry(first.messageId)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(enqueueMessageJob).toHaveBeenCalledTimes(1);

    await w.dispatch.dispatchQueuedMessage(first.messageId);
    expect(await w.balance()).toBe(START - PRICE);
  });

  it('duplicate failed webhook: one refund, including when delivered in parallel', async () => {
    const w = await workspace();
    const sent = await w.send();
    const id = sent.externalMessageId as string;

    await Promise.all([w.status(id, 'failed'), w.status(id, 'failed'), w.status(id, 'failed')]);
    await w.status(id, 'failed');

    expect(await w.counts()).toEqual({ debits: 1, refunds: 1 });
    expect(await w.balance()).toBe(START);
  });

  it('refunds a campaign message and keeps the campaign on the refund row', async () => {
    const w = await workspace();
    const campaign = await db.campaign.create({
      data: { customerId: w.customer.id, name: 'c', audienceSource: 'manual' },
    });
    const sent = await w.send(campaign.id);
    const id = sent.externalMessageId as string;
    const recipient = await db.campaignRecipient.create({
      data: {
        customerId: w.customer.id,
        campaignId: campaign.id,
        name: 'r',
        phone: '+15550000001',
        status: 'Sent',
        externalMessageId: id,
      },
    });

    await w.status(id, 'failed');

    const refund = (await w.ledger()).find((r) => r.type === 'Credit');
    expect(refund?.campaignId).toBe(campaign.id);
    expect((await db.campaignRecipient.findUniqueOrThrow({ where: { id: recipient.id } })).status).toBe('Failed');
    expect(await w.balance()).toBe(START);
  });

  /** A one-recipient campaign run through the real campaign service. */
  async function campaignFor(w: Awaited<ReturnType<typeof workspace>>) {
    const phone = '+15551230000';
    await db.contact.create({
      data: { customerId: w.customer.id, name: 'r', phone, consentStatus: 'Opted_In' },
    });
    const campaigns = new CampaignsService(getDb, w.dispatch);
    const campaign = await db.campaign.create({
      data: {
        customerId: w.customer.id,
        name: 'promo',
        audienceSource: 'manual',
        status: 'Running',
        totalRecipients: 1,
      },
    });
    const recipient = await db.campaignRecipient.create({
      data: { customerId: w.customer.id, campaignId: campaign.id, name: 'r', phone },
    });
    const run = () => campaigns.processCampaignDispatch(campaign.id);
    const state = async () => ({
      recipient: await db.campaignRecipient.findUniqueOrThrow({ where: { id: recipient.id } }),
      campaign: await db.campaign.findUniqueOrThrow({ where: { id: campaign.id } }),
    });
    const retryFailed = () => campaigns.retryFailedRecipients(campaign.id, undefined, w.actor);
    const theMessage = async () => {
      const row = await db.message.findFirstOrThrow({
        where: { customerId: w.customer.id },
        orderBy: { createdAt: 'asc' },
      });
      await db.conversation.updateMany({
        where: { customerId: w.customer.id },
        data: { lastInboundAt: new Date() },
      });
      return row;
    };
    return { campaign, run, state, retryFailed, theMessage };
  }

  it('campaign message retried from the inbox: recipient and stats follow, no second send', async () => {
    const w = await workspace();
    const c = await campaignFor(w);
    w.plan('reject');
    await c.run();
    const message = await c.theMessage();
    expect((await c.state()).recipient.status).toBe('Failed');

    await w.retry(message.id);
    // While the inbox retry is in flight the campaign cannot take the recipient too.
    expect((await c.retryFailed()).retriedCount).toBe(0);
    await w.dispatch.dispatchQueuedMessage(message.id);

    const { recipient, campaign } = await c.state();
    expect(recipient.status).toBe('Sent');
    expect(recipient.externalMessageId).toBe((await w.message(message.id)).externalMessageId);
    expect(campaign.stats).toMatchObject({ sent: 1, failed: 0, pending: 0, outcome: 'Completed' });
    expect((await c.retryFailed()).retriedCount).toBe(0);
    await c.run();
    expect(w.meta.sendWhatsAppMessage).toHaveBeenCalledTimes(2); // the failed try and the retry
    expect(await w.balance()).toBe(START - PRICE);
    const charge = (await w.ledger()).at(-1);
    expect(charge).toMatchObject({ campaignId: c.campaign.id, category: 'Marketing' });

    // Later status events for the retried send reach the recipient.
    await w.status(recipient.externalMessageId as string, 'delivered');
    expect((await c.state()).recipient.status).toBe('Delivered');
  });

  it('campaign retry first: the old message can no longer be retried from the inbox', async () => {
    const w = await workspace();
    const c = await campaignFor(w);
    w.plan('reject');
    await c.run();
    const message = await c.theMessage();

    expect((await c.retryFailed()).retriedCount).toBe(1);
    await expect(w.retry(message.id)).rejects.toThrow('already been retried');
    await c.run();
    await expect(w.retry(message.id)).rejects.toThrow('already been retried');

    expect(w.meta.sendWhatsAppMessage).toHaveBeenCalledTimes(2);
    expect(await w.balance()).toBe(START - PRICE);
  });

  it('campaign message sent before the link was stored is still matched', async () => {
    const w = await workspace();
    const c = await campaignFor(w);
    w.plan('reject');
    await c.run();
    const message = await c.theMessage();
    await db.message.update({ where: { id: message.id }, data: { metadata: {} } });

    await w.retry(message.id);
    await w.dispatch.dispatchQueuedMessage(message.id);

    expect((await c.state()).recipient.status).toBe('Sent');
    expect((await c.retryFailed()).retriedCount).toBe(0);
  });

  it('inbox retry of a campaign message refused by quota leaves the recipient Failed', async () => {
    const w = await workspace();
    const c = await campaignFor(w);
    w.plan('reject');
    await c.run();
    const message = await c.theMessage();
    await db.customer.update({ where: { id: w.customer.id }, data: { monthlyQuota: 0 } });

    await expect(w.retry(message.id)).rejects.toBeInstanceOf(QuotaExceededError);

    const { recipient, campaign } = await c.state();
    expect(recipient.status).toBe('Failed');
    expect(campaign.stats).toMatchObject({ failed: 1, pending: 0 });
  });

  it.each(['delivered', 'read'])('late failed event after %s: no refund',async (reached) => {
    const w = await workspace();
    const sent = await w.send();
    const id = sent.externalMessageId as string;

    await w.status(id, reached);
    await w.status(id, 'failed');

    expect((await w.message(sent.messageId)).status).toBe(reached);
    expect(await w.counts()).toEqual({ debits: 1, refunds: 0 });
  });

  it('retry clicked between the webhook status change and its refund: charged once', async () => {
    const w = await workspace();
    const sent = await w.send();
    const id = sent.externalMessageId as string;
    const original = WalletService.prototype.refundLatestMessageCharge;
    vi.spyOn(WalletService.prototype, 'refundLatestMessageCharge').mockImplementationOnce(
      async function (this: WalletService, input) {
        await w.retry(sent.messageId);
        return original.call(this, input);
      }
    );

    await w.status(id, 'failed');
    expect(await w.counts()).toEqual({ debits: 1, refunds: 0 });
    await w.dispatch.dispatchQueuedMessage(sent.messageId);

    expect((await w.message(sent.messageId)).status).toBe('sent');
    expect(await w.balance()).toBe(START - PRICE);

    // The old event arriving again must not refund the retried send.
    await w.status(id, 'failed');
    expect((await w.message(sent.messageId)).status).toBe('sent');
    expect(await w.balance()).toBe(START - PRICE);
  });

  it('webhook and retry running together always end charged once', async () => {
    for (let round = 0; round < 10; round += 1) {
      const w = await workspace();
      const sent = await w.send();
      const id = sent.externalMessageId as string;

      const [, retried] = await Promise.allSettled([w.status(id, 'failed'), w.retry(sent.messageId)]);
      // The retry is refused if it ran before the webhook marked the message failed.
      if (retried.status === 'rejected') await w.retry(sent.messageId);
      await w.dispatch.dispatchQueuedMessage(sent.messageId);

      expect((await w.message(sent.messageId)).status).toBe('sent');
      expect(await w.balance()).toBe(START - PRICE);
    }
  });

  it.each(['opted out', 'credentials removed'])(
    'charged, then %s before the BullMQ retry: refunded',
    async (cause) => {
      const w = await workspace();
      w.plan('reject', 'retryable');
      const first = await w.send();
      await w.retry(first.messageId);
      await expect(
        w.dispatch.dispatchQueuedMessage(first.messageId, { isFinalAttempt: false })
      ).rejects.toThrow('busy');
      expect(await w.balance()).toBe(START - PRICE);

      if (cause === 'opted out') {
        await db.conversation.updateMany({ where: { customerId: w.customer.id }, data: { optedOut: true } });
      } else {
        w.credentials.mockResolvedValue(null);
      }
      await w.dispatch.dispatchQueuedMessage(first.messageId, { isFinalAttempt: false });

      expect((await w.message(first.messageId)).status).toBe('failed');
      expect(await w.balance()).toBe(START);
    }
  );

  it('no charge path can take the balance below zero with autoPauseOnZero off', async () => {
    const w = await workspace({ autoPauseOnZero: false, walletBalance: 10 });
    const wallet = new WalletService(getDb, env);
    const results = await Promise.all(
      Array.from({ length: 15 }, (_, i) =>
        wallet.deductForMessage({
          customerId: w.customer.id,
          category: i % 2 ? 'LeadFinder_Search' : 'Service',
          idempotencyKey: `test_${w.customer.id}_${i}`,
        })
      )
    );
    expect(results.filter((r) => r.ok)).toHaveLength(10);

    const noKey = await wallet.deductForMessage({ customerId: w.customer.id, category: 'LeadFinder_Search' });
    expect(noKey.ok).toBe(false);
    await expect(
      new BillingService(getDb).adjustBalance(
        { customerId: w.customer.id, type: 'Debit', amount: 1, reason: 'test' } as never,
        { userId: w.customer.id } as never
      )
    ).rejects.toThrow('Insufficient');
    expect(await w.balance()).toBe(0);
  });

  it('retry after a webhook failure reserves quota again', async () => {
    const w = await workspace();
    const sent = await w.send();
    const reservation = () =>
      db.messageQuotaReservation.findUniqueOrThrow({ where: { messageId: sent.messageId } });
    expect((await reservation()).status).toBe('Consumed');

    await w.status(sent.externalMessageId as string, 'failed');
    await w.retry(sent.messageId);

    expect((await reservation()).status).toBe('Reserved');
  });

  it('retry with a full quota: refused, stays failed, not charged', async () => {
    const w = await workspace({ monthlyQuota: 1 });
    const failed = await w.send();
    await w.status(failed.externalMessageId as string, 'failed');
    expect((await w.send()).ok).toBe(true); // uses the only slot

    const before = await w.message(failed.messageId);
    await expect(w.retry(failed.messageId)).rejects.toBeInstanceOf(QuotaExceededError);

    const after = await w.message(failed.messageId);
    expect(after).toMatchObject({
      status: 'failed',
      externalMessageId: before.externalMessageId,
      errorReason: before.errorReason,
    });
    expect(enqueueMessageJob).not.toHaveBeenCalled();
    expect(await w.balance()).toBe(START - PRICE);
  });
});
