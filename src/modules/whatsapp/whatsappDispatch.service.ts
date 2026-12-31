import type { Prisma, PricingCategory, PrismaClient } from '@prisma/client';
import {
  MetaGraphClient,
  MetaGraphError,
  normalizeWhatsAppRecipient,
} from '../../common/services/metaGraphClient';
import { decryptSecret } from '../../common/utils/crypto';
import { sanitizeProviderErrorReason } from '../../common/utils/errorSanitizer';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { SENDING_MARKER } from '../../common/constants/outbound';
import { createLogger } from '../../config/logger';
import { realtimeEmitter } from '../../realtime/socket';
import { readCampaignLink, syncCampaignRecipient } from '../campaigns/campaignRecipientSync';
import { NO_RATE_MESSAGE } from '../rates/rateCard';
import { QuotaService, quotaExhaustedMessage } from '../quota/quota.service';
import { WalletService, messageChargeKey } from '../wallet/wallet.service';

export interface ResolvedWhatsAppCredentials {
  channelAccountId: string;
  phoneNumberId: string;
  wabaId: string | null;
  accessToken: string;
}

export interface SendDirectWhatsAppParams {
  customerId: string;
  phone: string;
  contactName?: string;
  leadId?: string | null;
  type: 'text' | 'template';
  body: string;
  templateName?: string;
  templateLanguage?: string;
  templateComponents?: unknown[];
  pricingCategory?: PricingCategory;
  campaignId?: string | null;
  /** Stored on the message so an inbox retry can keep the recipient in step. */
  campaignRecipientId?: string;
  senderType?: 'Agent' | 'AI';
  note?: string;
}

export interface SendDirectWhatsAppResult {
  ok: boolean;
  messageId: string;
  externalMessageId?: string;
  errorReason?: string;
  /** Machine-readable failure class so callers (campaigns) can pause instead of failing. */
  errorCode?: 'QUOTA_EXHAUSTED' | 'INSUFFICIENT_BALANCE' | 'SPEND_CAP_EXCEEDED';
  walletDeducted?: number;
  /** Held until delivery is confirmed; not yet debited. */
  walletHeld?: number;
  /** False when sending the same message again cannot succeed without someone fixing the cause. */
  retryable?: boolean;
}

export interface DispatchQueuedOptions {
  isFinalAttempt?: boolean;
}

const RETRYABLE_META_ERROR_CODES = new Set([1, 2, 4, 17, 613, 130429, 131048, 131056]);

/** What a template message was sent with, so a retry can send the same template again. */
export function readStoredTemplate(metadata: unknown): {
  name: string;
  language?: string;
  components?: SendDirectWhatsAppParams['templateComponents'];
  category?: PricingCategory;
} | null {
  const stored = (metadata as { template?: { name?: unknown } } | null | undefined)?.template;
  return stored && typeof stored.name === 'string' && stored.name
    ? (stored as ReturnType<typeof readStoredTemplate>)
    : null;
}

export function isRetryableMetaError(err: unknown): boolean {
  if (err instanceof MetaGraphError) {
    if (err.statusCode === 429 || err.statusCode >= 500) {
      return true;
    }
    if (err.metaCode !== undefined && RETRYABLE_META_ERROR_CODES.has(err.metaCode)) {
      return true;
    }
    return false;
  }
  // Network errors, DNS failures, timeouts, AbortError, etc. are retryable
  return true;
}

export interface DispatchDirectOptions {
  maxAttempts?: number;
  baseRetryDelayMs?: number;
}

export class WhatsAppDispatchService {
  private readonly directMaxAttempts: number;
  private readonly directBaseRetryDelayMs: number;

  constructor(
    private readonly getPrisma: () => PrismaClient = getPrismaClient,
    private readonly env: AppEnv = getEnv(),
    private readonly metaClient: MetaGraphClient = new MetaGraphClient(env),
    private readonly walletService: WalletService = new WalletService(getPrisma, env),
    directOptions: DispatchDirectOptions = {},
    private readonly quotaService: QuotaService = new QuotaService(getPrisma)
  ) {
    this.directMaxAttempts = Math.max(1, directOptions.maxAttempts ?? 3);
    this.directBaseRetryDelayMs = Math.max(1, directOptions.baseRetryDelayMs ?? (env.NODE_ENV === 'test' ? 5 : 1000));
  }

