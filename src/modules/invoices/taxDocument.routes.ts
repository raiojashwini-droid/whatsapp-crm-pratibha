import type { Request, Response, Router } from 'express';
import { z } from 'zod';
import { BadRequestError } from '../../common/errors/AppError';
import { sendSuccess } from '../../common/responses/apiResponse';
import { asyncHandler } from '../../common/utils/asyncHandler';
import type { TaxDocumentService } from './taxDocument.service';

const gstin = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^\d{2}[A-Z0-9]{13}$/, 'GSTIN must be 15 characters starting with the state code');
const stateCode = z.string().regex(/^\d{2}$/, 'State code is two digits, for example 07');
const prefix = z.string().trim().regex(/^[A-Z0-9]{1,3}$/, 'Prefix is 1-3 capital letters or digits');

const settingsSchema = z
  .object({
    gstRatePercent: z.number().min(0).max(100).nullable(),
    sacCode: z.string().trim().regex(/^\d{4,8}$/, 'SAC is 4-8 digits').nullable(),
    taxMode: z.enum(['INCLUSIVE', 'EXCLUSIVE']).nullable(),
    invoicePrefix: prefix,
    creditNotePrefix: prefix,
    seller: z
      .object({
        name: z.string().trim().min(2).max(191),
        gstin,
        address: z.string().trim().min(5).max(500),
        stateCode,
      })
      .strict(),
  })
  .strict();

const detailsSchema = z
  .object({
    legalName: z.string().trim().min(2, 'Legal name is required').max(191),
    gstin: z.union([z.literal(''), gstin]).optional(),
    address: z.string().trim().min(5, 'Billing address is required').max(500),
    stateCode,
  })
  .strict();

const creditSchema = z
  .object({ amount: z.number().positive(), reason: z.string().trim().min(3).max(200) })
  .strict();

const id = (req: Request) => z.string().uuid().parse(req.params.id);

function tenantOf(req: Request): string {
  if (!req.tenantCustomerId) throw new BadRequestError('customerId is required');
  return req.tenantCustomerId;
}

async function sendPdf(res: Response, service: TaxDocumentService, documentId: string, customerId?: string) {
  const { filename, content } = await service.pdf(documentId, customerId);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.status(200).send(content);
}

/** Super Admin routes, under /billing. */
export function addTaxAdminRoutes(router: Router, service: TaxDocumentService) {
  router.get('/gst-settings', asyncHandler(async (_req, res) => sendSuccess(res, await service.settings())));
  router.put('/gst-settings', asyncHandler(async (req, res) =>
    sendSuccess(res, await service.saveSettings(settingsSchema.parse(req.body)))
  ));
  router.get('/tax-documents', asyncHandler(async (_req, res) => sendSuccess(res, await service.list())));
  router.get('/tax-documents/:id/pdf', asyncHandler(async (req, res) => sendPdf(res, service, id(req))));
  router.post('/tax-documents/:id/credit-note', asyncHandler(async (req, res) => {
    const dto = creditSchema.parse(req.body);
    sendSuccess(res, await service.issueCreditNote(id(req), dto.amount, dto.reason), 201);
  }));
}

/** The workspace's own documents, under /wallet. */
export function addTaxWorkspaceRoutes(router: Router, service: TaxDocumentService) {
  router.get('/billing-details', asyncHandler(async (req, res) =>
    sendSuccess(res, await service.billingDetails(tenantOf(req)))
  ));
  router.put('/billing-details', asyncHandler(async (req, res) =>
    sendSuccess(res, await service.saveBillingDetails(tenantOf(req), detailsSchema.parse(req.body)))
  ));
  router.get('/tax-documents', asyncHandler(async (req, res) =>
    sendSuccess(res, await service.list(tenantOf(req)))
  ));
  router.get('/tax-documents/:id/pdf', asyncHandler(async (req, res) =>
    sendPdf(res, service, id(req), tenantOf(req))
  ));
}
