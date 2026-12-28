/**
 * INT-4: tells the client's software how a message about one of its records went, and when the
 * customer answers Confirm or Reschedule. Off until a URL is saved. It only notifies: nothing in
 * the CRM is changed, and no phone number, name or message text is sent.
 */
import type { Prisma, PrismaClient } from '@prisma/client';
import { decryptSecret } from '../../common/utils/crypto';
import { buildSignatureHeaders } from '../../common/utils/requestSignature';
import {
  parsePublicUrl,
  safePublicRequest,
  type HostLookup,
  type PageTransport,
} from '../../common/utils/safePublicFetch';
import { BadRequestError } from '../../common/errors/AppError';
import type { AppEnv } from '../../config/env';
import type { WriteBackJobData } from '../../queues';

/** Marks the one integration row that holds the URL; it is not a software connection. */
export const WRITE_BACK_CATEGORY = 'write-back';

export interface RecordLink {
  appointmentId?: string;
  invoiceId?: string;
}

/** Only a whole-message answer counts. */
export function replyAction(...texts: Array<string | undefined>): 'confirm' | 'reschedule' | null {
  for (const text of texts) {
    const value = (text ?? '').trim().replace(/[.!]+$/, '');
    if (/^(yes,? )?confirm(ed)?( appointment)?$/i.test(value)) return 'confirm';
    if (/^re-?schedule( appointment)?$/i.test(value)) return 'reschedule';
  }
  return null;
}

export function checkWriteBackUrl(raw: string): string {
  try {
    const url = parsePublicUrl(raw);
    if (url.protocol !== 'https:' || url.toString().length > 255) throw new Error('not allowed');
    return url.toString();
  } catch {
    throw new BadRequestError('Enter a public https:// address (up to 255 characters)');
  }
}

const findRow = (prisma: PrismaClient, customerId: string) =>
  prisma.externalIntegration?.findFirst({
    where: { customerId, category: WRITE_BACK_CATEGORY, deletedAt: null },
    select: { id: true, syncPreferences: true },
  });

async function savedUrl(prisma: PrismaClient, customerId: string): Promise<string | null> {
  const row = await findRow(prisma, customerId);
  return (row?.syncPreferences as { writeBackUrl?: string } | null)?.writeBackUrl || null;
}

/** The newest live key that has a signing secret signs every call. */
const signingKey = (prisma: PrismaClient, customerId: string) =>
  prisma.workspaceApiKey.findFirst({
    where: { customerId, revokedAt: null, signingSecretEncrypted: { not: null } },
    orderBy: { createdAt: 'desc' },
    select: { name: true, keyPrefix: true, signingSecretEncrypted: true },
  });

export async function getWriteBackSettings(prisma: PrismaClient, customerId: string) {
  const [url, key] = await Promise.all([
    savedUrl(prisma, customerId),
    signingKey(prisma, customerId),
  ]);
  return { url, signingKey: key ? { name: key.name, keyPrefix: key.keyPrefix } : null };
}

/** An empty URL switches write-back off. */
export async function saveWriteBackUrl(prisma: PrismaClient, customerId: string, raw: string) {
  const url = raw.trim() ? checkWriteBackUrl(raw) : null;
  const row = await findRow(prisma, customerId);
  const data = {
    apiEndpoint: url ?? 'https://disabled.invalid',
    enabled: Boolean(url),
    syncPreferences: (url ? { writeBackUrl: url } : {}) as Prisma.InputJsonValue,
  };
  if (row) {
    await prisma.externalIntegration.update({ where: { id: row.id }, data });
  } else if (url) {
    await prisma.externalIntegration.create({
      data: {
        ...data,
        customerId,
        // This name is already left out of the contact source filters.
        softwareName: 'External Software',
        category: WRITE_BACK_CATEGORY,
        authType: 'hmac',
      },
    });
  }
  return getWriteBackSettings(prisma, customerId);
}

export interface WriteBackOptions {
  getPrisma: () => PrismaClient;
  enqueue: (job: WriteBackJobData) => Promise<unknown>;
}

/** Called after the CRM has saved something. None of these ever throws. */
export class WriteBack {
  constructor(private readonly options: WriteBackOptions) {}

