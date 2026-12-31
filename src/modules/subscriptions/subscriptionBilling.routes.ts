import type { Request, Router } from 'express';
import { z } from 'zod';
import { WALLET_CURRENCIES } from '../../common/constants/currency';
import { ACTIVE_ROLES } from '../../common/constants/roles';
import { BadRequestError, ForbiddenError, UnauthorizedError } from '../../common/errors/AppError';
import { sendSuccess } from '../../common/responses/apiResponse';
import { asyncHandler } from '../../common/utils/asyncHandler';
import type { SubscriptionBillingService } from './subscriptionBilling.service';

const months = z.coerce.number().int().min(1).max(60);
const couponCode = z.string().trim().max(32).optional();
const planTier = z.enum(['Starter', 'Growth', 'Pro', 'Enterprise']).optional();
const quoteSchema = z.object({ months, couponCode }).strict();
const paymentSchema = z
  .object({
    customerId: z.string().uuid(),
    months,
    couponCode,
    planTier,
    method: z.string().trim().min(2).max(64),
    reference: z.string().trim().min(2).max(128),
  })
  .strict();
const offlineSubmitSchema = z
  .object({
    months,
    couponCode,
    planTier,
    method: z.string().trim().min(2).max(64),
    reference: z.string().trim().min(2).max(128),
    proofUrl: z.string().trim().url().max(512).optional(),
    proofNote: z.string().trim().max(500).optional(),
  })
  .strict();
const onlineCheckoutSchema = z
  .object({
    months,
    couponCode,
    planTier,
  })
  .strict();
const verifyOnlineSchema = z
  .object({
    razorpayOrderId: z.string().trim().min(3).max(191),
    razorpayPaymentId: z.string().trim().min(3).max(191),
    razorpaySignature: z.string().trim().min(8).max(256),
  })
  .strict();
const customerPriceSchema = z
  .object({
    currency: z.enum(WALLET_CURRENCIES).default('INR'),
    monthlyPrice: z.number().positive().max(10000000).nullable(),
  })
  .strict();
const rejectSchema = z
  .object({
    rejectionReason: z.string().trim().min(2).max(500),
  })
  .strict();
const couponSchema = z
  .object({
    code: z.string().trim().regex(/^[A-Za-z0-9_-]{3,32}$/, 'Use 3-32 letters, digits, - or _'),
    type: z.enum(['PERCENT', 'FIXED']),
    value: z.number().positive().max(1000000),
    currency: z.enum(WALLET_CURRENCIES).optional(),
    expiresOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    usageLimit: z.number().int().min(1).optional(),
  })
  .strict();
const price = z.number().positive().max(10000000);
const pricesSchema = z
  .object({ monthlyPrice: z.object({ INR: price, USD: price, GBP: price, EUR: price }).partial().strict() })
  .strict();

function actorOf(req: Request) {
  if (!req.user) throw new UnauthorizedError('Authentication required');
  return { userId: req.user.userId, ipAddress: req.ip, userAgent: req.get('user-agent') ?? undefined };
}

function tenantOf(req: Request): string {
  if (!req.tenantCustomerId) throw new BadRequestError('customerId is required');
  return req.tenantCustomerId;
}