  async resolveWorkspaceCredentials(
    customerId: string
  ): Promise<ResolvedWhatsAppCredentials | null> {
    const prisma = this.getPrisma();
    const account = await prisma.channelAccount.findFirst({
      where: {
        customerId,
        channelType: 'WhatsApp',
        status: 'connected',
      },
      orderBy: { updatedAt: 'desc' },
    });

    if (account && account.accessTokenEncrypted && account.phoneNumberId) {
      try {
        const accessToken = decryptSecret(account.accessTokenEncrypted, this.env);
        if (accessToken) {
          return {
            channelAccountId: account.id,
            phoneNumberId: account.phoneNumberId,
            wabaId: account.wabaId ?? null,
            accessToken,
          };
        }
      } catch {
        return null;
      }
    }

    return null;
  }

  /** A failure here must not be mistaken for a failed send. */
  private async syncRecipient(customerId: string, messageId: string): Promise<void> {
    await syncCampaignRecipient(this.getPrisma(), messageId).catch((err: unknown) => {
      createLogger(this.env).error(
        { err: err instanceof Error ? err.message : String(err), customerId, messageId },
        'Campaign recipient sync failed'
      );
    });
  }

  private logRefundError(err: unknown, customerId: string, messageId: string): void {
    createLogger(this.env).error(
      { err: err instanceof Error ? err.message : String(err), customerId, messageId },
      'Wallet refund failed for WhatsApp message'
    );
  }

  private async handleMetaTokenRevoked(
    customerId: string,
    channelAccountId: string
  ): Promise<void> {
    const prisma = this.getPrisma();
    await prisma.channelAccount
      .update({
        where: { id: channelAccountId },
        data: { status: 'disconnected' },
      })
      .catch(() => {});
    if (
      typeof (prisma as unknown as { notification?: { create?: unknown } }).notification?.create ===
      'function'
    ) {
      await prisma.notification
        .create({
          data: {
            customerId,
            targetRole: 'CUSTOMER_ADMIN',
            title: 'WhatsApp Reconnection Required',
            message:
              'Your Meta WhatsApp access token expired or was revoked (Error 190). Please reconnect.',
            type: 'warning',
          },
        })
        .catch(() => {});
    }
    realtimeEmitter.emitToTenant(customerId, 'channel:disconnected', {
      channelAccountId,
      reason: 'META_TOKEN_EXPIRED',
    });
  }

