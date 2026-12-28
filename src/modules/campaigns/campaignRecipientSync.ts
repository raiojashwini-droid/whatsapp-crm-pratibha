/**
 * Keeps a campaign recipient in step with its message when that message is retried from the inbox.
 */
import type { PricingCategory, Prisma, PrismaClient } from '@prisma/client';
import { normalizeWhatsAppRecipient } from '../../common/services/metaGraphClient';
import { realtimeEmitter } from '../../realtime/socket';

/** Non-null errorReason on a Pending recipient: the campaign dispatcher leaves it alone. */
export const INBOX_RETRY_MARKER = 'Retrying from the inbox';

export interface CampaignMessageLink {
  campaignRecipientId: string;
  campaignId: string;
  pricingCategory?: PricingCategory;
}

export function readCampaignLink(metadata: unknown): Partial<CampaignMessageLink> {
  return (metadata ?? {}) as Partial<CampaignMessageLink>;
}

/**
 * The recipient a message was sent for. Messages created before the link was stored in metadata
 * are matched by provider id, or by the campaign on their charge plus the phone number.
 */
export async function findCampaignLink(
  tx: Prisma.TransactionClient,
  message: {
    id: string;
    customerId: string;
    metadata?: unknown;
    externalMessageId?: string | null;
    externalContactId?: string | null;
  }
): Promise<CampaignMessageLink | null> {
  const stored = readCampaignLink(message.metadata);
  if (stored.campaignRecipientId && stored.campaignId) return stored as CampaignMessageLink;
  if (!tx.campaignRecipient || !tx.walletTransaction) return null;

  const charge = await tx.walletTransaction.findFirst({
    where: { gatewayReference: `wa_msg_${message.id}`, campaignId: { not: null } },
  });
  const pricingCategory = charge?.category ?? undefined;

  if (message.externalMessageId) {
    const match = await tx.campaignRecipient.findFirst({
      where: { customerId: message.customerId, externalMessageId: message.externalMessageId },
    });
    if (match) {
      return { campaignRecipientId: match.id, campaignId: match.campaignId, pricingCategory };
    }
  }

  if (!charge?.campaignId || !message.externalContactId) return null;
  const recipients = await tx.campaignRecipient.findMany({
    where: { customerId: message.customerId, campaignId: charge.campaignId },
    select: { id: true, phone: true },
  });
  const match = recipients.find(
    (r) => normalizeWhatsAppRecipient(r.phone) === message.externalContactId
  );
  return match
    ? { campaignRecipientId: match.id, campaignId: charge.campaignId, pricingCategory }
    : null;
}

async function refreshCampaignStats(
  prisma: PrismaClient,
  customerId: string,
  campaignId: string
): Promise<void> {
  const count = (status: Prisma.CampaignRecipientWhereInput['status']) =>
    prisma.campaignRecipient.count({ where: { campaignId, status } });
  const [sent, delivered, read, failed, pending] = await Promise.all([
    count({ in: ['Sent', 'Delivered', 'Read'] }),
    count({ in: ['Delivered', 'Read'] }),
    count('Read'),
    count('Failed'),
    count('Pending'),
  ]);
  const campaign = await prisma.campaign.findUnique({
    where: { id: campaignId },
    select: { status: true, stats: true },
  });
  if (!campaign) return;

  const outcome =
    pending > 0
      ? 'Processing'
      : sent === 0 && failed > 0
        ? 'Failed'
        : failed > 0
          ? 'Partially Completed'
          : 'Completed';
  // The dispatcher leaves a campaign Running while a recipient is still being retried.
  const completes = campaign.status === 'Running' && pending === 0;
  const updated = await prisma.campaign.update({
    where: { id: campaignId },
    data: {
      stats: {
        ...((campaign.stats as Record<string, unknown> | null) ?? {}),
        sent,
        delivered,
        read,
        failed,
        pending,
        outcome,
      },
      ...(completes ? { status: 'Completed', completedAt: new Date() } : {}),
    },
  });
  realtimeEmitter.emitToTenant(customerId, 'campaign:updated', {
    id: campaignId,
    customerId,
    status: updated.status,
    stats: updated.stats,
  });
}

/** Writes the outcome of an inbox retry to the recipient that was claimed for it. */
export async function syncCampaignRecipient(prisma: PrismaClient, messageId: string): Promise<void> {
  const message = await prisma.message.findUnique({ where: { id: messageId } });
  const link = readCampaignLink(message?.metadata);
  if (!message || !link.campaignRecipientId || !link.campaignId) return;
  if (message.status === 'queued') return;

  const res = await prisma.campaignRecipient.updateMany({
    where: { id: link.campaignRecipientId, customerId: message.customerId, status: 'Pending' },
    data:
      message.status === 'failed'
        ? {
            status: 'Failed',
            errorReason: message.errorReason,
            externalMessageId: message.externalMessageId,
          }
        : {
            status:
              message.status === 'read' ? 'Read' : message.status === 'delivered' ? 'Delivered' : 'Sent',
            errorReason: null,
            externalMessageId: message.externalMessageId,
            sentAt: new Date(),
          },
  });
  if (res.count > 0) {
    await refreshCampaignStats(prisma, message.customerId, link.campaignId);
  }
}