/** Super Admin routes, under /billing. */
export function addSubscriptionAdminRoutes(router: Router, service: SubscriptionBillingService) {
  router.get('/subscription-prices', asyncHandler(async (_req, res) => sendSuccess(res, await service.prices())));
  router.put('/subscription-prices', asyncHandler(async (req, res) =>
    sendSuccess(res, await service.setPrices(pricesSchema.parse(req.body).monthlyPrice as Record<string, number>))
  ));
  router.put('/customers/:id/subscription-price', asyncHandler(async (req, res) => {
    const id = z.string().uuid().parse(req.params.id);
    const dto = customerPriceSchema.parse(req.body);
    sendSuccess(res, await service.setCustomerPrice(id, dto.currency, dto.monthlyPrice, actorOf(req)));
  }));
  router.get('/coupons', asyncHandler(async (_req, res) => sendSuccess(res, await service.listCoupons())));
  router.post('/coupons', asyncHandler(async (req, res) =>
    sendSuccess(res, await service.createCoupon(couponSchema.parse(req.body)), 201)
  ));
  router.patch('/coupons/:id', asyncHandler(async (req, res) => {
    const { active } = z.object({ active: z.boolean() }).strict().parse(req.body);
    sendSuccess(res, await service.setCouponActive(z.string().uuid().parse(req.params.id), active));
  }));
  router.get('/subscription-payments', asyncHandler(async (req, res) => {
    const status = z.enum(['Pending', 'Approved', 'Rejected']).optional().parse(req.query.status);
    sendSuccess(res, await service.payments(undefined, status));
  }));
  router.post('/subscription-quote', asyncHandler(async (req, res) => {
    const dto = quoteSchema.extend({ customerId: z.string().uuid() }).parse(req.body);
    sendSuccess(res, await service.quote(dto.customerId, dto.months, dto.couponCode));
  }));
  router.post('/subscription-payments', asyncHandler(async (req, res) => {
    const { customerId, ...dto } = paymentSchema.parse(req.body);
    sendSuccess(res, await service.recordPayment(customerId, dto, actorOf(req)), 201);
  }));
  router.post('/subscription-payments/:id/approve', asyncHandler(async (req, res) => {
    const id = z.string().uuid().parse(req.params.id);
    sendSuccess(res, await service.approvePayment(id, actorOf(req)));
  }));
  router.post('/subscription-payments/:id/reject', asyncHandler(async (req, res) => {
    const id = z.string().uuid().parse(req.params.id);
    const { rejectionReason } = rejectSchema.parse(req.body);
    sendSuccess(res, await service.rejectPayment(id, rejectionReason, actorOf(req)));
  }));
}

/**
 * The workspace's own subscription view & payment endpoints, under /wallet.
 * Company Admin (CUSTOMER_ADMIN / ADMIN) can pay/renew their current plan via Online or Offline,
 * but ONLY SUPER_ADMIN may specify/change `planTier` (Starter/Growth/Pro/Enterprise).
 */
export function addSubscriptionWorkspaceRoutes(router: Router, service: SubscriptionBillingService) {
  const assertCanChangePlan = (req: Request, requestedTier?: string) => {
    if (requestedTier && req.user?.role !== ACTIVE_ROLES.SUPER_ADMIN) {
      throw new ForbiddenError('Only Super Admin can change subscription plans');
    }
  };

  router.get('/subscription', asyncHandler(async (req, res) =>
    sendSuccess(res, await service.overview(tenantOf(req)))
  ));
  router.post('/subscription/quote', asyncHandler(async (req, res) => {
    const dto = quoteSchema.parse(req.body);
    sendSuccess(res, await service.quote(tenantOf(req), dto.months, dto.couponCode));
  }));
  router.post('/subscription/checkout', asyncHandler(async (req, res) => {
    const dto = onlineCheckoutSchema.parse(req.body);
    assertCanChangePlan(req, dto.planTier);
    sendSuccess(res, await service.createOnlineCheckout(tenantOf(req), dto, actorOf(req)), 201);
  }));
  router.post('/subscription/verify', asyncHandler(async (req, res) => {
    const dto = verifyOnlineSchema.parse(req.body);
    sendSuccess(res, await service.verifyOnlinePayment(tenantOf(req), dto));
  }));
  router.post('/subscription/offline', asyncHandler(async (req, res) => {
    const dto = offlineSubmitSchema.parse(req.body);
    assertCanChangePlan(req, dto.planTier);
    sendSuccess(res, await service.submitOfflinePayment(tenantOf(req), dto, actorOf(req)), 201);
  }));
}
