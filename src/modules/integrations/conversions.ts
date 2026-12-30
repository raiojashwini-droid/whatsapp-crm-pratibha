/**
 * Click-to-WhatsApp attribution and Meta conversion feedback.
 *
 * Meta does not de-duplicate business messaging events, so an event is sent at most once:
 * one row per workspace, lead and event name, claimed before sending, and retried only when
 * Meta certainly did not accept it. An unclear outcome is marked Unknown and never resent.
 *
 * Only the click ID and the WhatsApp Business Account ID leave the system.
 */
import type { PrismaClient } from '@prisma/client';
import { MetaGraphError, type MetaGraphClient } from '../../common/services/metaGraphClient';
import { decryptSecret } from '../../common/utils/crypto';
import { getEnv, type AppEnv } from '../../config/env';
import { createLogger } from '../../config/logger';
import { normalizeLeadPhoneE164 } from '../leads/sharedLead.utils';

export type ConversionEventName = 'QualifiedLead' | 'LeadSubmitted';

/** Meta rejects events older than this. */
const MAX_EVENT_AGE_MS = 7 * 86_400_000;
const MAX_ATTEMPTS = 5;
const STALE_CLAIM_MS = 10 * 60_000;
const BATCH = 25;
const RATE_LIMIT_CODES = new Set([4, 17, 32, 613, 80004, 80008]);
/** The request never reached Meta. */
const NOT_SENT_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT']);

const warn = (details: object, message: string) => createLogger(getEnv()).warn(details, message);

export async function recordAdClick(
  prisma: PrismaClient,
  click: {
    customerId: string;
    leadId: string;
    channelAccountId: string;
    ctwaClid: string;
    adId?: string | null;
    sourceType?: string | null;
    clickedAt: Date;
  }
): Promise<boolean> {
  try {
    // A repeated webhook for the same click changes nothing
    await prisma.adClick?.createMany({
      data: [
        {
          ...click,
          ctwaClid: click.ctwaClid.slice(0, 512),
          adId: click.adId?.slice(0, 128) ?? null,
          sourceType: click.sourceType?.slice(0, 32) ?? null,
        },
      ],
      skipDuplicates: true,
    });
    return true;
  } catch (err) {
    warn({ err, customerId: click.customerId }, 'Could not record ad click');
    return false;
  }
}

async function sharingEnabled(prisma: PrismaClient, customerId: string): Promise<boolean> {
  const ws = await prisma.metaAdsWorkspace.findUnique({ where: { customerId } });
  return Boolean(ws?.conversionFeedback && ws.conversionSharingAcceptedAt);
}

/** Opted out on the lead, any contact or any WhatsApp chat for the same number. */
async function isOptedOut(
  prisma: PrismaClient,
  customerId: string,
  lead: { id: string; phone: string; consentStatus: string }
): Promise<boolean> {
  if (lead.consentStatus === 'Opted_Out') return true;
  // Last digits, as the STOP handler matches, so a differently formatted number still counts
  const tail = lead.phone.replace(/\D/g, '').slice(-9);
  const contact = await prisma.contact.findFirst({
    where: {
      customerId,
      consentStatus: 'Opted_Out',
      OR: [{ leadId: lead.id }, ...(tail ? [{ phone: { contains: tail } }] : [])],
    },
    select: { id: true },
  });
  if (contact) return true;
  const chat = await prisma.conversation.findFirst({
    where: {
      customerId,
      optedOut: true,
      OR: [{ leadId: lead.id }, ...(tail ? [{ externalContactId: { contains: tail } }] : [])],
    },
    select: { id: true },
  });
  return Boolean(chat);
}

/**
 * Queues one event, credited to the latest click before it. Never throws: saving a lead or
 * booking must not fail because of ad reporting.
 */
export async function queueConversion(
  prisma: PrismaClient,
  input: { customerId: string; leadIds: string[]; eventName: ConversionEventName; eventTime: Date },
  maxClickAgeDays?: number
): Promise<void> {
  const { customerId, leadIds, eventName, eventTime } = input;
  try {
    if (!prisma.adClick || leadIds.length === 0) return;
    const maxAge = maxClickAgeDays ?? getEnv().CAPI_CLICK_MAX_AGE_DAYS;
    const click = await prisma.adClick.findFirst({
      where: {
        customerId,
        leadId: { in: leadIds },
        clickedAt: {
          lte: eventTime,
          gte: new Date(eventTime.getTime() - maxAge * 86_400_000),
        },
      },
      orderBy: { clickedAt: 'desc' },
    });
    if (!click || !(await sharingEnabled(prisma, customerId))) return;
    const lead = await prisma.lead.findFirst({
      where: { id: click.leadId, customerId, deletedAt: null },
      select: { id: true, phone: true, consentStatus: true },
    });
    if (!lead || (await isOptedOut(prisma, customerId, lead))) return;
    await prisma.conversionEvent.createMany({
      data: [{ customerId, leadId: lead.id, adClickId: click.id, eventName, eventTime }],
      skipDuplicates: true,
    });
  } catch (err) {
    warn({ err, customerId, eventName }, 'Could not queue conversion event');
  }
}

