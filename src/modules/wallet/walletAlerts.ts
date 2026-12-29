/**
 * WL-5: low-balance alerts, and pausing campaigns the balance cannot pay for.
 *
 * "Balance" is what can be spent: the wallet balance less money held for sent messages.
 */
import type { PricingCategory, Prisma, PrismaClient } from '@prisma/client';
import type { Mailer } from '../../common/services/mailer';
import { getEnv } from '../../config/env';
import { createLogger } from '../../config/logger';
import { realtimeEmitter } from '../../realtime/socket';
import { currencyOf, resolveRate } from '../rates/rateCard';
import { formatMoney } from '../../common/constants/currency';
import { queueWhatsAppAlert } from '../notifications/whatsappAlerts';

export const WALLET_PAUSE_REASON = 'INSUFFICIENT_BALANCE';
export const WALLET_PAUSE_MESSAGE =
  'Paused: the wallet balance cannot pay for the next message. Recharge, then resume the campaign.';

const MAX_EMAIL_ATTEMPTS = 5;
const STALE_CLAIM_MS = 10 * 60_000;

const warn = (details: object, message: string) => createLogger(getEnv()).warn(details, message);

/** The stats keys that describe a pause. Rewriting a campaign's counts must not drop them. */
export function pauseFields(stats: unknown): Record<string, string> {
  const source = (stats ?? {}) as Record<string, unknown>;
  const kept: Record<string, string> = {};
  for (const key of ['pauseReason', 'pauseMessage', 'pausedFrom']) {
    if (typeof source[key] === 'string') kept[key] = source[key] as string;
  }
  return kept;
}

/**
 * Whether the balance can pay for one message of this category. Priced as the debit prices it.
 * Null means it can, or that there is nothing to compare.
 */
export async function findShortfall(
  prisma: PrismaClient,
  customerId: string,
  category: PricingCategory
): Promise<{ price: number; available: number } | null> {
  const price = (await resolveRate(prisma, { category, customerId }))?.price ?? 0;
  if (!(price > 0)) return null;
  const customer = await prisma.customer?.findUnique({
    where: { id: customerId },
    select: { walletBalance: true, reservedBalance: true },
  });
  if (customer?.walletBalance === undefined) return null;
  const available = Number(
    (Number(customer.walletBalance) - Number(customer.reservedBalance ?? 0)).toFixed(4)
  );
  return available < price ? { price, available } : null;
}

/** Pauses one Running or Scheduled campaign. Its recipients stay as they are. */
export async function pauseForBalance(
  prisma: PrismaClient,
  campaign: { id: string; customerId: string; stats?: unknown },
  from: 'Running' | 'Scheduled'
): Promise<boolean> {
  const stats = {
    ...((campaign.stats as Record<string, unknown> | null) ?? {}),
    pauseReason: WALLET_PAUSE_REASON,
    pauseMessage: WALLET_PAUSE_MESSAGE,
    pausedFrom: from,
  };
  const paused = await prisma.campaign.updateMany({
    where: { id: campaign.id, status: from },
    data: { status: 'Paused', stats: stats as Prisma.InputJsonValue },
  });
  if (paused.count === 0) return false;
  realtimeEmitter.emitToTenant(campaign.customerId, 'campaign:updated', {
    id: campaign.id,
    customerId: campaign.customerId,
    status: 'Paused',
    stats,
  });
  return true;
}

/** Pauses every Running or Scheduled WhatsApp campaign that cannot afford its next message. */
export async function pauseUnaffordableCampaigns(
  prisma: PrismaClient,
  customerId: string
): Promise<number> {
  if (typeof prisma.campaign?.findMany !== 'function') return 0;
  const campaigns = await prisma.campaign.findMany({
    where: {
      customerId,
      deletedAt: null,
      channel: 'WhatsApp',
      status: { in: ['Running', 'Scheduled'] },
      recipients: { some: { status: 'Pending' } },
    },
    select: {
      id: true,
      customerId: true,
      status: true,
      stats: true,
      template: { select: { category: true } },
    },
  });
  let paused = 0;
  for (const campaign of campaigns) {
    const category = campaign.template?.category ?? 'Marketing';
    if (!(await findShortfall(prisma, customerId, category))) continue;
    const from = campaign.status === 'Scheduled' ? 'Scheduled' : 'Running';
    if (await pauseForBalance(prisma, campaign, from)) paused += 1;
  }
  return paused;
}

/**
 * Arms the next alert once the balance is back at or above the threshold, or the threshold is
 * removed. Called only when money is added or the threshold changes.
 */
export async function rearmLowBalanceAlert(
  db: Prisma.TransactionClient,
  customerId: string
): Promise<void> {
  if (typeof db.$executeRaw !== 'function') return;
  await db.$executeRaw`
    UPDATE "Customer" SET "lowBalanceAlertedAt" = NULL
    WHERE "id" = ${customerId}::uuid
      AND ("lowBalanceThreshold" IS NULL
        OR "walletBalance" - "reservedBalance" >= "lowBalanceThreshold")`;
}

export class WalletAlertService {
  constructor(
    private readonly getPrisma: () => PrismaClient,
    private readonly mailer: Mailer | null
  ) {}

  async runSweep(now = new Date()): Promise<void> {
    await this.raiseAlerts(now);
    await this.pauseScheduled();
    await this.sendEmails(now);
  }

