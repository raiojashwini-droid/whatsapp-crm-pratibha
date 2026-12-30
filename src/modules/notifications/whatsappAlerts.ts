/**
 * Alerts from the platform to a customer, sent from the platform's own WhatsApp number with an
 * approved template. Not billed to any wallet.
 */
import type { Prisma, PrismaClient } from '@prisma/client';
import { MetaGraphClient, MetaGraphError } from '../../common/services/metaGraphClient';
import type { AppEnv } from '../../config/env';
import { createLogger } from '../../config/logger';

export type WhatsAppAlertEvent = 'LOW_BALANCE' | 'PAYMENT_SUCCESS' | 'PAYMENT_FAILED';

const MAX_ATTEMPTS = 5;
const STALE_CLAIM_MS = 10 * 60_000;

export function templateFor(env: AppEnv, event: WhatsAppAlertEvent): string | null {
  const name = {
    LOW_BALANCE: env.WHATSAPP_TEMPLATE_LOW_BALANCE,
    PAYMENT_SUCCESS: env.WHATSAPP_TEMPLATE_PAYMENT_SUCCESS,
    PAYMENT_FAILED: env.WHATSAPP_TEMPLATE_PAYMENT_FAILED,
  }[event];
  return env.PLATFORM_WHATSAPP_PHONE_NUMBER_ID && env.PLATFORM_WHATSAPP_ACCESS_TOKEN && name ? name : null;
}

/**
 * Queues one alert inside the caller's transaction. The template's body variables are the company
 * name followed by `values`. When the event is not configured it is recorded as Off, never sent late.
 */
export async function queueWhatsAppAlert(
  tx: Prisma.TransactionClient,
  env: AppEnv,
  alert: { customerId: string; event: WhatsAppAlertEvent; dedupeKey: string; values: string[] }
): Promise<void> {
  if (!tx.whatsAppAlert) return;
  const on = templateFor(env, alert.event) !== null;
  await tx.whatsAppAlert.createMany({
    data: [
      {
        customerId: alert.customerId,
        event: alert.event,
        dedupeKey: alert.dedupeKey,
        parameters: alert.values,
        status: on ? 'Pending' : 'Off',
        nextAttemptAt: on ? new Date() : null,
      },
    ],
    skipDuplicates: true,
  });
}

export class WhatsAppAlertService {
  constructor(
    private readonly getPrisma: () => PrismaClient,
    private readonly env: AppEnv,
    private readonly meta: Pick<MetaGraphClient, 'sendWhatsAppMessage'> = new MetaGraphClient(env)
  ) {}

  async sendPending(now = new Date()): Promise<void> {
    const prisma = this.getPrisma();
    // A process that stopped mid-send may or may not have sent it, so it is not sent again.
    await prisma.whatsAppAlert.updateMany({
      where: { status: 'Sending', claimedAt: { lt: new Date(now.getTime() - STALE_CLAIM_MS) } },
      data: { status: 'Failed', error: 'Interrupted while sending. Not resent.' },
    });
    const due = await prisma.whatsAppAlert.findMany({
      where: { status: 'Pending', nextAttemptAt: { lte: now } },
      orderBy: { nextAttemptAt: 'asc' },
      take: 25,
      include: { customer: { select: { companyName: true, whatsappNumber: true, phone: true } } },
    });
    for (const alert of due) {
      const template = templateFor(this.env, alert.event as WhatsAppAlertEvent);
      const claimed = await prisma.whatsAppAlert.updateMany({
        where: { id: alert.id, status: 'Pending' },
        data: template
          ? { status: 'Sending', claimedAt: now, attempts: { increment: 1 } }
          : { status: 'Off' },
      });
      if (claimed.count !== 1 || !template) continue;
      const finish = (data: Prisma.WhatsAppAlertUpdateInput) =>
        prisma.whatsAppAlert.update({ where: { id: alert.id }, data });
      try {
        const values = [alert.customer.companyName, ...(alert.parameters as string[])];
        const sent = await this.meta.sendWhatsAppMessage({
          type: 'template',
          phoneNumberId: this.env.PLATFORM_WHATSAPP_PHONE_NUMBER_ID!,
          accessToken: this.env.PLATFORM_WHATSAPP_ACCESS_TOKEN!,
          to: alert.customer.whatsappNumber || alert.customer.phone,
          templateName: template,
          templateLanguage: this.env.WHATSAPP_TEMPLATE_LANGUAGE,
          templateComponents: [{ type: 'body', parameters: values.map((text) => ({ type: 'text', text })) }],
        });
        await finish({ status: 'Sent', sentAt: new Date(), externalMessageId: sent.externalMessageId, error: null });
      } catch (err) {
        const attempts = alert.attempts + 1;
        const error = (err instanceof Error ? err.message : 'Send failed').slice(0, 500);
        // Only a reply saying "try later" is retried: after a timeout the message may have gone.
        const retry =
          err instanceof MetaGraphError &&
          (err.statusCode === 429 || err.statusCode >= 500) &&
          attempts < MAX_ATTEMPTS;
        await finish(
          retry
            ? { status: 'Pending', error, nextAttemptAt: new Date(now.getTime() + 2 * 4 ** (attempts - 1) * 60_000) }
            : { status: 'Failed', error }
        );
        createLogger(this.env).warn({ err, alertId: alert.id }, 'WhatsApp alert failed');
      }
    }
  }
}