export async function queueBookingConversion(
  prisma: PrismaClient,
  appointment: { customerId: string; contactId: string | null; phone: string; createdAt: Date }
): Promise<void> {
  const { customerId } = appointment;
  try {
    if (!prisma.adClick) return;
    const phone = normalizeLeadPhoneE164(appointment.phone);
    const contact = appointment.contactId
      ? await prisma.contact.findFirst({
          where: { id: appointment.contactId, customerId },
          select: { leadId: true },
        })
      : null;
    const byPhone = phone
      ? await prisma.lead.findMany({
          where: { customerId, deletedAt: null, OR: [{ phoneNormalized: phone }, { phone }] },
          select: { id: true },
        })
      : [];
    await queueConversion(prisma, {
      customerId,
      leadIds: [...new Set([...(contact?.leadId ? [contact.leadId] : []), ...byPhone.map((l) => l.id)])],
      eventName: 'LeadSubmitted',
      eventTime: appointment.createdAt,
    });
  } catch (err) {
    warn({ err, customerId }, 'Could not queue booking conversion');
  }
}

/** Keeps clicks and already-queued events with the surviving lead of a merge. */
export async function moveConversionsOnLeadMerge(
  tx: PrismaClient,
  sourceLeadId: string,
  targetLeadId: string
): Promise<void> {
  if (!tx.adClick) return;
  await tx.adClick.updateMany({ where: { leadId: sourceLeadId }, data: { leadId: targetLeadId } });
  const taken = await tx.conversionEvent.findMany({
    where: { leadId: targetLeadId },
    select: { eventName: true },
  });
  await tx.conversionEvent.updateMany({
    where: { leadId: sourceLeadId, eventName: { notIn: taken.map((e) => e.eventName) } },
    data: { leadId: targetLeadId },
  });
}

/** Ad clicks carry an ad ID only; this fills in the campaign so reports include them. */
export async function resolveClickCampaigns(
  prisma: PrismaClient,
  metaClient: MetaGraphClient,
  customerId: string,
  accessToken: string
): Promise<void> {
  if (!prisma.adClick) return;
  try {
    const pending = await prisma.adClick.findMany({
      where: {
        customerId,
        campaignId: null,
        adId: { not: null },
        AND: [
          { OR: [{ sourceType: null }, { sourceType: 'ad' }] },
          { OR: [{ campaignCheckedAt: null }, { campaignCheckedAt: { lt: new Date(Date.now() - 86_400_000) } }] },
        ],
      },
      select: { adId: true },
      distinct: ['adId'],
      take: 50,
    });
    for (const { adId } of pending) {
      const campaignId = await metaClient
        .getAdCampaignId({ adId: adId!, accessToken })
        .catch(() => null);
      await prisma.adClick.updateMany({
        where: { customerId, adId },
        data: { campaignId, campaignCheckedAt: new Date() },
      });
      if (!campaignId) continue;
      await prisma.lead.updateMany({
        where: { customerId, externalAdId: adId, externalCampaignId: null },
        data: { externalCampaignId: campaignId },
      });
    }
  } catch (err) {
    warn({ err, customerId }, 'Could not resolve ad campaigns');
  }
}

/** Counts per status, and the events the admin should know about. */
export async function listConversionEvents(prisma: PrismaClient, customerId: string) {
  const [grouped, problems] = await Promise.all([
    prisma.conversionEvent.groupBy({ by: ['status'], where: { customerId }, _count: { _all: true } }),
    prisma.conversionEvent.findMany({
      where: { customerId, status: { in: ['Failed', 'Unknown'] } },
      orderBy: { updatedAt: 'desc' },
      take: 50,
      select: {
        id: true,
        eventName: true,
        status: true,
        eventTime: true,
        lastError: true,
        lead: { select: { name: true } },
      },
    }),
  ]);
  return {
    counts: Object.fromEntries(grouped.map((g) => [g.status, g._count._all])),
    problems: problems.map(({ lead, ...event }) => ({ ...event, leadName: lead.name })),
  };
}

export class ConversionSender {
  constructor(
    private readonly getPrisma: () => PrismaClient,
    private readonly env: AppEnv,
    private readonly metaClient: MetaGraphClient
  ) {}