  async dispatchQueuedMessage(
    messageId: string,
    options: DispatchQueuedOptions = {}
  ): Promise<void> {
    const prisma = this.getPrisma();
    const msg = await prisma.message.findUnique({
      where: { id: messageId },
      include: {
        conversation: true,
      },
    });

    if (!msg || msg.isInternalNote || !msg.conversation) return;
    if (msg.conversation.channel !== 'WhatsApp') return;
    if (msg.status !== 'queued' || msg.errorReason === SENDING_MARKER) return;

    // One job at a time: a second job, or the queue-failure handler, finds it taken.
    const claim = await prisma.message.updateMany({
      where: { id: msg.id, status: 'queued', errorReason: null },
      data: { errorReason: SENDING_MARKER },
    });
    if (claim.count !== 1) return;
    const release = () =>
      prisma.message.updateMany({
        where: { id: msg.id, status: 'queued', errorReason: SENDING_MARKER },
        data: { errorReason: null },
      });
    let delivered = false;
    try {

      const failMessage = async (reason: string) => {
        // An earlier attempt of this job may have charged before this one gave up. Refund while the
        // message is still 'queued', so a Retry click cannot overlap the refund.
        if (typeof this.walletService.refundLatestMessageCharge === 'function') {
          await this.walletService
            .refundLatestMessageCharge({
              customerId: msg.customerId,
              messageId: msg.id,
              expect: { status: 'queued' },
              note: `Refund for unsent outbound WhatsApp message (${msg.id})`,
            })
            .catch((err) => this.logRefundError(err, msg.customerId, msg.id));
        }
        const updated = await prisma.message.update({
          where: { id: msg.id },
          data: { status: 'failed', errorReason: sanitizeProviderErrorReason(reason) },
        });
        realtimeEmitter.emitToTenant(msg.customerId, 'conversation:message', updated);
        await this.syncRecipient(msg.customerId, msg.id);
      };
      const campaign = readCampaignLink(msg.metadata);

      if (msg.conversation.optedOut) {
        await failMessage('Contact has opted out (STOP)');
        return;
      }

      const creds = await this.resolveWorkspaceCredentials(msg.customerId);
      if (!creds) {
        await failMessage('WhatsApp Cloud API credentials not configured for workspace');
        return;
      }

      // Monthly quota admission (idempotent per message, so BullMQ retries never double-count).
      const admission = await this.quotaService.reserve(msg.customerId, msg.id);
      if (!admission.ok) {
        await failMessage(
          admission.reason === 'QUOTA_EXHAUSTED'
            ? quotaExhaustedMessage(admission.usage)
            : 'Workspace not found'
        );
        return;
      }

      const template = msg.messageType === 'template' ? readStoredTemplate(msg.metadata) : null;
      const pricingCategory: PricingCategory =
        template?.category ??
        campaign.pricingCategory ??
        (msg.messageType === 'template' ? 'Utility' : 'Service');
      const msgChargeAttempt = (msg as { chargeAttempt?: number }).chargeAttempt ?? 1;
      const attemptKey = messageChargeKey(msg.id, msgChargeAttempt);
      const deduction = await this.walletService.deductForMessage({
        customerId: msg.customerId,
        category: pricingCategory,
        quantity: 1,
        idempotencyKey: attemptKey,
        messageId: msg.id,
        campaignId: campaign.campaignId ?? null,
        recipientPhone: msg.conversation.externalContactId,
        note: `Outbound WhatsApp message (${msg.id})`,
      });

      if (!deduction.ok) {
        await this.quotaService.release(msg.id);
        await failMessage(
          deduction.reason === 'INSUFFICIENT_BALANCE'
            ? 'Insufficient wallet balance'
            : deduction.reason === 'NO_RATE'
              ? NO_RATE_MESSAGE
              : 'Monthly spend cap exceeded'
        );
        return;
      }
      const chargeKey = deduction.chargeKey ?? attemptKey;

      try {
        const msgType = template
          ? 'template'
          : msg.messageType === 'image' || msg.messageType === 'document'
            ? msg.messageType
            : 'text';

        const sent = await this.metaClient.sendWhatsAppMessage({
          phoneNumberId: creds.phoneNumberId,
          messagingAccountId: creds.wabaId,
          accessToken: creds.accessToken,
          to: msg.conversation.externalContactId,
          type: msgType,
          body: msg.body,
          ...(deduction.held ? { callbackData: chargeKey } : {}),
          mediaUrl: msg.mediaUrl,
          ...(template
            ? {
                templateName: template.name,
                templateLanguage: template.language,
                templateComponents: template.components,
              }
            : {}),
        });

        delivered = true;
        const updated = await prisma.message.update({
          where: { id: msg.id },
          data: {
            status: 'sent',
            externalMessageId: sent.externalMessageId,
            errorReason: null,
          },
        });
        await this.quotaService.consume(msg.id);
        realtimeEmitter.emitToTenant(msg.customerId, 'conversation:message', updated);
        await this.syncRecipient(msg.customerId, msg.id);
      } catch (err) {
        // Meta has the message: nothing may refund it or send it again.
        if (delivered) {
          createLogger(this.env).error(
            { err: err instanceof Error ? err.message : String(err), messageId: msg.id },
            'WhatsApp message delivered but not fully recorded'
          );
          return;
        }
        if (err instanceof MetaGraphError && (err.metaCode === 190 || err.statusCode === 401)) {
          await this.handleMetaTokenRevoked(msg.customerId, creds.channelAccountId);
        }

        const reason =
          err instanceof MetaGraphError
            ? err.message
            : err instanceof Error
            ? err.message
            : 'Failed to send WhatsApp message';

        if (isRetryableMetaError(err) && !options.isFinalAttempt) {
          // Keep status as 'queued' and rethrow so BullMQ retries with backoff without double-charging
          throw err;
        }

        // Permanent failure or final retry exhausted: give the quota slot back and refund wallet
        await this.quotaService.release(msg.id);
        if (deduction.held && typeof this.walletService.refundLatestMessageCharge === 'function') {
          // Releases the hold while the message is still 'queued'.
          await this.walletService
            .refundLatestMessageCharge({
              customerId: msg.customerId,
              messageId: msg.id,
              expect: { status: 'queued' },
              note: `Release for failed outbound WhatsApp message (${msg.id})`,
            })
            .catch((err) => this.logRefundError(err, msg.customerId, msg.id));
        }
        if (
          deduction.deducted > 0 &&
          typeof this.walletService.refundMessageDeduction === 'function'
        ) {
          await this.walletService
            .refundMessageDeduction({
              customerId: msg.customerId,
              idempotencyKey: chargeKey,
              amount: deduction.deducted,
              category: pricingCategory,
              campaignId: campaign.campaignId ?? null,
              messageId: msg.id,
              note: `Refund for failed outbound WhatsApp message (${msg.id})`,
            })
            .catch((err) => this.logRefundError(err, msg.customerId, msg.id));
        }

        await failMessage(reason);
      }
    } catch (err) {
      // Not sent (a delivered message never gets here), so the queue's next attempt may take it.
      await release().catch(() => {});
      throw err;
    }
  }

