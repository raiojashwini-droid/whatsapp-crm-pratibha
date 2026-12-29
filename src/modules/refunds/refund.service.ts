import type { Prisma, PrismaClient, RefundItem } from '@prisma/client';
import { BadRequestError, ConflictError, NotFoundError } from '../../common/errors/AppError';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { createLogger } from '../../config/logger';
import { round2 } from '../invoices/gst';
import { TaxDocumentService } from '../invoices/taxDocument.service';
import { REFUND_PAYOUT_METHOD } from '../wallet/ledgerEntry';
import { rearmLowBalanceAlert } from '../wallet/walletAlerts';

export interface RefundActor {
  userId: string;
  ipAddress?: string;
  userAgent?: string;
}

export interface GatewayRefund {
  id?: string;
  payment_id?: string;
  amount?: number;
  notes?: unknown;
}

const RETRY_AFTER_MS = 60_000;
const MAX_ATTEMPTS = 20;
const UNSETTLED = ['Pending', 'Sent', 'Review'];

async function lockWallet(tx: Prisma.TransactionClient, customerId: string) {
  const rows = await tx.$queryRaw<Array<{ walletBalance: string; reservedBalance: string }>>`
    SELECT "walletBalance", "reservedBalance" FROM "Customer"
    WHERE "id" = ${customerId}::uuid AND "deletedAt" IS NULL FOR UPDATE
  `;
  if (!rows[0]) throw new NotFoundError('Customer workspace not found');
  return { balance: Number(rows[0].walletBalance), reserved: Number(rows[0].reservedBalance) };
}

/**
 * The Razorpay recharges money can still go back to, newest first. A payment already refunded or
 * disputed at the gateway outside this flow is left out.
 */
