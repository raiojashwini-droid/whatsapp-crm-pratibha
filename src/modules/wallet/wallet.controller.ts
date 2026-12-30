import type { Request, Response } from 'express';
import { ForbiddenError, UnauthorizedError } from '../../common/errors/AppError';
import { sendSuccess } from '../../common/responses/apiResponse';
import {
  listWalletTxQuerySchema,
  razorpayVerifyDtoSchema,
  rechargeIntentDtoSchema,
  updateWalletAutomationDtoSchema,
  walletStatementQuerySchema,
} from './wallet.dto';
import type { WalletService } from './wallet.service';
import type { RefundService } from '../refunds/refund.service';

function requireTenantId(req: Request): string {
  if (!req.user) {
    throw new UnauthorizedError('Authentication required');
  }
  if (!req.tenantCustomerId) {
    throw new ForbiddenError('Tenant workspace context is required');
  }
  return req.tenantCustomerId;
}

interface RazorpayEntity {
  id?: string;
  order_id?: string | null;
  payment_id?: string;
  amount?: number;
  currency?: string;
  status?: string;
  error_description?: string;
  notes?: unknown;
}

interface RazorpayEvent {
  event?: string;
  payload?: Partial<Record<'payment' | 'order' | 'refund' | 'dispute', { entity?: RazorpayEntity }>>;
}

export class WalletController {
  constructor(
    private readonly walletService: WalletService,
    private readonly refundService?: RefundService
  ) {}

  getWallet = async (req: Request, res: Response): Promise<void> => {
    const customerId = requireTenantId(req);
    const summary = await this.walletService.getWalletSummary(customerId);
    sendSuccess(res, summary);
  };

  listTransactions = async (req: Request, res: Response): Promise<void> => {
    const customerId = requireTenantId(req);
    const query = listWalletTxQuerySchema.parse(req.query);
    const result = await this.walletService.listTransactions(customerId, query);
    sendSuccess(res, result.items, 200, result.meta);
  };

  getStatement = async (req: Request, res: Response): Promise<void> => {
    const customerId = requireTenantId(req);
    const query = walletStatementQuerySchema.parse(req.query);
    const result = await this.walletService.getStatement(customerId, query);
    if (query.format === 'csv') {
      const safeCode = (result.customer.workspaceCode || customerId).replace(/[^a-zA-Z0-9_-]/g, '');
      const fromPart = query.dateFrom || 'all';
      const toPart = query.dateTo || 'latest';
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="wallet-statement-${safeCode}-${fromPart}-to-${toPart}.csv"`
      );
      res.status(200).send(result.csv);
      return;
    }
    sendSuccess(res, result);
  };

  updateAutomationSettings = async (req: Request, res: Response): Promise<void> => {
    const customerId = requireTenantId(req);
    const dto = updateWalletAutomationDtoSchema.parse(req.body);
    const summary = await this.walletService.updateAutomationSettings(customerId, dto, {
      userId: req.user!.userId,
      ipAddress: req.ip,
      userAgent: req.get('user-agent') ?? undefined,
    });
    sendSuccess(res, summary);
  };

  createRechargeIntent = async (req: Request, res: Response): Promise<void> => {
    const customerId = requireTenantId(req);
    const dto = rechargeIntentDtoSchema.parse(req.body);
    const intent = await this.walletService.createRechargeIntent(customerId, dto);
    sendSuccess(res, intent, 201);
  };

  verifyRazorpay = async (req: Request, res: Response): Promise<void> => {
    const customerId = requireTenantId(req);
    const dto = razorpayVerifyDtoSchema.parse(req.body);
    const result = await this.walletService.verifyRazorpayPayment(customerId, dto);
    sendSuccess(res, result);
  };

  getRechargeStatus = async (req: Request, res: Response): Promise<void> => {
    const customerId = requireTenantId(req);
    const orderReference = String(req.params.orderReference ?? '').slice(0, 191);
    sendSuccess(res, await this.walletService.getRechargeStatus(customerId, orderReference));
  };

  handleWebhook = async (req: Request, res: Response): Promise<void> => {
    // The signature covers the exact bytes sent, so a body that was not captured cannot be checked.
    const rawBody = (req as Request & { rawBody?: Buffer }).rawBody?.toString('utf8');
    if (rawBody === undefined) {
      throw new UnauthorizedError('Webhook body must be JSON');
    }

    this.walletService.verifyWebhookSignature(rawBody, req.get('x-razorpay-signature'));
    await this.handleRazorpayEvent(req.body as RazorpayEvent, res);
  };

  /** Every signed event is answered with 200 once handled or recorded, so it is not retried. */
  private async handleRazorpayEvent(body: RazorpayEvent, res: Response): Promise<unknown> {
    const event = body?.event ?? '';
    const payment = body?.payload?.payment?.entity;
    const ignore = () => sendSuccess(res, { received: true, ignored: true, event });
    const rupees = (paise: number) => Number((paise / 100).toFixed(4));

    if (event === 'order.paid' || event === 'payment.captured' || event === 'payment.failed') {
      if (!payment?.id || typeof payment.amount !== 'number') return ignore();
      const failed = event === 'payment.failed' || payment.status === 'failed';
      if (!failed && payment.status && payment.status !== 'captured') return ignore();
      const orderId = payment.order_id || body.payload?.order?.entity?.id;
      const result = await this.walletService.processWebhook({
        gatewayReference: payment.id,
        ...(orderId ? { orderId } : {}),
        amount: rupees(payment.amount),
        ...(payment.currency ? { currency: payment.currency.toUpperCase() } : {}),
        paymentMethod: 'Razorpay',
        status: failed ? 'Failed' : 'Success',
        note:
          failed && payment.error_description
            ? `Razorpay payment.failed: ${payment.error_description}`.slice(0, 255)
            : `Razorpay webhook (${event})`,
      });
      return sendSuccess(res, result);
    }

    // Refunds approved here are already in the ledger; only others need a person.
    const refund = body.payload?.refund?.entity;
    if ((event === 'refund.processed' || event === 'refund.failed') && refund && this.refundService) {
      const ours = await this.refundService.handleGatewayRefund(refund, event === 'refund.failed');
      if (ours) return sendSuccess(res, { received: true, event });
    }

    if (event === 'refund.processed' || event === 'payment.dispute.created') {
      const refunded = event === 'refund.processed';
      const entity = refunded
        ? body.payload?.refund?.entity
        : body.payload?.dispute?.entity;
      const paymentId = entity?.payment_id || payment?.id;
      if (!entity?.id || !paymentId || typeof entity.amount !== 'number') return ignore();
      const result = await this.walletService.recordPaymentEvent({
        orderReference: payment?.order_id || null,
        paymentReference: paymentId,
        eventReference: entity.id,
        amount: rupees(entity.amount),
        currency: (entity.currency || payment?.currency || 'INR').toUpperCase(),
        reason: refunded ? 'Refunded' : 'Disputed',
      });
      return sendSuccess(res, result);
    }

    return ignore();
  }
}
