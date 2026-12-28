/**
 * WL-3 hold / debit / release against a real PostgreSQL, with a fake Meta client. The triggers and
 * constraint from docs/WALLET_LEDGER.md are applied, so every flow runs under them.
 * Skipped unless TEST_DATABASE_URL points at a migrated database on 127.0.0.1.
 */
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Nothing here hashes passwords, and the native module is only loaded through an import chain.
vi.mock('argon2', () => ({ default: {} }));
vi.mock('../../src/queues', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/queues')>()),
  enqueueMessageJob: vi.fn(async () => ({ queued: true })),
}));

import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { MetaGraphError } from '../../src/common/services/metaGraphClient';
import { parseEnv } from '../../src/config/env';
import { AutomationsService } from '../../src/modules/automations/automations.service';
import { BillingService } from '../../src/modules/billing/billing.service';
import { ConversationsService } from '../../src/modules/conversations/conversations.service';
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

const base = {
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
};
const env = parseEnv({ ...base, WALLET_HOLDS_ENABLED: 'true' });
const offEnv = parseEnv(base);
const DAY = 86_400_000;

/** Statements of one marked SQL block in the ledger document, without BEGIN/COMMIT. */
function docSql(name: string): string[] {
  const doc = readFileSync('docs/WALLET_LEDGER.md', 'utf8').replace(/\r\n/g, '\n');
  const block = new RegExp(`<!-- sql:${name} -->\\n\`\`\`sql\\n([\\s\\S]*?)\`\`\``).exec(doc);
  if (!block?.[1]) throw new Error(`No SQL block ${name}`);
  return block[1]
    .split(/;\s*\n(?=CREATE|DROP|ALTER|INSERT|DELETE|UPDATE|SELECT|COMMIT|$)/)
    .map((s) => s.trim())
    .filter((s) => s && !/^(BEGIN|COMMIT);?$/.test(s));
}

