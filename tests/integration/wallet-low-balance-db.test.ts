/**
 * WL-5 low-balance alerts and campaign pause against a real PostgreSQL, with a fake Meta client
 * and a fake mailer. Skipped unless TEST_DATABASE_URL points at a migrated database on 127.0.0.1.
 */
import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('argon2', () => ({ default: {} }));
vi.mock('../../src/queues', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/queues')>()),
  enqueueMessageJob: vi.fn(async () => ({ queued: true })),
  enqueueCampaignJob: vi.fn(async () => ({ queued: true })),
}));

import { ACTIVE_ROLES } from '../../src/common/constants/roles';
import { parseEnv } from '../../src/config/env';
import { BillingService } from '../../src/modules/billing/billing.service';
import { CampaignsService } from '../../src/modules/campaigns/campaigns.service';
import { WalletAlertService } from '../../src/modules/wallet/walletAlerts';
import { WalletService } from '../../src/modules/wallet/wallet.service';
import { WebhooksService } from '../../src/modules/webhooks/webhooks.service';
import { WhatsAppDispatchService } from '../../src/modules/whatsapp/whatsappDispatch.service';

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

describe.skipIf(!url)('low balance (real PostgreSQL)', () => {
  let db: PrismaClient;
  const getDb = () => db;

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: url as string } } });
    for (const category of ['Service', 'Marketing'] as const) {
      await db.messagePricing.upsert({
        where: { category },
        update: { unitPrice: 1 },
        create: { category, unitPrice: 1, description: category },
      });
    }
  });

  afterAll(async () => {
    await db?.$disconnect();
  });

  async function workspace(balance: number, threshold: number | null = null) {
    const tag = crypto.randomUUID();
    const { id } = await db.customer.create({
      data: {
        workspaceCode: tag,
        companyName: 'Test Co',
        contactPerson: 'Tester',
        email: `${tag}@example.test`,
        phone: '+10000000000',
        walletBalance: balance,
        lowBalanceThreshold: threshold,
      },
    });
    const role = await db.role.upsert({
      where: { code: 'CUSTOMER_ADMIN' },
      update: {},
      create: { code: 'CUSTOMER_ADMIN', dashboardTier: 'CUSTOMER_ADMIN', name: 'Admin' },
    });
    const adminEmail = `admin-${tag}@example.test`;
    const user = await db.user.create({
      data: { customerId: id, roleId: role.id, name: 'Admin', email: adminEmail, passwordHash: 'x' },
    });
    const actor = {
      userId: user.id,
      role: ACTIVE_ROLES.CUSTOMER_ADMIN,
      tenantCustomerId: id,
    };
    const meta = {
      sendWhatsAppMessage: vi.fn(async () => ({
        externalMessageId: `wamid.${crypto.randomUUID()}`,
      })),
    };
    const wallet = new WalletService(getDb, env);
    const dispatch = new WhatsAppDispatchService(getDb, env, meta as never, wallet, {
      maxAttempts: 1,
      baseRetryDelayMs: 1,
    });
    vi.spyOn(dispatch, 'resolveWorkspaceCredentials').mockResolvedValue({
      channelAccountId: crypto.randomUUID(),
      phoneNumberId: tag.slice(0, 32),
      wabaId: null,
      accessToken: 'fake',
    });
    const campaigns = new CampaignsService(getDb, dispatch);

    const campaign = async (
      recipients: number,
      data: { status?: 'Running' | 'Scheduled'; scheduledFor?: Date } = {}
    ) => {
      const created = await db.campaign.create({
        data: {
          customerId: id,
          name: 'Offer',
          audienceSource: 'CSV',
          totalRecipients: recipients,
          status: data.status ?? 'Running',
          scheduledFor: data.scheduledFor ?? null,
        },
      });
      for (let i = 0; i < recipients; i += 1) {
        const phone = `+9198${crypto.randomInt(10_000_000, 99_999_999)}`;
        await db.contact.create({
          data: { customerId: id, name: `R${i}`, phone, consentStatus: 'Opted_In' },
        });
        await db.campaignRecipient.create({
          data: { customerId: id, campaignId: created.id, name: `R${i}`, phone },
        });
      }
      return created.id;
    };

    const read = async (campaignId: string) => {
      const row = await db.campaign.findUniqueOrThrow({ where: { id: campaignId } });
      return { ...row, stats: (row.stats ?? {}) as Record<string, unknown> };
    };
    const statuses = async (campaignId: string) =>
      (await db.campaignRecipient.findMany({ where: { campaignId } })).map((r) => r.status).sort();
    const setThreshold = (value: number | null) =>
      wallet.updateAutomationSettings(id, { lowBalanceThreshold: value }, { userId: user.id });
    const credit = (amount: number) =>
      new BillingService(getDb).adjustBalance(
        { customerId: id, type: 'Credit', amount, note: 'top up' },
        { userId: user.id }
      );
    const setBalance = (walletBalance: number, reservedBalance = 0) =>
      db.customer.update({ where: { id }, data: { walletBalance, reservedBalance } });
    const alerts = () => db.walletAlert.findMany({ where: { customerId: id } });
    const notices = () =>
      db.notification.count({ where: { customerId: id, type: 'WALLET_LOW_BALANCE' } });

    return {
      id, actor, adminEmail, meta, wallet, dispatch, campaigns, campaign, read, statuses,
      setThreshold, credit, setBalance, alerts, notices,
    };
  }

  const fakeMailer = () => ({ send: vi.fn(async (_mail: { to: string[] }) => {}) });

  it('alerts once per drop and re-arms only when money is added or the threshold changes', async () => {
    const w = await workspace(100, 10);
    const service = new WalletAlertService(getDb, null);
    await service.raiseAlerts();
    expect(await w.notices()).toBe(0);

    // Money held for sent messages counts against the balance
    await w.setBalance(100, 95);
    await Promise.all([service.raiseAlerts(), service.raiseAlerts()]);
    expect(await w.notices()).toBe(1);
    expect((await w.alerts()).map((a) => a.emailStatus)).toEqual(['Off']);

    // A released hold neither re-arms nor repeats
    await w.setBalance(100, 0);
    await service.raiseAlerts();
    await w.setBalance(5);
    await service.raiseAlerts();
    expect(await w.notices()).toBe(1);

    // A top-up that stays below the threshold does not re-arm; one that clears it does
    await w.credit(1);
    await service.raiseAlerts();
    expect(await w.notices()).toBe(1);
    await w.credit(20);
    await w.setBalance(3);
    await service.raiseAlerts();
    expect(await w.notices()).toBe(2);

    await expect(w.setThreshold(99)).rejects.toThrow('at least');
    await w.setBalance(200);
    await w.setThreshold(100);
    await w.setBalance(1);
    await service.raiseAlerts();
    expect(await w.notices()).toBe(3);

    await w.setThreshold(null);
    await service.raiseAlerts();
    expect(await w.notices()).toBe(3);
  });

  it('emails the workspace admins once, retrying a failure', async () => {
    const w = await workspace(1, 10);
    const mailer = fakeMailer();
    mailer.send.mockRejectedValueOnce(new Error('mail server down'));
    const service = new WalletAlertService(getDb, mailer);
    const now = new Date();
    await service.raiseAlerts(now);
    await service.sendEmails(now);
    expect((await w.alerts())[0]).toMatchObject({ emailStatus: 'Pending', emailAttempts: 1 });
    const later = new Date(now.getTime() + 3 * 60_000);
    await Promise.all([service.sendEmails(later), service.sendEmails(later)]);
    await service.sendEmails(later);
    const mine = mailer.send.mock.calls.filter(([m]) => m.to.includes(w.adminEmail));
    expect(mine).toHaveLength(2); // the failure and the one that worked
    expect((await w.alerts())[0]).toMatchObject({ emailStatus: 'Sent' });
  });

  it('pauses without failing recipients, and a manual resume sends each exactly once', async () => {
    const w = await workspace(2);
    const running = await w.campaign(5);
    const scheduled = await w.campaign(2, {
      status: 'Scheduled',
      scheduledFor: new Date(Date.now() + 3_600_000),
    });
    await w.campaigns.processCampaignDispatch(running);

    expect(await w.statuses(running)).toEqual(['Pending', 'Pending', 'Pending', 'Sent', 'Sent']);
    expect(await w.read(running)).toMatchObject({
      status: 'Paused',
      stats: { pauseReason: 'INSUFFICIENT_BALANCE', pending: 3 },
    });
    expect(await w.read(scheduled)).toMatchObject({
      status: 'Paused',
      stats: { pauseReason: 'INSUFFICIENT_BALANCE', pausedFrom: 'Scheduled' },
    });
    expect(await db.message.count({ where: { customerId: w.id, status: 'failed' } })).toBe(0);
    expect(await db.walletTransaction.count({ where: { customerId: w.id, status: 'Failed' } })).toBe(0);
    await expect(w.campaigns.transition(running, 'resume', w.actor)).rejects.toMatchObject({
      code: 'INSUFFICIENT_BALANCE',
    });

    await w.credit(10);
    expect((await w.read(running)).status).toBe('Paused'); // never resumed by itself
    await w.campaigns.transition(running, 'resume', w.actor);
    await Promise.all([
      w.campaigns.processCampaignDispatch(running),
      w.campaigns.processCampaignDispatch(running),
    ]);
    expect(await w.statuses(running)).toEqual(Array(5).fill('Sent'));
    expect(w.meta.sendWhatsAppMessage).toHaveBeenCalledTimes(5);
    expect((await w.read(running)).stats.pauseReason).toBeUndefined();
  });

  it('asks for a new time when the scheduled one passed while paused', async () => {
    const w = await workspace(0);
    const id = await w.campaign(1, { status: 'Scheduled', scheduledFor: new Date(Date.now() - 1000) });
    await w.campaigns.runDueScheduledCampaigns();
    expect(await w.read(id)).toMatchObject({ status: 'Paused', stats: { pausedFrom: 'Scheduled' } });

    await w.credit(5);
    await expect(w.campaigns.transition(id, 'resume', w.actor)).rejects.toMatchObject({
      code: 'SCHEDULE_TIME_PASSED',
    });
    const at = new Date(Date.now() + 3_600_000);
    await w.campaigns.transition(id, 'resume', w.actor, { scheduledFor: at });
    expect(await w.read(id)).toMatchObject({ status: 'Scheduled', scheduledFor: at });
    expect(w.meta.sendWhatsAppMessage).not.toHaveBeenCalled();
  });

  it('keeps the pause reason when a delivery webhook rewrites the counts', async () => {
    const w = await workspace(1);
    const phoneNumberId = crypto.randomUUID().slice(0, 32);
    await db.channelAccount.create({
      data: {
        customerId: w.id,
        channelType: 'WhatsApp',
        status: 'connected',
        businessName: 'Test',
        phoneOrUsername: '+10000000000',
        phoneNumberId,
      },
    });
    const id = await w.campaign(2);
    await w.campaigns.processCampaignDispatch(id);
    const sent = await db.campaignRecipient.findFirstOrThrow({
      where: { campaignId: id, status: 'Sent' },
    });
    await new WebhooksService(getDb, env, w.meta as never).processMetaWebhook({
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: phoneNumberId },
                statuses: [{ id: sent.externalMessageId, status: 'delivered' }],
              },
            },
          ],
        },
      ],
    } as never);
    expect((await w.read(id)).stats).toMatchObject({
      delivered: 1,
      pauseReason: 'INSUFFICIENT_BALANCE',
    });
  });

  it('does not resend a message whose earlier attempt was cut off', async () => {
    const w = await workspace(10);
    const id = await w.campaign(2);
    const [sentOne, unsure] = await db.campaignRecipient.findMany({ where: { campaignId: id } });
    const account = await db.channelAccount.create({
      data: {
        customerId: w.id,
        channelType: 'WhatsApp',
        status: 'connected',
        businessName: 'Test',
        phoneOrUsername: '+10000000000',
      },
    });
    const conversation = await db.conversation.create({
      data: {
        customerId: w.id,
        channelAccountId: account.id,
        channel: 'WhatsApp',
        externalContactId: sentOne!.phone,
      },
    });
    for (const [recipient, status] of [[sentOne!, 'sent'], [unsure!, 'queued']] as const) {
      await db.message.create({
        data: {
          customerId: w.id,
          conversationId: conversation.id,
          senderType: 'Agent',
          body: 'Offer',
          status,
          externalMessageId: status === 'sent' ? `wamid.${crypto.randomUUID()}` : null,
          providerTimestamp: new Date(),
          metadata: { campaignRecipientId: recipient.id },
        },
      });
      await db.campaignRecipient.update({
        where: { id: recipient.id },
        data: { errorReason: '__CLAIMING__:1' },
      });
    }
    await w.campaigns.processCampaignDispatch(id);
    expect(w.meta.sendWhatsAppMessage).not.toHaveBeenCalled();
    expect(await w.statuses(id)).toEqual(['Failed', 'Sent']);
  });
});
