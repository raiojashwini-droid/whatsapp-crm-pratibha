import { NOT_QUEUED_REASON, SENDING_MARKER } from '../../common/constants/outbound';
import { enqueueMessageJob } from '../../queues';
import type { PrismaClient } from '@prisma/client';
import {
  TelegramBotClient,
  TelegramBotError,
  type TelegramInlineKeyboard,
} from '../../common/services/telegramBotClient';
import { decryptSecret } from '../../common/utils/crypto';
import { sanitizeProviderErrorReason } from '../../common/utils/errorSanitizer';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { createLogger } from '../../config/logger';
import { getRedisClient } from '../../config/redis';
import { realtimeEmitter } from '../../realtime/socket';

export interface TelegramRateLimitRedis {
  status?: string;
  connect?: () => Promise<unknown>;
  incr: (key: string) => Promise<number>;
  pexpire: (key: string, ms: number) => Promise<number>;
  pttl: (key: string) => Promise<number>;
  set: (
    key: string,
    value: string,
    pxFlag: 'PX',
    ms: number,
    nxFlag?: 'NX'
  ) => Promise<'OK' | null | unknown>;
}

export class TelegramRateLimiterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TelegramRateLimiterError';
  }
}

/** The per-group window is exhausted (distinct from a Redis/infrastructure failure). */
export class TelegramGroupRateLimitError extends TelegramRateLimiterError {
  constructor(message: string) {
    super(message);
    this.name = 'TelegramGroupRateLimitError';
  }
}

export interface TelegramDispatchOptions {
  claimLeaseMs?: number;
  maxAttempts?: number;
  baseRetryDelayMs?: number;
  globalRatePerSec?: number;
  perChatIntervalMs?: number;
  perGroupRatePerMin?: number;
  perGroupWindowMs?: number;
  perGroupMaxWaitMs?: number;
  redisClient?: TelegramRateLimitRedis | null;
  /** Puts an inbox or AI message back on the queue to be tried after a wait. */
  requeue?: typeof enqueueMessageJob;
}

function normalizeTelegramChatId(raw: string): string {
  return raw.replace(/^tg:/i, '').trim();
}