  /** Remembers which record a sent message was about, so later news can name it. */
  async link(customerId: string, messageId: string, record: RecordLink): Promise<void> {
    try {
      if (!record.appointmentId && !record.invoiceId) return;
      const prisma = this.options.getPrisma();
      if (!(await savedUrl(prisma, customerId))) return;
      const message = await prisma.message.findFirst({
        where: { id: messageId, customerId },
        select: { metadata: true },
      });
      if (!message) return;
      await prisma.message.update({
        where: { id: messageId },
        data: {
          metadata: {
            ...((message.metadata as Record<string, unknown> | null) ?? {}),
            record: {
              ...(record.appointmentId ? { appointmentId: record.appointmentId } : {}),
              ...(record.invoiceId ? { invoiceId: record.invoiceId } : {}),
            },
          },
        },
      });
    } catch {
      // the message was sent; losing the link only means no news about it
    }
  }

  async status(customerId: string, externalMessageId: string, status: string): Promise<void> {
    if (status !== 'delivered' && status !== 'read' && status !== 'failed') return;
    await this.emit(customerId, externalMessageId, `message.${status}`, (id) => `wb_${id}_${status}`);
  }

  async reply(
    customerId: string,
    repliedToExternalId: string,
    action: 'confirm' | 'reschedule',
    replyId: string
  ): Promise<void> {
    await this.emit(customerId, repliedToExternalId, `reply.${action}`, () => `wb_${replyId}_${action}`);
  }

  private async emit(
    customerId: string,
    externalMessageId: string,
    type: string,
    eventId: (messageId: string) => string
  ): Promise<void> {
    try {
      const prisma = this.options.getPrisma();
      if (!(await savedUrl(prisma, customerId))) return;
      const message = await prisma.message.findFirst({
        where: { customerId, externalMessageId },
        select: { id: true, metadata: true },
      });
      const record = (message?.metadata as { record?: RecordLink } | null)?.record;
      if (!message || !record) return;

      // Only records the client's software knows by its own ID can be reported.
      const appointment = record.appointmentId
        ? await prisma.appointment.findFirst({
            where: { id: record.appointmentId, customerId },
            select: { externalAppointmentId: true, bookingId: true },
          })
        : null;
      const invoice = record.invoiceId
        ? await prisma.paymentInvoice.findFirst({
            where: { id: record.invoiceId, customerId },
            select: { externalId: true },
          })
        : null;
      const appointmentId = appointment?.externalAppointmentId ?? appointment?.bookingId ?? null;
      const invoiceId = invoice?.externalId ?? null;
      if (!appointmentId && !invoiceId) return;

      await this.options.enqueue({
        customerId,
        eventId: eventId(message.id),
        type,
        messageId: message.id,
        appointmentId,
        invoiceId,
        occurredAt: new Date().toISOString(),
      });
    } catch {
      // write-back must never affect the webhook, the inbox or campaigns
    }
  }
}

/** One attempt. Throws only when trying again may help. */
export async function deliverWriteBack(
  job: WriteBackJobData,
  deps: {
    prisma: PrismaClient;
    env: AppEnv;
    logger: { info: (obj: object, msg: string) => void };
    transport?: PageTransport;
    lookup?: HostLookup;
  }
): Promise<void> {
  const url = await savedUrl(deps.prisma, job.customerId);
  const key = url ? await signingKey(deps.prisma, job.customerId) : null;
  // No URL or no secret means nothing is sent.
  if (!url || !key?.signingSecretEncrypted) return;

  const { customerId: _customerId, ...event } = job;
  const body = JSON.stringify(event);
  const signed = buildSignatureHeaders(decryptSecret(key.signingSecretEncrypted, deps.env), body);
  const target = parsePublicUrl(url);
  if (target.protocol !== 'https:') return;

  let status = 0;
  try {
    ({ status } = await safePublicRequest(url, {
      method: 'POST',
      body,
      headers: {
        'Content-Type': 'application/json',
        'X-WCRM-Timestamp': signed.timestamp,
        'X-WCRM-Signature': signed.signature,
        'X-WCRM-Event-Id': job.eventId,
      },
      timeoutMs: 8000,
      transport: deps.transport,
      lookup: deps.lookup,
    }));
  } catch {
    // no answer, or an address that is not allowed
  }
  // The host only: a path or query may carry the client's token.
  deps.logger.info({ eventId: job.eventId, host: target.hostname, status }, 'Write-back attempt');
  if (status === 0 || status === 408 || status === 429 || status >= 500) {
    throw new Error('Write-back attempt failed');
  }
}
