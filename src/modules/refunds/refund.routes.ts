import type { Request, Router } from 'express';
import { z } from 'zod';
import { BadRequestError, UnauthorizedError } from '../../common/errors/AppError';
import { sendSuccess } from '../../common/responses/apiResponse';
import { asyncHandler } from '../../common/utils/asyncHandler';
import type { RefundService } from './refund.service';

const id = (value: unknown) => z.string().uuid().parse(value);

function actorOf(req: Request) {
  if (!req.user) throw new UnauthorizedError('Authentication required');
  return { userId: req.user.userId, ipAddress: req.ip, userAgent: req.get('user-agent') ?? undefined };
}

function tenantOf(req: Request): string {
  if (!req.tenantCustomerId) throw new BadRequestError('customerId is required');
  return req.tenantCustomerId;
}

/** Super Admin routes, under /billing. */
export function addRefundAdminRoutes(router: Router, service: RefundService) {
  router.get('/refunds', asyncHandler(async (_req, res) => sendSuccess(res, await service.list())));
  router.post('/refunds/:id/approve', asyncHandler(async (req, res) =>
    sendSuccess(res, await service.approve(id(req.params.id), actorOf(req)))
  ));
  router.post('/refunds/:id/reject', asyncHandler(async (req, res) => {
    const { note } = z.object({ note: z.string().trim().min(3).max(255) }).strict().parse(req.body);
    sendSuccess(res, await service.reject(id(req.params.id), note, actorOf(req)));
  }));
  router.post('/refunds/items/:id/resolve', asyncHandler(async (req, res) => {
    const { succeeded } = z.object({ succeeded: z.boolean() }).strict().parse(req.body);
    sendSuccess(res, await service.resolve(id(req.params.id), succeeded));
  }));
}

/** The workspace's own requests, under /wallet. */
export function addRefundWorkspaceRoutes(router: Router, service: RefundService) {
  router.get('/refunds', asyncHandler(async (req, res) =>
    sendSuccess(res, await service.overview(tenantOf(req)))
  ));
  router.post('/refunds', asyncHandler(async (req, res) => {
    const dto = z
      .object({ amount: z.coerce.number().positive().max(1000000), reason: z.string().trim().max(255).optional() })
      .strict()
      .parse(req.body);
    sendSuccess(res, await service.request(tenantOf(req), dto, actorOf(req)), 201);
  }));
  router.delete('/refunds/:id', asyncHandler(async (req, res) =>
    sendSuccess(res, await service.cancel(tenantOf(req), id(req.params.id)))
  ));
}