  async sendDirectMessage(params: SendDirectWhatsAppParams): Promise<SendDirectWhatsAppResult> {
    const prisma = this.getPrisma();
    const normalizedPhone = normalizeWhatsAppRecipient(params.phone);
    if (!normalizedPhone) {
      return {
        ok: false,
        retryable: false,
        messageId: '',
        errorReason: 'Invalid recipient phone number',
      };
    }

    let channelAccount = await prisma.channelAccount.findFirst({
      where: { customerId: params.customerId, channelType: 'WhatsApp' },
      orderBy: { updatedAt: 'desc' },
    });

    if (!channelAccount) {
      channelAccount = await prisma.channelAccount.create({
        data: {
          customerId: params.customerId,
          channelType: 'WhatsApp',
          status: 'disconnected',
          businessName: 'WhatsApp Business',
          phoneOrUsername: 'pending',
        },
      });
    }

    const now = new Date();
    const conversation = await prisma.conversation.upsert({
      where: {
        customerId_channel_externalContactId: {
          customerId: params.customerId,
          channel: 'WhatsApp',
          externalContactId: normalizedPhone,
        },
      },
      update: {
        lastMessagePreview: params.body.slice(0, 255),
        lastMessageAt: now,
        deletedAt: null, // a new message brings a deleted chat back to the inbox
      },
      create: {
        customerId: params.customerId,
        channelAccountId: channelAccount.id,
        leadId: params.leadId ?? null,
        channel: 'WhatsApp',
        externalContactId: normalizedPhone,
        lastMessagePreview: params.body.slice(0, 255),
        lastMessageAt: now,
      },
    });

    const category: PricingCategory =
      params.pricingCategory ?? (params.type === 'template' ? 'Marketing' : 'Service');

    const msgRecord = await prisma.message.create({
      data: {
        customerId: params.customerId,
        conversationId: conversation.id,
        senderType: params.senderType ?? 'Agent',
        origin: 'CRM_API',
        messageType: params.type === 'template' ? 'template' : 'text',
        body: params.body,
        providerTimestamp: now,
        status: 'queued',
        ...(params.type === 'template' || params.campaignRecipientId
          ? {
              metadata: {
                ...(params.type === 'template'
                  ? {
                      template: {
                        name: params.templateName,
                        language: params.templateLanguage,
                        components: params.templateComponents ?? [],
                        category,
                      },
                    }
                  : {}),
                ...(params.campaignRecipientId
                  ? {
                      campaignRecipientId: params.campaignRecipientId,
                      campaignId: params.campaignId,
                      pricingCategory: category,
                    }
                  : {}),
              } as Prisma.InputJsonValue,
            }
          : {}),
      },
    });

    if (conversation.optedOut) {
      await prisma.message.update({
        where: { id: msgRecord.id },
        data: { status: 'failed', errorReason: 'Contact has opted out (STOP)' },
      });
      return {
        ok: false,
        retryable: false,
        messageId: msgRecord.id,
        errorReason: 'Contact has opted out (STOP)',
      };
    }

    const creds = await this.resolveWorkspaceCredentials(params.customerId);
    if (!creds) {
      const reason = 'WhatsApp Cloud API credentials not configured for workspace';
      await prisma.message.update({
        where: { id: msgRecord.id },
        data: { status: 'failed', errorReason: reason },
      });
      return { ok: false, retryable: false, messageId: msgRecord.id, errorReason: reason };
    }

    const admission = await this.quotaService.reserve(params.customerId, msgRecord.id);
    if (!admission.ok) {
      const reason =
        admission.reason === 'QUOTA_EXHAUSTED'
          ? quotaExhaustedMessage(admission.usage)
          : 'Workspace not found';
      await prisma.message.update({
        where: { id: msgRecord.id },
        data: { status: 'failed', errorReason: reason },
      });
      return {
        ok: false,
        retryable: false,
        messageId: msgRecord.id,
        errorReason: reason,
        ...(admission.reason === 'QUOTA_EXHAUSTED' ? { errorCode: 'QUOTA_EXHAUSTED' as const } : {}),
      };
    }

    const deduction = await this.walletService.deductForMessage({
      customerId: params.customerId,
      category,
      quantity: 1,
      campaignId: params.campaignId ?? null,
      idempotencyKey: messageChargeKey(msgRecord.id, 1),
      messageId: msgRecord.id,
      recipientPhone: normalizedPhone,
      note: params.note ?? `WhatsApp ${params.type} message to ${normalizedPhone}`,
    });

    if (!deduction.ok) {
      const reason =
        deduction.reason === 'INSUFFICIENT_BALANCE'
          ? 'Insufficient wallet balance'
          : deduction.reason === 'NO_RATE'
            ? NO_RATE_MESSAGE
            : 'Monthly spend cap exceeded';
      await this.quotaService.release(msgRecord.id);
      await prisma.message.update({
        where: { id: msgRecord.id },
        data: { status: 'failed', errorReason: reason },
      });
      return {
        ok: false,
        retryable: false,
        messageId: msgRecord.id,
        errorReason: reason,
        errorCode:
          deduction.reason === 'INSUFFICIENT_BALANCE' ? 'INSUFFICIENT_BALANCE' : 'SPEND_CAP_EXCEEDED',
      };
    }

    const chargeKey = deduction.chargeKey ?? messageChargeKey(msgRecord.id);

    let lastErr: unknown = null;
    for (let attempt = 1; attempt <= this.directMaxAttempts; attempt += 1) {
      try {
        const sent = await this.metaClient.sendWhatsAppMessage({
          phoneNumberId: creds.phoneNumberId,
          messagingAccountId: creds.wabaId,
          accessToken: creds.accessToken,
          to: normalizedPhone,
          type: params.type,
          body: params.body,
          ...(deduction.held ? { callbackData: chargeKey } : {}),
          templateName: params.templateName,
          templateLanguage: params.templateLanguage,
          templateComponents: params.templateComponents,
        });

        const updated = await prisma.message.update({
          where: { id: msgRecord.id },
          data: {
            status: 'sent',
            externalMessageId: sent.externalMessageId,
            errorReason: null,
          },
        });
        await this.quotaService.consume(msgRecord.id);
        realtimeEmitter.emitToTenant(params.customerId, 'conversation:message', updated);

        return {
          ok: true,
          messageId: msgRecord.id,
          externalMessageId: sent.externalMessageId,
          walletDeducted: deduction.deducted,
          ...(deduction.held ? { walletHeld: deduction.held } : {}),
        };
      } catch (err) {
        lastErr = err;
        if (err instanceof MetaGraphError && (err.metaCode === 190 || err.statusCode === 401)) {
          await this.handleMetaTokenRevoked(params.customerId, creds.channelAccountId);
          break;
        }
        if (attempt < this.directMaxAttempts && isRetryableMetaError(err)) {
          const retryAfterMs =
            err instanceof MetaGraphError && err.retryAfterSec
              ? Math.min(err.retryAfterSec * 1000, this.env.NODE_ENV === 'test' ? 50 : 30_000)
              : 0;
          const backoffMs = Math.min(this.directBaseRetryDelayMs * 2 ** (attempt - 1), 30_000);
          await new Promise((resolve) => setTimeout(resolve, Math.max(retryAfterMs, backoffMs)));
          continue;
        }
        break;
      }
    }

    await this.quotaService.release(msgRecord.id);
    if (deduction.held && typeof this.walletService.refundLatestMessageCharge === 'function') {
      // Releases the hold while the message is still 'queued'.
      await this.walletService
        .refundLatestMessageCharge({
          customerId: params.customerId,
          messageId: msgRecord.id,
          expect: { status: 'queued' },
          note: `Release for failed WhatsApp ${params.type} message (${msgRecord.id})`,
        })
        .catch((err) => this.logRefundError(err, params.customerId, msgRecord.id));
    }
    if (
      deduction.deducted > 0 &&
      typeof this.walletService.refundMessageDeduction === 'function'
    ) {
      await this.walletService
        .refundMessageDeduction({
          customerId: params.customerId,
          idempotencyKey: chargeKey,
          amount: deduction.deducted,
          category,
          campaignId: params.campaignId ?? null,
          messageId: msgRecord.id,
          note: `Refund for failed WhatsApp ${params.type} message (${msgRecord.id})`,
        })
        .catch((err) => this.logRefundError(err, params.customerId, msgRecord.id));
    }

    const reason = sanitizeProviderErrorReason(
      lastErr,
      lastErr instanceof MetaGraphError
        ? {
            code: lastErr.metaCode ?? lastErr.statusCode,
            fallback: 'Meta Graph API send failed',
          }
        : { fallback: 'Meta Graph API send failed' }
    );
    const failed = await prisma.message.update({
      where: { id: msgRecord.id },
      data: { status: 'failed', errorReason: reason },
    });
    realtimeEmitter.emitToTenant(params.customerId, 'conversation:message', failed);
    return {
      ok: false,
      retryable: isRetryableMetaError(lastErr),
      messageId: msgRecord.id,
      errorReason: reason,
      walletDeducted: 0,
    };
  }
}

