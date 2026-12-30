import type { Request, Response } from 'express';
import { z } from 'zod';
import { UnauthorizedError } from '../../common/errors/AppError';
import { WALLET_CURRENCIES } from '../../common/constants/currency';
import { sendSuccess } from '../../common/responses/apiResponse';
import type { BillingActorContext } from '../billing/billing.service';
import { pricingCategoryEnum } from '../wallet/wallet.dto';
import type { RateCardService } from './rateCard.service';

const querySchema = z.object({
  currency: z.enum(WALLET_CURRENCIES).default('INR'),
  customerId: z.string().uuid().optional(),
  countryCode: z.string().trim().length(2).optional(),
});

const amount = z.number().min(0).max(1000);

export const publishRateDtoSchema = z
  .object({
    category: pricingCategoryEnum,
    currency: z.enum(WALLET_CURRENCIES).default('INR'),
    countryCode: z.string().trim().length(2).nullish(),
    customerId: z.string().uuid().optional(),
    metaCost: amount.nullish(),
    margin: amount.nullish(),
    platformFeeOnly: z.boolean().default(true),
    isActive: z.boolean().default(true),
    useStandard: z.boolean().optional(),
    effectiveFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'effectiveFrom must be YYYY-MM-DD').optional(),
  })
  .strict();

function actorOf(req: Request): BillingActorContext {
  if (!req.user) throw new UnauthorizedError('Authentication required');
  return {
    userId: req.user.userId,
    ipAddress: req.ip,
    userAgent: req.get('user-agent') ?? undefined,
  };
}

export class RateCardController {
  constructor(private readonly service: RateCardService) {}

  overview = async (req: Request, res: Response): Promise<void> => {
    const { currency, customerId, countryCode } = querySchema.parse(req.query);
    sendSuccess(res, await this.service.overview(currency, customerId ?? null, undefined, countryCode ?? null));
  };

  publish = async (req: Request, res: Response): Promise<void> => {
    const dto = publishRateDtoSchema.parse(req.body);
    sendSuccess(res, await this.service.publish(dto, actorOf(req)), 201);
  };

  cancel = async (req: Request, res: Response): Promise<void> => {
    const id = z.string().uuid().parse(req.params.id);
    sendSuccess(res, await this.service.cancel(id, actorOf(req)));
  };
}