async function refundableSources(tx: Prisma.TransactionClient, customerId: string) {
  const [recharges, flagged] = await Promise.all([
    tx.walletTransaction.findMany({
      where: { customerId, type: 'Recharge', status: 'Success', paymentMethod: 'Razorpay' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      include: {
        rechargeOrder: { select: { amount: true } },
        refundItems: { where: { status: { not: 'Failed' } }, select: { walletAmount: true } },
      },
    }),
    tx.paymentFollowUp.findMany({
      where: { customerId, reason: { in: ['Refunded', 'Disputed'] } },
      select: { paymentReference: true },
    }),
  ]);
  const excluded = new Set(flagged.map((f) => f.paymentReference));
  return recharges.flatMap((row) => {
    const paymentId = row.gatewayReference?.replace(/:paid$/, '');
    if (!paymentId || excluded.has(paymentId)) return [];
    const credit = Number(row.amount);
    const used = round2(row.refundItems.reduce((sum, i) => sum + Number(i.walletAmount), 0));
    const left = round2(credit - used);
    if (left <= 0) return [];
    return [{ transactionId: row.id, paymentId, credit, used, left, paid: Number(row.rechargeOrder?.amount ?? credit) }];
  });
}

async function refundableAmount(tx: Prisma.TransactionClient, customerId: string) {
  const { balance, reserved } = await lockWallet(tx, customerId);
  const sources = await refundableSources(tx, customerId);
  const fromRecharges = sources.reduce((sum, s) => sum + s.left, 0);
  // Money held for messages in flight is not unused. Paise are rounded down.
  const unused = Math.floor(Math.max(0, balance - reserved) * 100 + 1e-6) / 100;
  return { amount: round2(Math.min(unused, fromRecharges)), sources, balance };
}

const itemView = (i: RefundItem) => ({
  ...i,
  walletAmount: Number(i.walletAmount),
  gatewayAmount: Number(i.gatewayAmount),
});

export class RefundService {
  constructor(
    private readonly getPrisma: () => PrismaClient = getPrismaClient,
    private readonly env: AppEnv = getEnv(),
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  private async requests(where: Prisma.RefundRequestWhereInput) {
    const rows = await this.getPrisma().refundRequest.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: { items: true, customer: { select: { companyName: true } } },
    });
    return rows.map((r) => ({ ...r, amount: Number(r.amount), items: r.items.map(itemView) }));
  }

  async overview(customerId: string) {
    const [{ amount }, requests] = await Promise.all([
      this.getPrisma().$transaction((tx) => refundableAmount(tx, customerId)),
      this.requests({ customerId }),
    ]);
    return { refundable: amount, requests };
  }

  list() {
    return this.requests({});
  }

  async request(customerId: string, dto: { amount: number; reason?: string }, actor: RefundActor) {
    const amount = round2(dto.amount);
    return this.getPrisma().$transaction(async (tx) => {
      const { amount: refundable } = await refundableAmount(tx, customerId);
      if (amount < 1 || amount > refundable) {
        throw new BadRequestError(`Refundable amount is ${refundable.toFixed(2)}; the minimum is 1.00`);
      }
      const open = await tx.refundRequest.findFirst({
        where: { customerId, status: { in: ['Requested', 'Processing'] } },
      });
      if (open) throw new ConflictError('A refund request is already open');
      const { currency } = await tx.customer.findUniqueOrThrow({ where: { id: customerId } });
      return tx.refundRequest.create({
        data: { customerId, amount: amount.toFixed(2), currency, reason: dto.reason, requestedByUserId: actor.userId },
      });
    });
  }

  async cancel(customerId: string, id: string) {
    const { count } = await this.getPrisma().refundRequest.updateMany({
      where: { id, customerId, status: 'Requested' },
      data: { status: 'Cancelled' },
    });
    if (!count) throw new ConflictError('Only a request still waiting for approval can be cancelled');
    return { cancelled: true };
  }

  async reject(id: string, note: string, actor: RefundActor) {
    const { count } = await this.getPrisma().refundRequest.updateMany({
      where: { id, status: 'Requested' },
      data: { status: 'Rejected', decisionNote: note, decidedByUserId: actor.userId, decidedAt: new Date() },
    });
    if (!count) throw new ConflictError('This request is no longer waiting for approval');
    return { rejected: true };
  }

  /** Debits the wallet and records what to send back, then asks the gateway. */
  async approve(id: string, actor: RefundActor) {
    if (!this.env.RAZORPAY_KEY_ID || !this.env.RAZORPAY_KEY_SECRET) {
      throw new BadRequestError('Razorpay keys are not configured');
    }
    const prisma = this.getPrisma();
    const found = await prisma.refundRequest.findUnique({ where: { id } });
    if (!found) throw new NotFoundError('Refund request not found');
    const customerId = found.customerId;

    const items = await prisma.$transaction(async (tx) => {
      const { amount: refundable, sources, balance } = await refundableAmount(tx, customerId);
      // Under the wallet lock, so two approvals cannot both pass.
      const claimed = await tx.refundRequest.updateMany({
        where: { id, status: 'Requested' },
        data: { status: 'Processing', decidedByUserId: actor.userId, decidedAt: new Date() },
      });
      if (!claimed.count) throw new ConflictError('This request is no longer waiting for approval');
      const amount = Number(found.amount);
      if (amount > refundable) {
        throw new BadRequestError(`Only ${refundable.toFixed(2)} is unused now; reject this request`);
      }

      let remaining = amount;
      let running = balance;
      const created: RefundItem[] = [];
      for (const source of sources) {
        if (remaining <= 0) break;
        const portion = round2(Math.min(remaining, source.left));
        // The share of what was paid (GST included), exact over several part refunds.
        const gatewayAmount = round2(
          round2((source.paid * (source.used + portion)) / source.credit) -
            round2((source.paid * source.used) / source.credit)
        );
        const item = await tx.refundItem.create({
          data: {
            refundRequestId: id,
            rechargeTransactionId: source.transactionId,
            paymentId: source.paymentId,
            walletAmount: portion.toFixed(2),
            gatewayAmount: gatewayAmount.toFixed(2),
          },
        });
        running = Number((running - portion).toFixed(4));
        await tx.walletTransaction.create({
          data: {
            customerId,
            actorUserId: actor.userId,
            type: 'Debit',
            entryType: 'Adjustment',
            amount: portion.toFixed(4),
            balanceAfter: running.toFixed(4),
            status: 'Success',
            paymentMethod: REFUND_PAYOUT_METHOD,
            gatewayReference: `refund_item_${item.id}`,
            note: `Refund to original payment ${source.paymentId}`,
          },
        });
        created.push(item);
        remaining = round2(remaining - portion);
      }
      await tx.customer.update({ where: { id: customerId }, data: { walletBalance: running.toFixed(4) } });
      await tx.auditLog.create({
        data: {
          customerId,
          actorUserId: actor.userId,
          action: 'WALLET_REFUND_APPROVE',
          resourceType: 'RefundRequest',
          resourceId: id,
          ipAddress: actor.ipAddress?.slice(0, 64),
          userAgent: actor.userAgent?.slice(0, 255),
          afterState: { amount },
        },
      });
      return created;
    });

    for (const item of items) await this.send(item.id);
    return (await this.requests({ id }))[0];
  }

  /**
   * Asks the gateway for one refund. The item id is the idempotency key, so asking again after a
   * lost reply cannot refund twice
   * (https://razorpay.com/docs/api/refunds/normal-refunds-idempotent).
   */
  private async send(itemId: string, now = new Date()) {
    const prisma = this.getPrisma();
    const claimed = await prisma.refundItem.updateMany({
      where: {
        id: itemId,
        status: 'Pending',
        OR: [{ attempts: 0 }, { updatedAt: { lte: new Date(now.getTime() - RETRY_AFTER_MS) } }],
      },
      data: { attempts: { increment: 1 } },
    });
    if (!claimed.count) return;
    const item = await prisma.refundItem.findUniqueOrThrow({ where: { id: itemId } });
    const auth = Buffer.from(`${this.env.RAZORPAY_KEY_ID}:${this.env.RAZORPAY_KEY_SECRET}`).toString('base64');

    let status = 0;
    let body: { id?: string; status?: string; error?: { description?: string } } = {};
    try {
      const res = await this.fetchImpl(
        `https://api.razorpay.com/v1/payments/${encodeURIComponent(item.paymentId)}/refund`,
        {
          method: 'POST',
          signal: AbortSignal.timeout(15000),
          headers: {
            Authorization: `Basic ${auth}`,
            'Content-Type': 'application/json',
            'X-Refund-Idempotency': item.id,
          },
          body: JSON.stringify({
            amount: Math.round(Number(item.gatewayAmount) * 100),
            notes: { refundItemId: item.id },
          }),
        }
      );
      status = res.status;
      body = (await res.json().catch(() => ({}))) as typeof body;
    } catch (err) {
      createLogger(this.env).warn({ err, itemId }, 'Refund request got no reply');
    }

    const error = body.error?.description?.slice(0, 255) ?? null;
    if (status >= 200 && status < 300 && body.id) {
      if (body.status === 'failed') return this.reverse(item.id, 'The gateway reported the refund as failed');
      await prisma.refundItem.updateMany({
        where: { id: item.id, status: 'Pending' },
        data: { status: 'Sent', gatewayRefundId: body.id, error: null },
      });
      if (body.status === 'processed') await this.succeed(item.id, body.id);
      return;
    }
    const refused = status >= 400 && status < 500 && status !== 409 && status !== 429;
    // A refusal of the first try means nothing was refunded. After an unanswered try it may not.
    if (refused && item.attempts === 1) return this.reverse(item.id, error ?? 'The gateway refused the refund');
    await prisma.refundItem.updateMany({
      where: { id: item.id, status: 'Pending' },
      data: {
        error: error ?? (status ? `Gateway replied ${status}` : 'No reply from the gateway'),
        ...(refused || item.attempts >= MAX_ATTEMPTS ? { status: 'Review' } : {}),
      },
    });
  }

  private async succeed(itemId: string, gatewayRefundId?: string) {
    const prisma = this.getPrisma();
    await prisma.refundItem.updateMany({
      where: { id: itemId, status: { in: UNSETTLED } },
      data: { status: 'Succeeded', error: null, ...(gatewayRefundId ? { gatewayRefundId } : {}) },
    });
    const item = await prisma.refundItem.findUniqueOrThrow({ where: { id: itemId } });
    await this.settleRequest(item.refundRequestId);
    await this.issueCreditNote(itemId).catch((err) =>
      createLogger(this.env).error({ err, itemId }, 'Credit note not issued')
    );
  }

  /** Puts the money of a refund that did not happen back in the wallet. Runs once per item. */
  private async reverse(itemId: string, error: string) {
    const prisma = this.getPrisma();
    const item = await prisma.refundItem.findUniqueOrThrow({
      where: { id: itemId },
      include: { request: true },
    });
    const { customerId } = item.request;
    await prisma.$transaction(async (tx) => {
      const { balance } = await lockWallet(tx, customerId);
      const claimed = await tx.refundItem.updateMany({
        where: { id: itemId, status: { in: UNSETTLED } },
        data: { status: 'Failed', error: error.slice(0, 255) },
      });
      if (!claimed.count) return;
      const next = Number((balance + Number(item.walletAmount)).toFixed(4));
      await tx.customer.update({ where: { id: customerId }, data: { walletBalance: next.toFixed(4) } });
      await tx.walletTransaction.create({
        data: {
          customerId,
          // An adjustment names a person: whoever approved the refund.
          actorUserId: item.request.decidedByUserId,
          type: 'Credit',
          entryType: 'Adjustment',
          amount: item.walletAmount,
          balanceAfter: next.toFixed(4),
          status: 'Success',
          paymentMethod: REFUND_PAYOUT_METHOD,
          gatewayReference: `refund_item_${itemId}_reversal`,
          note: 'Refund failed: amount returned to the wallet',
        },
      });
      await rearmLowBalanceAlert(tx, customerId);
    });
    await this.settleRequest(item.refundRequestId);
  }

  private async settleRequest(requestId: string) {
    const prisma = this.getPrisma();
    const items = await prisma.refundItem.findMany({ where: { refundRequestId: requestId } });
    if (items.some((i) => UNSETTLED.includes(i.status))) return;
    const failed = items.filter((i) => i.status === 'Failed').length;
    await prisma.refundRequest.updateMany({
      where: { id: requestId, status: 'Processing' },
      data: { status: failed === 0 ? 'Completed' : failed === items.length ? 'Failed' : 'PartiallyFailed' },
    });
  }

  private async issueCreditNote(itemId: string) {
    const item = await this.getPrisma().refundItem.findUniqueOrThrow({
      where: { id: itemId },
      include: { creditNote: true, rechargeTransaction: { include: { taxDocument: true } } },
    });
    const invoice = item.rechargeTransaction.taxDocument;
    if (!invoice || item.creditNote) return;
    await new TaxDocumentService(this.getPrisma).issueCreditNote(
      invoice.id,
      Number(item.gatewayAmount),
      'Refund of unused wallet balance',
      { refundItemId: item.id }
    );
  }

  /**
   * A signed refund webhook. Returns false when the refund was not made here, for example one
   * issued from the Razorpay dashboard.
   */
  async handleGatewayRefund(refund: GatewayRefund, failed: boolean): Promise<boolean> {
    const prisma = this.getPrisma();
    const noted = (refund.notes as { refundItemId?: unknown } | undefined)?.refundItemId;
    const or: Prisma.RefundItemWhereInput[] = [];
    if (refund.id) or.push({ gatewayRefundId: refund.id });
    if (typeof noted === 'string' && /^[0-9a-f-]{36}$/i.test(noted)) or.push({ id: noted });
    if (!or.length) return false;
    const item = await prisma.refundItem.findFirst({ where: { OR: or } });
    if (!item) return false;
    if (refund.payment_id && refund.payment_id !== item.paymentId) return false;
    if (refund.amount !== undefined && refund.amount !== Math.round(Number(item.gatewayAmount) * 100)) return false;

    if (failed) await this.reverse(item.id, 'The gateway reported the refund as failed');
    else await this.succeed(item.id, refund.id);
    return true;
  }

  /** For an item the gateway never answered clearly: a person checks Razorpay and records it. */
  async resolve(itemId: string, succeeded: boolean) {
    const item = await this.getPrisma().refundItem.findUnique({ where: { id: itemId } });
    if (!item || item.status !== 'Review') throw new ConflictError('This refund is not waiting for review');
    if (succeeded) await this.succeed(itemId);
    else await this.reverse(itemId, 'Recorded as not refunded after review');
    return { resolved: true };
  }

  /** Retries unanswered refunds and issues any missed credit note. */
  async runSweep(now = new Date()) {
    const prisma = this.getPrisma();
    const pending = await prisma.refundItem.findMany({
      where: { status: 'Pending', updatedAt: { lte: new Date(now.getTime() - RETRY_AFTER_MS) } },
      take: 20,
    });
    for (const item of pending) await this.send(item.id, now);
    const missing = await prisma.refundItem.findMany({
      where: {
        status: 'Succeeded',
        creditNote: { is: null },
        rechargeTransaction: { taxDocument: { isNot: null } },
      },
      take: 20,
    });
    for (const item of missing) {
      // Refused when a manual credit note already covers the whole invoice.
      await this.issueCreditNote(item.id).catch(() => undefined);
    }
  }
}