  async processDue(now = new Date()): Promise<void> {
    const prisma = this.getPrisma();
    // A process that stopped mid-send leaves no way to know whether Meta got the event
    await prisma.conversionEvent.updateMany({
      where: { status: 'Sending', claimedAt: { lt: new Date(now.getTime() - STALE_CLAIM_MS) } },
      data: { status: 'Unknown', lastError: 'Interrupted while sending. Not resent.' },
    });
    const due = await prisma.conversionEvent.findMany({
      where: { status: 'Pending', nextAttemptAt: { lte: now } },
      orderBy: { nextAttemptAt: 'asc' },
      take: BATCH,
      select: { id: true },
    });
    for (const { id } of due) {
      const claimed = await prisma.conversionEvent.updateMany({
        where: { id, status: 'Pending' },
        data: { status: 'Sending', claimedAt: new Date(), attempts: { increment: 1 } },
      });
      if (claimed.count !== 1) continue;
      await this.sendOne(id, now).catch((err) => warn({ err, id }, 'Conversion event error'));
    }
  }

  private async sendOne(id: string, now: Date): Promise<void> {
    const prisma = this.getPrisma();
    const event = await prisma.conversionEvent.findUniqueOrThrow({
      where: { id },
      include: { adClick: true, lead: true },
    });
    const finish = (status: 'Sent' | 'Failed' | 'Unknown' | 'Skipped' | 'Pending', data: object = {}) =>
      prisma.conversionEvent.update({ where: { id }, data: { status, ...data } });
    const note = (message: string) => ({ lastError: message.slice(0, 500) });

    let datasetId: string;
    let wabaId: string;
    let token: string;
    try {
      // Checked again here: the switch or the opt-out may have changed since queuing
      if (!(await sharingEnabled(prisma, event.customerId))) {
        await finish('Skipped', note('Conversion sharing is switched off'));
        return;
      }
      if (event.lead.deletedAt || (await isOptedOut(prisma, event.customerId, event.lead))) {
        await finish('Skipped', note('The lead opted out or was removed'));
        return;
      }
      if (now.getTime() - event.eventTime.getTime() >= MAX_EVENT_AGE_MS) {
        await finish('Failed', note('Not sent: Meta accepts events up to 7 days old'));
        return;
      }
      const account = event.adClick.channelAccountId
        ? await prisma.channelAccount.findFirst({
            where: { id: event.adClick.channelAccountId, customerId: event.customerId },
          })
        : null;
      if (!account?.wabaId || !account.accessTokenEncrypted) {
        await finish('Failed', note('The WhatsApp number that received the click is no longer connected'));
        return;
      }
      wabaId = account.wabaId;
      token = decryptSecret(account.accessTokenEncrypted, this.env);
      datasetId = account.capiDatasetId ?? '';
      if (!datasetId) {
        datasetId = await this.metaClient.getOrCreateDataset({ wabaId, accessToken: token });
        await prisma.channelAccount.update({ where: { id: account.id }, data: { capiDatasetId: datasetId } });
      }
    } catch (err) {
      // No event has been sent yet, so trying again is safe
      await this.retryOrFail(event.attempts, err, finish);
      return;
    }

    try {
      const result = await this.metaClient.sendBusinessMessagingEvent({
        datasetId,
        accessToken: token,
        eventName: event.eventName,
        eventTime: Math.floor(event.eventTime.getTime() / 1000),
        eventId: event.id,
        wabaId,
        ctwaClid: event.adClick.ctwaClid,
      });
      if (result.events_received === 1) {
        await finish('Sent', { sentAt: new Date(), fbtraceId: result.fbtrace_id ?? null, lastError: null });
      } else {
        await finish('Unknown', note('Meta did not confirm the event. Not resent.'));
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Send failed';
      const code = (err as { cause?: { code?: string } }).cause?.code;
      const rateLimited =
        err instanceof MetaGraphError && (err.statusCode === 429 || RATE_LIMIT_CODES.has(err.metaCode ?? -1));
      if (rateLimited || (code && NOT_SENT_CODES.has(code))) {
        await this.retryOrFail(event.attempts, err, finish);
      } else if (
        err instanceof MetaGraphError &&
        err.statusCode >= 400 &&
        err.statusCode < 500 &&
        // Codes 1 and 2 are Meta-side faults where the outcome is unclear
        err.metaCode !== 1 &&
        err.metaCode !== 2
      ) {
        await finish('Failed', note(message));
      } else {
        await finish('Unknown', note(`${message}. Not resent, as Meta may have received it.`));
      }
    }
  }

  private async retryOrFail(
    attempts: number,
    err: unknown,
    finish: (status: 'Failed' | 'Pending', data: object) => Promise<unknown>
  ): Promise<void> {
    const lastError = (err instanceof Error ? err.message : 'Send failed').slice(0, 500);
    if (attempts >= MAX_ATTEMPTS) {
      await finish('Failed', { lastError });
      return;
    }
    // 2, 8, 32 and 128 minutes
    await finish('Pending', { lastError, nextAttemptAt: new Date(Date.now() + 2 * 4 ** (attempts - 1) * 60_000) });
  }
}