export function isTelegramGroupChat(chatId: string): boolean {
  return normalizeTelegramChatId(chatId).startsWith('-');
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** `unconfirmed`: Telegram may have delivered it, so it must not be sent again. */
export type TelegramRuleSendResult =
  | { ok: true }
  | { ok: false; errorReason: string; unconfirmed?: boolean; retryable?: boolean };

export class TelegramDispatchService {
  private readonly claimLeaseMs: number;
  private readonly maxAttempts: number;
  private readonly baseRetryDelayMs: number;
  private readonly globalRatePerSec: number;
  private readonly perChatIntervalMs: number;
  private readonly perGroupRatePerMin: number;
  private readonly perGroupWindowMs: number;
  private readonly perGroupMaxWaitMs: number;
  private readonly injectedRedis?: TelegramRateLimitRedis | null;
  private readonly logger: ReturnType<typeof createLogger>;
  private readonly requeue: typeof enqueueMessageJob;

  constructor(
    private readonly getPrisma: () => PrismaClient = getPrismaClient,
    private readonly env: AppEnv = getEnv(),
    private readonly telegramClient: TelegramBotClient = new TelegramBotClient(),
    options: TelegramDispatchOptions = {}
  ) {
    this.logger = createLogger(env);
    this.claimLeaseMs = Math.max(1000, options.claimLeaseMs ?? 5 * 60 * 1000);
    this.maxAttempts = Math.max(1, options.maxAttempts ?? 3);
    this.baseRetryDelayMs = Math.max(
      1,
      options.baseRetryDelayMs ?? (env.NODE_ENV === 'test' ? 5 : 1000)
    );
    this.globalRatePerSec = Math.min(30, Math.max(1, options.globalRatePerSec ?? 25));
    this.perChatIntervalMs = Math.max(
      0,
      options.perChatIntervalMs ?? (env.NODE_ENV === 'test' ? 5 : 1000)
    );
    this.perGroupRatePerMin = Math.min(20, Math.max(1, options.perGroupRatePerMin ?? 20));
    this.perGroupWindowMs = Math.max(10, options.perGroupWindowMs ?? 60_000);
    this.perGroupMaxWaitMs = Math.max(
      0,
      options.perGroupMaxWaitMs ?? (env.NODE_ENV === 'test' ? 50 : 5000)
    );
    this.injectedRedis = options.redisClient;
    this.requeue = options.requeue ?? enqueueMessageJob;
  }

  private async resolveRedisClient(): Promise<TelegramRateLimitRedis> {
    const client =
      this.injectedRedis !== undefined
        ? this.injectedRedis
        : (getRedisClient(this.env) as TelegramRateLimitRedis | null);

    if (!client) {
      throw new TelegramRateLimiterError(
        'Distributed Telegram rate limiter requires Redis (REDIS_URL not configured)'
      );
    }

    if (client.status === 'wait' && typeof client.connect === 'function') {
      try {
        await client.connect();
      } catch (err) {
        throw new TelegramRateLimiterError(
          `Distributed Telegram rate limiter Redis connection failed: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    }

    return client;
  }

  private async acquireDistributedRateLimitSlot(
    redis: TelegramRateLimitRedis,
    channelAccountId: string,
    chatId: string,
    opts: { groupOnly?: boolean; groupMaxWaitMs?: number } = {}
  ): Promise<void> {
    const groupOnly = opts.groupOnly === true;
    const groupMaxWaitMs = opts.groupMaxWaitMs ?? this.perGroupMaxWaitMs;
    const cooldownKey = `tg:rl:cooldown:${channelAccountId}`;
    const chatKey = `tg:rl:chat:${channelAccountId}:${chatId}`;
    const globalKey = `tg:rl:global:${channelAccountId}`;
    const maxSlotAttempts = 30;

    try {
      // 1. Respect shared 429 retry_after cooldown across all workers
      for (let i = 0; !groupOnly && i < maxSlotAttempts; i += 1) {
        const cooldownTtl = await redis.pttl(cooldownKey);
        if (cooldownTtl <= 0) break;
        await sleep(Math.min(cooldownTtl, this.env.NODE_ENV === 'test' ? 50 : 5000));
      }

      // 2. Distributed per-chat rate limit (~1000 ms between sends to same chat)
      if (!groupOnly && this.perChatIntervalMs > 0) {
        let chatAcquired = false;
        for (let i = 0; i < maxSlotAttempts; i += 1) {
          const res = await redis.set(chatKey, '1', 'PX', this.perChatIntervalMs, 'NX');
          if (res === 'OK') {
            chatAcquired = true;
            break;
          }
          const ttl = await redis.pttl(chatKey);
          const waitMs = ttl > 0 ? ttl : this.perChatIntervalMs;
          await sleep(Math.max(1, Math.min(waitMs, 5000)));
        }
        if (!chatAcquired) {
          throw new TelegramRateLimiterError(
            `Per-chat rate limit wait exceeded for chat ${chatId}`
          );
        }
      }

      // 2b. Distributed per-group rate limit (max 20 messages/minute per Telegram group)
      if (isTelegramGroupChat(chatId)) {
        const groupKey = `tg:rl:group:${channelAccountId}:${normalizeTelegramChatId(chatId)}`;
        let groupAcquired = false;
        for (let i = 0; i < maxSlotAttempts; i += 1) {
          const groupCount = await redis.incr(groupKey);
          if (groupCount === 1) {
            await redis.pexpire(groupKey, this.perGroupWindowMs);
          }
          if (groupCount <= this.perGroupRatePerMin) {
            groupAcquired = true;
            break;
          }
          let ttl = await redis.pttl(groupKey);
          if (ttl < 0) {
            await redis.pexpire(groupKey, this.perGroupWindowMs);
            ttl = this.perGroupWindowMs;
          }
          if (ttl > groupMaxWaitMs) {
            throw new TelegramGroupRateLimitError(
              `Per-group rate limit exceeded (${this.perGroupRatePerMin}/min) for group ${chatId}`
            );
          }
          await sleep(Math.max(1, ttl));
        }
        if (!groupAcquired) {
          throw new TelegramGroupRateLimitError(
            `Per-group rate limit wait exceeded for group ${chatId}`
          );
        }
      }

      if (groupOnly) return;

      // 3. Distributed global bot rate limit (default 25 msg/sec, max 30 msg/sec)
      let globalAcquired = false;
      for (let i = 0; i < maxSlotAttempts; i += 1) {
        const count = await redis.incr(globalKey);
        if (count === 1) {
          await redis.pexpire(globalKey, 1000);
        }
        if (count <= this.globalRatePerSec) {
          globalAcquired = true;
          break;
        }
        let ttl = await redis.pttl(globalKey);
        if (ttl < 0) {
          await redis.pexpire(globalKey, 1000);
          ttl = 1000;
        }
        await sleep(Math.max(1, Math.min(ttl, 2000)));
      }
      if (!globalAcquired) {
        throw new TelegramRateLimiterError(
          `Global Telegram rate limit wait exceeded for channel ${channelAccountId}`
        );
      }
    } catch (err) {
      if (err instanceof TelegramRateLimiterError) throw err;
      throw new TelegramRateLimiterError(
        `Distributed Telegram rate limiter Redis error: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
  }

  private async recalculateStats(prisma: PrismaClient, campaignId: string): Promise<void> {
    const [totalSent, totalFailed, remainingPending] = await Promise.all([
      prisma.campaignRecipient.count({
        where: { campaignId, status: 'Sent' },
      }),
      prisma.campaignRecipient.count({
        where: { campaignId, status: 'Failed' },
      }),
      prisma.campaignRecipient.count({
        where: { campaignId, status: 'Pending' },
      }),
    ]);

    const currentCampaign = await prisma.campaign.findUnique({
      where: { id: campaignId },
      select: { status: true },
    });

    const isCompleted = currentCampaign?.status === 'Running' && remainingPending === 0;
    const updatedCampaign = await prisma.campaign.update({
      where: { id: campaignId },
      data: {
        ...(isCompleted ? { status: 'Completed', completedAt: new Date() } : {}),
        stats: {
          sent: totalSent,
          delivered: 0,
          read: 0,
          failed: totalFailed,
        },
      },
    });
    if (updatedCampaign?.customerId) {
      realtimeEmitter.emitToTenant(updatedCampaign.customerId, 'campaign:updated', {
        id: updatedCampaign.id,
        customerId: updatedCampaign.customerId,
        status: updatedCampaign.status,
        stats: updatedCampaign.stats,
        completedAt: updatedCampaign.completedAt ?? null,
      });
    }
  }

  private async markSubscriberBlocked(
    prisma: PrismaClient,
    customerId: string,
    chatId: string,
    reason: string
  ): Promise<void> {
    const tgPhone = `tg:${chatId}`.slice(0, 32);
    const convModel = (prisma as unknown as {
      conversation?: {
        updateMany?: (args: unknown) => Promise<unknown>;
      };
    }).conversation;
    if (typeof convModel?.updateMany === 'function') {
      await convModel
        .updateMany({
          where: {
            customerId,
            channel: 'Telegram',
            externalContactId: chatId,
          },
          data: {
            optedOut: true,
            lastMessagePreview: reason.slice(0, 255),
          },
        })
        .catch(() => {});
    }

    const contactModel = (prisma as unknown as {
      contact?: {
        updateMany?: (args: unknown) => Promise<unknown>;
      };
    }).contact;
    if (typeof contactModel?.updateMany === 'function') {
      await contactModel
        .updateMany({
          where: {
            customerId,
            channel: 'Telegram',
            phone: { in: [tgPhone, chatId] },
            deletedAt: null,
          },
          data: { consentStatus: 'Opted_Out' },
        })
        .catch(() => {});
    }
  }

  private isRetryableTelegramError(err: unknown): boolean {
    if (err instanceof TelegramBotError) {
      if (err.statusCode === 429 || err.telegramErrorCode === 429) return true;
      if (err.statusCode >= 500) return true;
      return false;
    }
    return true;
  }

  async processTelegramCampaign(
    campaignId: string,
    deferForQuietHours?: () => Promise<boolean>
  ): Promise<void> {
    const prisma = this.getPrisma();
    const campaign = await prisma.campaign.findFirst({
      where: { id: campaignId, deletedAt: null },
    });

    if (!campaign || campaign.channel !== 'Telegram') return;

    if (campaign.status === 'Scheduled') {
      const now = new Date();
      if (!campaign.scheduledFor || new Date(campaign.scheduledFor) > now) {
        return;
      }
      if (typeof prisma.campaign.updateMany === 'function') {
        const transitioned = await prisma.campaign.updateMany({
          where: {
            id: campaign.id,
            status: 'Scheduled',
            scheduledFor: { lte: now },
          },
          data: { status: 'Running' },
        });
        if (transitioned.count === 0) return;
      } else {
        await prisma.campaign.update({
          where: { id: campaign.id },
          data: { status: 'Running' },
        });
      }
      campaign.status = 'Running';
    }

    if (campaign.status !== 'Running') return;

    const messageText = campaign.description?.trim() ?? '';
    if (!messageText || messageText.length > 4096) {
      await prisma.campaignRecipient.updateMany({
        where: { campaignId: campaign.id, status: 'Pending' },
        data: {
          status: 'Failed',
          errorReason: !messageText
            ? 'Telegram broadcast message text is empty'
            : 'Telegram broadcast message exceeds 4096 characters',
        },
      });
      await this.recalculateStats(prisma, campaign.id);
      return;
    }

    const channelAccount = await prisma.channelAccount.findFirst({
      where: {
        customerId: campaign.customerId,
        channelType: 'Telegram',
        status: 'connected',
      },
      select: { id: true, botTokenEncrypted: true },
    });

    let botToken: string | null = null;
    if (channelAccount?.botTokenEncrypted) {
      try {
        botToken = decryptSecret(channelAccount.botTokenEncrypted, this.env);
      } catch {
        botToken = null;
      }
    }

    if (!channelAccount || !botToken) {
      await prisma.campaign.update({
        where: { id: campaign.id },
        data: { status: 'Paused' },
      });
      return;
    }

    // Load opted-out / blocked Telegram chatIds for tenant
    const optedOutChatIds = new Set<string>();
    const convModel = (prisma as unknown as {
      conversation?: {
        findMany?: (args: unknown) => Promise<Array<{ externalContactId: string; optedOut: boolean }>>;
      };
    }).conversation;
    if (typeof convModel?.findMany === 'function') {
      const convs = await convModel
        .findMany({
          where: { customerId: campaign.customerId, channel: 'Telegram', optedOut: true },
          select: { externalContactId: true, optedOut: true },
        })
        .catch(() => []);
      for (const c of convs) {
        const id = normalizeTelegramChatId(c.externalContactId);
        if (id) optedOutChatIds.add(id);
      }
    }

    const contactModel = (prisma as unknown as {
      contact?: {
        findMany?: (args: unknown) => Promise<Array<{ phone: string; consentStatus: string }>>;
      };
    }).contact;
    if (typeof contactModel?.findMany === 'function') {
      const cts = await contactModel
        .findMany({
          where: {
            customerId: campaign.customerId,
            channel: 'Telegram',
            consentStatus: 'Opted_Out',
            deletedAt: null,
          },
          select: { phone: true, consentStatus: true },
        })
        .catch(() => []);
      for (const ct of cts) {
        const id = normalizeTelegramChatId(ct.phone);
        if (id) optedOutChatIds.add(id);
      }
    }

    const redis = await this.resolveRedisClient();

    const pendingRecipients = await prisma.campaignRecipient.findMany({
      where: { campaignId: campaign.id, status: 'Pending' },
      orderBy: { name: 'asc' },
    });

    for (const recipient of pendingRecipients) {
      // Atomic row-level claim with timestamped lease
      if (typeof prisma.campaignRecipient.updateMany === 'function') {
        const existingReason = (recipient as { errorReason?: string | null }).errorReason ?? null;
        const nowMs = Date.now();
        if (existingReason && existingReason.startsWith('__CLAIMING__')) {
          const parts = existingReason.split(':');
          const claimedAtMs = parts.length > 1 ? Number(parts[1]) : Number.NaN;
          if (Number.isFinite(claimedAtMs) && nowMs - claimedAtMs < this.claimLeaseMs) {
            continue;
          }
        } else if (existingReason !== null) {
          continue;
        }

        const claim = await prisma.campaignRecipient.updateMany({
          where: { id: recipient.id, status: 'Pending', errorReason: existingReason },
          data: { errorReason: `__CLAIMING__:${nowMs}` },
        });
        if (claim.count === 0) continue;
      }

      const latest = await prisma.campaign.findUnique({
        where: { id: campaign.id },
        select: { status: true },
      });
      if (!latest || latest.status !== 'Running') {
        await prisma.campaignRecipient
          .update({ where: { id: recipient.id }, data: { errorReason: null } })
          .catch(() => {});
        break;
      }

      if (deferForQuietHours && (await deferForQuietHours())) {
        await prisma.campaignRecipient
          .update({ where: { id: recipient.id }, data: { errorReason: null } })
          .catch(() => {});
        break;
      }

      const chatId = normalizeTelegramChatId(recipient.phone);
      if (!chatId || optedOutChatIds.has(chatId)) {
        await prisma.campaignRecipient.update({
          where: { id: recipient.id },
          data: {
            status: 'Failed',
            errorReason: 'Skipped: Subscriber has opted out or blocked the bot',
          },
        });
        continue;
      }

      let sentResult: { messageId: number; chatId: string } | null = null;
      let finalError: unknown = null;

      for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
        try {
          // Campaigns wait out a full group window (21st+ message is delayed, not dropped/aborted).
          await this.acquireDistributedRateLimitSlot(redis, channelAccount.id, chatId, {
            groupMaxWaitMs: Math.max(this.perGroupMaxWaitMs, this.perGroupWindowMs),
          });
        } catch (rlErr) {
          // Release claim safely and fail dispatch without falling back to unrestricted local sends
          await prisma.campaignRecipient
            .update({ where: { id: recipient.id }, data: { errorReason: null } })
            .catch(() => {});
          throw rlErr;
        }

        try {
          sentResult = await this.telegramClient.sendMessage(botToken, chatId, messageText);
          break;
        } catch (err) {
          finalError = err;

          if (
            err instanceof TelegramBotError &&
            (err.statusCode === 403 || err.telegramErrorCode === 403)
          ) {
            optedOutChatIds.add(chatId);
            await this.markSubscriberBlocked(prisma, campaign.customerId, chatId, err.message);
            break;
          }

          if (
            err instanceof TelegramBotError &&
            (err.statusCode === 429 || err.telegramErrorCode === 429) &&
            err.retryAfterSec
          ) {
            const cooldownMs = Math.min(
              err.retryAfterSec * 1000,
              this.env.NODE_ENV === 'test' ? 50 : 30_000
            );
            await redis
              .set(`tg:rl:cooldown:${channelAccount.id}`, '1', 'PX', cooldownMs)
              .catch(() => {});
          }

          if (attempt < this.maxAttempts && this.isRetryableTelegramError(err)) {
            const retryAfterMs =
              err instanceof TelegramBotError && err.retryAfterSec
                ? Math.min(
                    err.retryAfterSec * 1000,
                    this.env.NODE_ENV === 'test' ? 50 : 30_000
                  )
                : 0;
            const backoffMs = Math.min(this.baseRetryDelayMs * 2 ** (attempt - 1), 30_000);
            await sleep(Math.max(retryAfterMs, backoffMs));
            continue;
          }
          break;
        }
      }

      if (sentResult) {
        await prisma.campaignRecipient.update({
          where: { id: recipient.id },
          data: {
            status: 'Sent',
            externalMessageId: String(sentResult.messageId),
            sentAt: new Date(),
            errorReason: null,
          },
        });
      } else {
        const reason = sanitizeProviderErrorReason(
          finalError,
          finalError instanceof TelegramBotError
            ? {
                code: finalError.telegramErrorCode ?? finalError.statusCode,
                fallback: 'Telegram message send failed',
              }
            : { fallback: 'Telegram message send failed' }
        );
        await prisma.campaignRecipient.update({
          where: { id: recipient.id },
          data: {
            status: 'Failed',
            errorReason: reason,
          },
        });
      }
    }

    await this.recalculateStats(prisma, campaign.id);
  }

  /** Acknowledges a button press. Failing to do so only leaves a spinner on the button. */
  async answerCallback(customerId: string, channelAccountId: string, callbackId: string): Promise<void> {
    const account = await this.getPrisma().channelAccount.findFirst({
      where: { id: channelAccountId, customerId, channelType: 'Telegram', status: 'connected' },
      select: { botTokenEncrypted: true },
    });
    if (!account?.botTokenEncrypted) return;
    const botToken = decryptSecret(account.botTokenEncrypted, this.env);
    await this.telegramClient.answerCallbackQuery(botToken, callbackId).catch(() => false);
  }

  /** One automation message to a private chat, kept in the inbox like any other. */
  async sendAutomationMessage(params: {
    customerId: string;
    chatId: string;
    text: string;
    /** How the inbox labels it; command replies are automatic, not an agent's. */
    senderType?: 'Agent' | 'AI';
    replyMarkup?: TelegramInlineKeyboard;
  }): Promise<TelegramRuleSendResult> {
    const prisma = this.getPrisma();
    const { customerId, chatId, text } = params;
    const conv = await prisma.conversation.findFirst({
      where: { customerId, channel: 'Telegram', externalContactId: chatId },
      select: { id: true, channelAccountId: true, optedOut: true },
    });
    if (!conv || conv.optedOut) return { ok: false, retryable: false, errorReason: 'Telegram chat is not subscribed' };
    const account = await prisma.channelAccount.findFirst({
      where: {
        ...(conv.channelAccountId ? { id: conv.channelAccountId } : {}),
        customerId,
        channelType: 'Telegram',
        status: 'connected',
      },
      select: { id: true, botTokenEncrypted: true },
    });
    if (!account?.botTokenEncrypted) {
      return { ok: false, retryable: false, errorReason: 'No connected Telegram bot for this workspace' };
    }
    const botToken = decryptSecret(account.botTokenEncrypted, this.env);
    const redis =
      this.injectedRedis !== undefined
        ? this.injectedRedis
        : (getRedisClient(this.env) as TelegramRateLimitRedis | null);

    let messageId: number | undefined;
    for (let attempt = 1; messageId === undefined; attempt += 1) {
      if (redis) {
        try {
          await this.acquireDistributedRateLimitSlot(await this.resolveRedisClient(), account.id, chatId);
        } catch (err) {
          // A full window means wait for another try; a Redis fault must not stop messages.
          if (err instanceof Error && /wait exceeded/.test(err.message)) {
            return { ok: false, errorReason: 'Telegram rate limit reached' };
          }
          this.logger.warn('Telegram rate limiter unavailable; sending without it');
        }
      }
      try {
        const sent = params.replyMarkup
          ? await this.telegramClient.sendMessage(botToken, chatId, text, params.replyMarkup)
          : await this.telegramClient.sendMessage(botToken, chatId, text);
        messageId = sent.messageId;
      } catch (err) {
        const known = err instanceof TelegramBotError && err.telegramErrorCode !== undefined;
        const code = err instanceof TelegramBotError ? err.telegramErrorCode : undefined;
        if (code === 429) {
          const waitSec = (err as TelegramBotError).retryAfterSec ?? 1;
          if (attempt < this.maxAttempts && waitSec <= 30) {
            const waitMs = waitSec * 1000;
            await redis?.set(`tg:rl:cooldown:${account.id}`, '1', 'PX', waitMs).catch(() => {});
            await sleep(this.env.NODE_ENV === 'test' ? 5 : waitMs);
            continue;
          }
          return { ok: false, errorReason: 'Telegram rate limit reached' };
        }
        if (code === 403) {
          await this.markSubscriberBlocked(prisma, customerId, chatId, 'Blocked the bot');
          return { ok: false, retryable: false, errorReason: 'The contact blocked the Telegram bot' };
        }
        if (known && code! < 500) {
          return { ok: false, retryable: false, errorReason: 'Telegram refused the message' };
        }
        return { ok: false, errorReason: 'Telegram delivery not confirmed', unconfirmed: true };
      }
    }

    // Delivered. A failure to record it must never cause a second send.
    try {
      const now = new Date();
      const message = await prisma.message.create({
        data: {
          customerId,
          conversationId: conv.id,
          senderType: params.senderType ?? 'Agent',
          origin: 'CRM_API',
          messageType: 'text',
          body: text,
          status: 'sent',
          externalMessageId: `tg-out:${account.id}:${messageId}`,
          providerTimestamp: now,
        },
      });
      await prisma.conversation.update({
        where: { id: conv.id },
        data: { lastMessageAt: now, lastMessagePreview: text.slice(0, 255) },
      });
      realtimeEmitter.emitToTenant(customerId, 'conversation:message', message);
    } catch {
      this.logger.error('Telegram automation message delivered but not recorded');
    }
    return { ok: true };
  }

  async dispatchQueuedMessage(messageId: string): Promise<void> {
    const prisma = this.getPrisma();
    const message = await prisma.message.findFirst({
      where: { id: messageId },
      include: {
        conversation: {
          select: {
            id: true,
            customerId: true,
            channel: true,
            channelAccountId: true,
            externalContactId: true,
            optedOut: true,
          },
        },
      },
    });

    if (!message || !message.conversation || message.conversation.channel !== 'Telegram') {
      return;
    }
    // Only a queued message that no other job holds is sent; a failed one needs a Retry first.
    if (message.status !== 'queued' || message.errorReason === SENDING_MARKER || message.isInternalNote) {
      return;
    }

    const conv = message.conversation;
    if (conv.optedOut) {
      await prisma.message.update({
        where: { id: message.id },
        data: { status: 'failed', errorReason: 'Subscriber opted out of Telegram messages' },
      });
      return;
    }

    const account = await prisma.channelAccount.findFirst({
      where: {
        ...(conv.channelAccountId ? { id: conv.channelAccountId } : {}),
        customerId: conv.customerId,
        channelType: 'Telegram',
        status: 'connected',
      },
      select: { id: true, botTokenEncrypted: true },
    });

    if (!account?.botTokenEncrypted) {
      await prisma.message.update({
        where: { id: message.id },
        data: { status: 'failed', errorReason: 'No connected Telegram bot for this workspace' },
      });
      return;
    }

    const botToken = decryptSecret(account.botTokenEncrypted, this.env);
    const chatId = normalizeTelegramChatId(conv.externalContactId);

    // Telegram allows 1 message a second to a private chat and 20 a minute to a group. A Redis
    // fault fails OPEN for these interactive messages (logged).
    let redisClient: TelegramRateLimitRedis | null = null;
    try {
      redisClient =
        this.injectedRedis !== undefined
          ? this.injectedRedis
          : (getRedisClient(this.env) as TelegramRateLimitRedis | null);
      if (redisClient) {
        if (redisClient.status === 'wait' && typeof redisClient.connect === 'function') {
          await redisClient.connect();
        }
        // After a 429 nothing goes out until Telegram's retry_after has passed.
        const cooldownMs = await redisClient.pttl(`tg:rl:cooldown:${account.id}`);
        if (cooldownMs > 0) {
          await this.sendLater(message, conv, cooldownMs);
          return;
        }
        await this.acquireDistributedRateLimitSlot(redisClient, account.id, chatId, {
          groupOnly: isTelegramGroupChat(chatId),
        });
      }
    } catch (rlErr) {
      if (rlErr instanceof TelegramGroupRateLimitError) {
        // Defer: the message was NOT sent and stays pending, so the queue retry cannot duplicate it.
        throw rlErr;
      }
      if (rlErr instanceof TelegramRateLimiterError && /wait exceeded/.test(rlErr.message)) {
        await this.sendLater(message, conv, 1000);
        return;
      }
      this.logger.warn(
        { err: rlErr instanceof Error ? rlErr.message : String(rlErr), messageId },
        'Telegram rate limiter unavailable; sending without it'
      );
    }

    const claim = await prisma.message.updateMany({
      where: { id: message.id, status: 'queued', errorReason: null },
      data: { errorReason: SENDING_MARKER },
    });
    if (claim.count !== 1) return;

    let sent: Awaited<ReturnType<TelegramBotClient['sendMessage']>>;
    try {
      sent = await this.telegramClient.sendMessage(botToken, conv.externalContactId, message.body);
    } catch (err) {
      const code = err instanceof TelegramBotError ? (err.telegramErrorCode ?? err.statusCode) : undefined;
      if (code === 429) {
        // Telegram did not take it, so it stays pending and is sent after the wait it asked for.
        const waitMs = ((err as TelegramBotError).retryAfterSec ?? 1) * 1000;
        await redisClient?.set(`tg:rl:cooldown:${account.id}`, '1', 'PX', waitMs).catch(() => {});
        await prisma.message.update({ where: { id: message.id }, data: { errorReason: null } });
        await this.sendLater(message, conv, waitMs);
        return;
      }
      if (code === 403) {
        await this.markSubscriberBlocked(prisma, conv.customerId, chatId, 'Blocked the bot');
      }
      // Never retried here: after a 5xx or a lost connection Telegram may already have it.
      const failedMsg = await prisma.message.update({
        where: { id: message.id },
        data: {
          status: 'failed',
          errorReason:
            code === 403
              ? 'The contact blocked the Telegram bot'
              : sanitizeProviderErrorReason(err, { ...(code ? { code } : {}), fallback: 'Telegram sendMessage failed' }),
        },
      });
      realtimeEmitter.emitToTenant(conv.customerId, 'conversation:message', failedMsg);
      return;
    }

    // The message IS delivered now. Persist state; a persistence failure must never trigger a re-send.
    try {
      const updatedMsg = await prisma.message.update({
        where: { id: message.id },
        data: {
          status: 'sent',
          externalMessageId: `tg-out:${account.id}:${sent.messageId}`,
          providerTimestamp: new Date(),
          errorReason: null,
        },
      });
      realtimeEmitter.emitToTenant(conv.customerId, 'conversation:message', updatedMsg);
    } catch (persistErr) {
      // Do NOT mark failed or rethrow: the message was delivered and a retry would duplicate it.
      this.logger.error(
        { err: persistErr instanceof Error ? persistErr.message : String(persistErr), messageId },
        'Telegram message delivered but status persistence failed'
      );
    }
  }

  /** Leaves the message pending and queues it again; if that fails it can be retried by hand. */
  private async sendLater(
    message: { id: string },
    conv: { id: string; customerId: string },
    delayMs: number
  ): Promise<void> {
    try {
      await this.requeue(
        { customerId: conv.customerId, conversationId: conv.id, messageId: message.id, channel: 'Telegram' },
        { delayMs }
      );
    } catch {
      await this.getPrisma().message.updateMany({
        where: { id: message.id, status: 'queued', errorReason: null },
        data: { status: 'failed', errorReason: NOT_QUEUED_REASON },
      });
    }
  }
}
