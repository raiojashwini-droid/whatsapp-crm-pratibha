import type { Request, Response } from 'express';
import { z } from 'zod';
import { BadRequestError, UnauthorizedError } from '../../common/errors/AppError';
import { sendSuccess } from '../../common/responses/apiResponse';
import {
  adjustBillingDtoSchema,
  listFollowUpsQuerySchema,
  resolveFollowUpDtoSchema,
} from './billing.dto';
import type { BillingActorContext, BillingService } from './billing.service';

function getBillingActor(req: Request): BillingActorContext {
  if (!req.user) {
    throw new UnauthorizedError('Authentication required');
  }
  return {
    userId: req.user.userId,
    ipAddress: req.ip,
    userAgent: req.get('user-agent') ?? undefined,
  };
}

export class BillingController {
  constructor(private readonly billingService: BillingService) {}

  overview = async (_req: Request, res: Response): Promise<void> => {
    const data = await this.billingService.getOverview();
    sendSuccess(res, data);
  };

  reports = async (req: Request, res: Response): Promise<void> => {
    const query = z
      .object({
        startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        customerId: z.string().uuid().optional(),
      })
      .parse(req.query);
    if (query.startDate && query.endDate && query.startDate > query.endDate) {
      throw new BadRequestError('startDate cannot be after endDate');
    }
    sendSuccess(res, await this.billingService.getReports(query));
  };

  adjust = async (req: Request, res: Response): Promise<void> => {
    const actor = getBillingActor(req);
    const dto = adjustBillingDtoSchema.parse(req.body);
    const tx = await this.billingService.adjustBalance(dto, actor);
    sendSuccess(res, tx, 201);
  };

  listFollowUps = async (req: Request, res: Response): Promise<void> => {
    const { status } = listFollowUpsQuerySchema.parse(req.query);
    sendSuccess(res, await this.billingService.listFollowUps(status));
  };

  resolveFollowUp = async (req: Request, res: Response): Promise<void> => {
    const actor = getBillingActor(req);
    const id = z.string().uuid().parse(req.params.id);
    const dto = resolveFollowUpDtoSchema.parse(req.body);
    sendSuccess(res, await this.billingService.resolveFollowUp(id, dto, actor));
  };
}