describe.skipIf(!url)('wallet holds (real PostgreSQL, append-only)', () => {
  let db: PrismaClient;
  const getDb = () => db;
  const run = async (name: string) => {
    for (const statement of docSql(name)) await db.$executeRawUnsafe(statement);
  };

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: url as string } } });
    for (const category of ['Service', 'Marketing', 'Utility', 'LeadFinder_Search'] as const) {
      await db.messagePricing.upsert({
        where: { category },
        update: { unitPrice: 1 },
        create: { category, unitPrice: 1, description: category },
      });
    }
    await run('append-only');
  });

  afterAll(async () => {
    await run('drop-append-only');
    await db?.$disconnect();
  });

  async function workspace(balance = 100) {
    const tag = crypto.randomUUID();
    const customer = await db.customer.create({
      data: {
        workspaceCode: tag,
        companyName: 'Test Co',
        contactPerson: 'Tester',
        email: `${tag}@example.test`,
        phone: '+10000000000',
        walletBalance: balance,
      },
    });
    const id = customer.id;
    const phoneNumberId = tag.slice(0, 32);
    await db.channelAccount.create({
      data: {
        customerId: id,
        channelType: 'WhatsApp',
        status: 'connected',
        businessName: 'Test',
        phoneOrUsername: '+10000000000',
        phoneNumberId,
      },
    });

    const outcomes: Array<'ok' | 'reject' | 'retryable'> = [];
    const sent: Array<{ callbackData?: string; externalMessageId: string }> = [];
    const meta = {
      sendWhatsAppMessage: vi.fn(async (params: { callbackData?: string }) => {
        const next = outcomes.shift() ?? 'ok';
        if (next === 'reject') throw new MetaGraphError('rejected', 400, 100);
        if (next === 'retryable') throw new MetaGraphError('busy', 503);
        const externalMessageId = `wamid.${crypto.randomUUID()}`;
        sent.push({ callbackData: params.callbackData, externalMessageId });
        return { externalMessageId };
      }),
    };
    const services = (useEnv = env) => {
      const wallet = new WalletService(getDb, useEnv);
      const dispatch = new WhatsAppDispatchService(getDb, useEnv, meta as never, wallet, {
        maxAttempts: 1,
        baseRetryDelayMs: 1,
      });
      vi.spyOn(dispatch, 'resolveWorkspaceCredentials').mockResolvedValue({
        channelAccountId: crypto.randomUUID(),
        phoneNumberId,
        wabaId: null,
        accessToken: 'fake',
      });
      return { wallet, dispatch };
    };
    const { wallet, dispatch } = services();
    const webhooks = new WebhooksService(getDb, env, meta as never);
    const actor = {
      userId: crypto.randomUUID(),
      role: ACTIVE_ROLES.CUSTOMER_ADMIN,
      dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN,
      tenantCustomerId: id,
    } as never;

    let phone = 0;
    const send = async (using = dispatch) => {
      const result = await using.sendDirectMessage({
        customerId: id,
        phone: `+1555000${String(++phone).padStart(4, '0')}`,
        type: 'text',
        body: 'hi',
      });
      // Retry of free text needs an open 24h window.
      await db.conversation.updateMany({ where: { customerId: id }, data: { lastInboundAt: new Date() } });
      return result;
    };
    /** A Meta status webhook. `key` is the echoed callback data; `billable` the pricing flag. */
    const status = (
      externalMessageId: string,
      value: string,
      extra: { key?: string; billable?: boolean } = {}
    ) =>
      webhooks.processMetaWebhook({
        object: 'whatsapp_business_account',
        entry: [
          {
            changes: [
              {
                field: 'messages',
                value: {
                  metadata: { phone_number_id: phoneNumberId },
                  statuses: [
                    {
                      id: externalMessageId,
                      status: value,
                      ...(extra.key ? { biz_opaque_callback_data: extra.key } : {}),
                      ...(extra.billable === undefined ? {} : { pricing: { billable: extra.billable } }),
                    },
                  ],
                },
              },
            ],
          },
        ],
      } as never);

    const money = async () => {
      const row = await db.customer.findUniqueOrThrow({ where: { id } });
      return [Number(row.walletBalance), Number(row.reservedBalance)];
    };
    const rows = () =>
      db.walletTransaction.findMany({ where: { customerId: id }, orderBy: { createdAt: 'asc' } });
    const types = async () => (await rows()).map((r) => r.type).sort();
    const history = async () =>
      (await wallet.listTransactions(id, { page: 1, limit: 100 } as never)).items;
    const expire = (days = 31) => wallet.expireHolds(new Date(Date.now() + days * DAY));
    return { id, actor, meta, outcomes, sent, wallet, dispatch, services, send, status, money, rows, types, history, expire };
  }

  it('holds on send, debits once on delivery, and links every row to the message', async () => {
    const w = await workspace();
    const result = await w.send();
    expect(result).toMatchObject({ ok: true, walletDeducted: 0, walletHeld: 1 });
    expect(await w.money()).toEqual([100, 1]);
    expect(await w.history()).toHaveLength(0);
    expect(w.sent[0]!.callbackData).toBe(`wa_msg_${result.messageId}`);

    const wamid = result.externalMessageId!;
    await w.status(wamid, 'sent', { billable: true });
    expect(await w.money()).toEqual([100, 1]);
    await Promise.all([w.status(wamid, 'delivered'), w.status(wamid, 'read'), w.status(wamid, 'delivered')]);
    await w.status(wamid, 'failed');

    expect(await w.money()).toEqual([99, 0]);
    expect(await w.types()).toEqual(['Deduction', 'Hold']);
    expect((await w.rows()).every((r) => r.messageId === result.messageId)).toBe(true);
    expect(await w.history()).toHaveLength(1);
  });

  it('debits on read when delivered never arrives', async () => {
    const w = await workspace();
    const r = await w.send();
    await w.status(r.externalMessageId!, 'read');
    expect(await w.money()).toEqual([99, 0]);
  });

  it('releases on delivery failure, and on billable false from any status', async () => {
    const w = await workspace();
    const failed = await w.send();
    await w.status(failed.externalMessageId!, 'failed');
    await w.status(failed.externalMessageId!, 'failed');

    const free = await w.send();
    await w.status(free.externalMessageId!, 'sent', { billable: false });
    await w.status(free.externalMessageId!, 'delivered');

    expect(await w.money()).toEqual([100, 0]);
    expect(await w.types()).toEqual(['Hold', 'Hold', 'Release', 'Release']);
  });

  it('releases when Meta rejects the send', async () => {
    const w = await workspace();
    w.outcomes.push('reject');
    expect(await w.send()).toMatchObject({ ok: false });
    expect(await w.money()).toEqual([100, 0]);
    expect(await w.types()).toEqual(['Hold', 'Release']);
  });

  it('parallel sends cannot overdraw', async () => {
    const w = await workspace(5);
    const results = await Promise.all(Array.from({ length: 20 }, () => w.send()));
    expect(results.filter((r) => r.ok)).toHaveLength(5);
    expect(await w.money()).toEqual([5, 5]);

    await Promise.all(results.filter((r) => r.ok).map((r) => w.status(r.externalMessageId!, 'delivered')));
    expect(await w.money()).toEqual([0, 0]);
  });

  it('other debits and the campaign estimate respect held amounts', async () => {
    const w = await workspace(2);
    await w.send();
    await w.send();

    expect(
      await w.wallet.deductForMessage({
        customerId: w.id,
        category: 'LeadFinder_Search',
        usageReference: 'google_search:x',
      })
    ).toMatchObject({ ok: false, reason: 'INSUFFICIENT_BALANCE', availableBalance: 0 });
    await expect(
      new BillingService(getDb, env).adjustBalance(
        { customerId: w.id, type: 'Debit', amount: 1, reason: 'manual' } as never,
        { userId: crypto.randomUUID(), role: ACTIVE_ROLES.SUPER_ADMIN } as never
      )
    ).rejects.toThrow();
    expect(await w.money()).toEqual([2, 2]);
  });

  it('the queued path keeps one hold across BullMQ attempts and releases on the last failure', async () => {
    const w = await workspace();
    const first = await w.send();
    const template = await db.message.findUniqueOrThrow({ where: { id: first.messageId } });
    const queued = () =>
      db.message.create({
        data: {
          customerId: w.id,
          conversationId: template.conversationId,
          senderType: 'Agent',
          messageType: 'text',
          body: 'queued',
          status: 'queued',
        },
      });

    const ok = await queued();
    w.outcomes.push('retryable');
    await expect(w.dispatch.dispatchQueuedMessage(ok.id, { isFinalAttempt: false })).rejects.toThrow();
    await w.dispatch.dispatchQueuedMessage(ok.id, { isFinalAttempt: true });
    expect(await w.money()).toEqual([100, 2]);

    const bad = await queued();
    w.outcomes.push('retryable');
    await w.dispatch.dispatchQueuedMessage(bad.id, { isFinalAttempt: true });
    expect(await w.money()).toEqual([100, 2]);
    expect(await db.messageHold.findFirst({ where: { messageId: bad.id } })).toMatchObject({
      status: 'Released',
      releaseReason: 'send_failed',
    });
  });

  it('an inbox retry takes a new key; a late delivery of the old attempt is charged separately', async () => {
    const w = await workspace();
    const first = await w.send();
    await w.status(first.externalMessageId!, 'failed');
    await new ConversationsService(getDb, env, w.meta as never).retryMessage(first.messageId, w.actor);
    await w.dispatch.dispatchQueuedMessage(first.messageId, { isFinalAttempt: true });
    expect(w.sent[1]!.callbackData).toBe(`wa_msg_${first.messageId}:r1`);
    expect(await w.money()).toEqual([100, 1]);

    await w.status(w.sent[1]!.externalMessageId, 'delivered', { key: w.sent[1]!.callbackData });
    expect(await w.money()).toEqual([99, 0]);

    // Meta reports the first attempt delivered after all.
    await w.status(first.externalMessageId!, 'delivered', { key: w.sent[0]!.callbackData });
    await w.status(first.externalMessageId!, 'read', { key: w.sent[0]!.callbackData });
    expect(await w.money()).toEqual([98, 0]);
  });

  it('expiry releases undelivered holds and debits ones already marked delivered', async () => {
    const w = await workspace();
    const lost = await w.send();
    const seen = await w.send();
    await db.message.update({ where: { id: seen.messageId }, data: { status: 'delivered' } });

    await w.expire(29);
    expect(await w.money()).toEqual([100, 2]);
    await w.expire();
    await w.expire();
    expect(await w.money()).toEqual([99, 0]);

    // Late delivery after expiry, with enough balance.
    await w.status(lost.externalMessageId!, 'delivered');
    expect(await w.money()).toEqual([98, 0]);
  });

  it('a late delivery that the balance cannot cover is listed, not taken', async () => {
    const w = await workspace(1);
    const lost = await w.send();
    await w.expire();
    await w.send();

    await w.status(lost.externalMessageId!, 'delivered');
    await w.status(lost.externalMessageId!, 'read');

    expect(await w.money()).toEqual([1, 1]);
    const followUps = await db.paymentFollowUp.findMany({ where: { customerId: w.id } });
    expect(followUps).toHaveLength(1);
    expect(followUps[0]).toMatchObject({ reason: 'UncollectedDelivery' });
  });

  it('a message debited before holds were on is never charged twice and still refunds', async () => {
    const w = await workspace();
    const old = w.services(offEnv);
    const paid = await w.send(old.dispatch);
    expect(await w.money()).toEqual([99, 0]);

    await w.status(paid.externalMessageId!, 'delivered');
    expect(await w.money()).toEqual([99, 0]);

    const lost = await w.send(old.dispatch);
    await w.status(lost.externalMessageId!, 'failed');
    expect(await w.money()).toEqual([99, 0]);
    expect((await w.rows()).filter((r) => r.type === 'Hold')).toHaveLength(0);
  });

  it('holds taken before the flag was turned off still settle', async () => {
    const w = await workspace();
    const held = await w.send();
    await w.send(w.services(offEnv).dispatch);
    expect(await w.money()).toEqual([99, 1]);
    await w.status(held.externalMessageId!, 'delivered');
    expect(await w.money()).toEqual([98, 0]);
  });

  async function approvedTemplate(customerId: string) {
    return db.whatsAppTemplate.create({
      data: {
        customerId,
        name: `tpl_${crypto.randomUUID().slice(0, 8)}`,
        title: 'Greeting',
        language: 'en_US',
        body: 'Hi {{1}}',
        status: 'Approved',
        category: 'Utility',
      } as never,
    });
  }

  it('an upstream automation rule holds on send and debits on delivery', async () => {
    const w = await workspace();
    const template = await approvedTemplate(w.id);
    const rule = await db.automation.create({
      data: {
        customerId: w.id,
        name: 'Rule',
        type: 'follow_up',
        triggerType: 'EVENT_RELATIVE',
        status: 'Active',
        conditions: {},
        templateId: template.id,
      } as never,
    });
    await db.contact.create({
      data: { customerId: w.id, name: 'Asha', phone: '+919876500001', consentStatus: 'Opted_In' } as never,
    });
    const automations = new AutomationsService(getDb, w.dispatch, { env });

    const result = await automations.executeAutomationForRecipient({
      automationId: rule.id,
      customerId: w.id,
      recipientName: 'Asha',
      recipientPhone: '+919876500001',
    });

    expect(result).toMatchObject({ status: 'Success' });
    expect(await w.money()).toEqual([100, 1]);
    await w.status(w.sent[0]!.externalMessageId, 'delivered', { key: w.sent[0]!.callbackData });
    expect(await w.money()).toEqual([99, 0]);
  });

  it('an upstream birthday recipe holds on send and releases when delivery fails', async () => {
    const w = await workspace();
    const template = await approvedTemplate(w.id);
    await db.contact.create({
      data: {
        customerId: w.id,
        name: 'Asha',
        phone: '+919876500002',
        dateOfBirth: new Date('1990-03-10T00:00:00Z'),
        consentStatus: 'Opted_In',
      } as never,
    });
    await db.automation.create({
      data: {
        customerId: w.id,
        name: 'Birthday',
        type: 'recipe_birthday',
        triggerType: 'EVENT_RELATIVE',
        status: 'Active',
        conditions: {
          recipe: {
            kind: 'birthday',
            templateId: template.id,
            variableMappings: { '1': { source: 'name' } },
            effectiveFrom: '2027-03-09T06:00:00.000Z',
          },
        },
      } as never,
    });

    await new AutomationsService(getDb, w.dispatch, { env }).processDueScheduledJobs(
      new Date('2027-03-10T09:00:00+05:30')
    );

    expect(w.sent).toHaveLength(1);
    expect(await w.money()).toEqual([100, 1]);
    await w.status(w.sent[0]!.externalMessageId, 'failed', { key: w.sent[0]!.callbackData });
    expect(await w.money()).toEqual([100, 0]);
  });

  it('the database refuses a debit that names no message or usage record', async () => {
    const w = await workspace();
    await expect(
      w.wallet.deductForMessage({ customerId: w.id, category: 'Service' })
    ).rejects.toThrow(/debit_link/);
  });

  it('the rollback script releases every open hold and can run twice', async () => {
    const w = await workspace();
    await w.send();
    await w.send();

    const runScript = () =>
      db.$transaction(async (tx) => {
        for (const statement of docSql('release-open-holds')) await tx.$executeRawUnsafe(statement);
      });
    await runScript();
    await runScript();

    expect(await w.money()).toEqual([100, 0]);
    expect(await w.types()).toEqual(['Hold', 'Hold', 'Release', 'Release']);
    expect(await db.messageHold.count({ where: { status: 'Held' } })).toBe(0);
    await run('remove-uncollected');
    expect(await db.paymentFollowUp.count({ where: { reason: 'UncollectedDelivery' } })).toBe(0);
  });
});