  /** One in-app notification per drop below the threshold, claimed so two sweeps make one. */
  async raiseAlerts(now = new Date()): Promise<number> {
    const prisma = this.getPrisma();
    return prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<
        Array<{ id: string; currency: string; balance: unknown; threshold: unknown }>
      >`
        UPDATE "Customer" SET "lowBalanceAlertedAt" = ${now}
        WHERE "deletedAt" IS NULL
          AND "lowBalanceThreshold" IS NOT NULL
          AND "lowBalanceAlertedAt" IS NULL
          AND "walletBalance" - "reservedBalance" < "lowBalanceThreshold"
        RETURNING "id", "currency", "walletBalance" - "reservedBalance" AS "balance",
          "lowBalanceThreshold" AS "threshold"`;
      for (const row of rows) {
        const balance = Number(row.balance);
        const threshold = Number(row.threshold);
        await tx.notification.create({
          data: {
            customerId: row.id,
            userId: null,
            targetRole: 'CUSTOMER_ADMIN',
            type: 'WALLET_LOW_BALANCE',
            title: 'Wallet balance is low',
            message: `Your available balance is ${formatMoney(balance, row.currency)}, below your alert level of ${formatMoney(threshold, row.currency)}. Recharge to keep messages sending.`,
            route: '/wallet',
          },
        });
        const alert = await tx.walletAlert.create({
          data: {
            customerId: row.id,
            balance: balance.toFixed(4),
            threshold: threshold.toFixed(4),
            // With no mail server the email is dropped, not queued to arrive stale later.
            emailStatus: this.mailer ? 'Pending' : 'Off',
            emailNextAttemptAt: this.mailer ? now : null,
          },
        });
        await queueWhatsAppAlert(tx, getEnv(), {
          customerId: row.id,
          event: 'LOW_BALANCE',
          dedupeKey: `low:${alert.id}`,
          values: [formatMoney(balance, row.currency), formatMoney(threshold, row.currency)],
        });
      }
      return rows.length;
    });
  }

  /** Scheduled campaigns are paused as soon as a shortfall is found, not when they fall due. */
  private async pauseScheduled(): Promise<void> {
    const prisma = this.getPrisma();
    const owners = await prisma.campaign.findMany({
      where: { status: 'Scheduled', channel: 'WhatsApp', deletedAt: null },
      select: { customerId: true },
      distinct: ['customerId'],
    });
    for (const { customerId } of owners) {
      await pauseUnaffordableCampaigns(prisma, customerId).catch((err) =>
        warn({ err, customerId }, 'Could not pause unaffordable campaigns')
      );
    }
  }

  async sendEmails(now = new Date()): Promise<void> {
    if (!this.mailer) return;
    const prisma = this.getPrisma();
    // A process that stopped mid-send may or may not have sent it, so it is not sent again.
    await prisma.walletAlert.updateMany({
      where: {
        emailStatus: 'Sending',
        emailClaimedAt: { lt: new Date(now.getTime() - STALE_CLAIM_MS) },
      },
      data: { emailStatus: 'Failed', emailError: 'Interrupted while sending. Not resent.' },
    });
    const due = await prisma.walletAlert.findMany({
      where: { emailStatus: 'Pending', emailNextAttemptAt: { lte: now } },
      orderBy: { emailNextAttemptAt: 'asc' },
      take: 25,
    });
    for (const alert of due) {
      const claimed = await prisma.walletAlert.updateMany({
        where: { id: alert.id, emailStatus: 'Pending' },
        data: { emailStatus: 'Sending', emailClaimedAt: now, emailAttempts: { increment: 1 } },
      });
      if (claimed.count !== 1) continue;
      const finish = (data: Prisma.WalletAlertUpdateInput) =>
        prisma.walletAlert.update({ where: { id: alert.id }, data });
      try {
        const currency = await currencyOf(prisma, alert.customerId);
        const admins = await prisma.user.findMany({
          where: {
            customerId: alert.customerId,
            status: 'Active',
            deletedAt: null,
            role: { code: { in: ['CUSTOMER_ADMIN', 'ADMIN'] } },
          },
          select: { email: true },
        });
        if (admins.length === 0) {
          await finish({ emailStatus: 'Failed', emailError: 'No active workspace admin' });
          continue;
        }
        await this.mailer.send({
          to: admins.map((a) => a.email),
          subject: 'Wallet balance is low',
          text: `Your available wallet balance is ${formatMoney(Number(alert.balance), currency)}, below your alert level of ${formatMoney(Number(alert.threshold), currency)}.\n\nRecharge your wallet to keep messages sending. Campaigns that cannot be paid for are paused.`,
        });
        await finish({ emailStatus: 'Sent', emailSentAt: new Date(), emailError: null });
      } catch (err) {
        const attempts = alert.emailAttempts + 1;
        const emailError = (err instanceof Error ? err.message : 'Send failed').slice(0, 500);
        await finish(
          attempts >= MAX_EMAIL_ATTEMPTS
            ? { emailStatus: 'Failed', emailError }
            : {
                emailStatus: 'Pending',
                emailError,
                // 2, 8, 32 and 128 minutes
                emailNextAttemptAt: new Date(now.getTime() + 2 * 4 ** (attempts - 1) * 60_000),
              }
        );
        warn({ err, alertId: alert.id }, 'Low-balance email failed');
      }
    }
  }
}
