import type { Prisma, PrismaClient, TaxDocument } from '@prisma/client';
import { BadRequestError, NotFoundError } from '../../common/errors/AppError';
import { getPrismaClient } from '../../config/database';
import { financialYear, readGstSettings, round2, saveGstSettings, splitTax, stateLabel, type GstSettings, type TaxSnapshot } from './gst';
import { renderPdf, type PdfLine } from './pdf';

export interface BillingDetails {
  legalName?: string;
  gstin?: string;
  address?: string;
  stateCode?: string;
}

interface Snapshot {
  seller: GstSettings['seller'];
  buyer: { name: string; gstin: string | null; address: string | null; stateCode: string };
  sacCode: string;
  ratePercent: number;
  mode: string;
  cgst: number;
  sgst: number;
  igst: number;
  invoicePrefix: string;
  creditNotePrefix: string;
  paymentReference: string | null;
  orderReference: string | null;
  originalNumber?: string;
  originalDate?: string;
  reason?: string;
}

/** Takes the next number. The counter row stays locked until the transaction ends, so no gaps. */
async function nextNumber(
  tx: Prisma.TransactionClient,
  series: 'INVOICE' | 'CREDIT_NOTE',
  prefix: string,
  at: Date
) {
  const year = financialYear(at);
  const rows = await tx.$queryRaw<Array<{ last: number }>>`
    INSERT INTO "InvoiceCounter" ("series", "financialYear", "last") VALUES (${series}, ${year}, 1)
    ON CONFLICT ("series", "financialYear") DO UPDATE SET "last" = "InvoiceCounter"."last" + 1
    RETURNING "last"
  `;
  return { year, number: `${prefix}/${year}/${String(rows[0]!.last).padStart(6, '0')}` };
}

const view = (doc: TaxDocument) => ({
  ...doc,
  taxableValue: Number(doc.taxableValue),
  taxAmount: Number(doc.taxAmount),
  total: Number(doc.total),
});

export class TaxDocumentService {
  constructor(private readonly getPrisma: () => PrismaClient = getPrismaClient) {}

  settings() {
    return readGstSettings(this.getPrisma());
  }

  saveSettings(next: GstSettings) {
    return saveGstSettings(this.getPrisma(), next);
  }

  async billingDetails(customerId: string) {
    const customer = await this.getPrisma().customer.findFirst({
      where: { id: customerId, deletedAt: null },
      select: { billingDetails: true, currency: true },
    });
    if (!customer) throw new NotFoundError('Customer workspace not found');
    const { gstRatePercent, sacCode, taxMode } = await this.settings();
    const active = customer.currency === 'INR' && gstRatePercent !== null && Boolean(sacCode && taxMode);
    return {
      details: (customer.billingDetails ?? {}) as BillingDetails,
      tax: active ? { mode: taxMode, ratePercent: gstRatePercent } : null,
    };
  }

  async saveBillingDetails(customerId: string, details: BillingDetails) {
    await this.getPrisma().customer.update({
      where: { id: customerId },
      data: { billingDetails: details as Prisma.InputJsonValue },
    });
    return this.billingDetails(customerId);
  }

  /** The invoice of a paid order that carries a tax snapshot. Safe to call again. */
  async issueForOrder(orderReference: string, now = new Date()): Promise<TaxDocument | null> {
    const prisma = this.getPrisma();
    const order = await prisma.rechargeOrder.findUnique({
      where: { orderReference },
      include: { transaction: { include: { taxDocument: true } }, customer: true },
    });
    if (!order?.taxSnapshot || order.status !== 'Paid' || !order.transaction) return null;
    if (order.transaction.taxDocument) return order.transaction.taxDocument;

    const tax = order.taxSnapshot as unknown as TaxSnapshot;
    const details = (order.customer.billingDetails ?? {}) as BillingDetails;
    const buyerState = details.gstin?.slice(0, 2) || details.stateCode || tax.seller.stateCode;
    const snapshot: Snapshot = {
      seller: tax.seller,
      buyer: {
        name: details.legalName || order.customer.companyName,
        gstin: details.gstin || null,
        address: details.address || null,
        stateCode: buyerState,
      },
      sacCode: tax.sacCode,
      ratePercent: tax.ratePercent,
      mode: tax.mode,
      ...splitTax(tax.taxAmount, tax.seller.stateCode, buyerState),
      invoicePrefix: tax.invoicePrefix,
      creditNotePrefix: tax.creditNotePrefix,
      paymentReference: order.transaction.gatewayReference,
      orderReference,
    };
    const transactionId = order.transaction.id;

    try {
      return await prisma.$transaction(async (tx) => {
        const { year, number } = await nextNumber(tx, 'INVOICE', tax.invoicePrefix, now);
        return tx.taxDocument.create({
          data: {
            type: 'INVOICE',
            number,
            financialYear: year,
            customerId: order.customerId,
            walletTransactionId: transactionId,
            currency: order.currency,
            taxableValue: tax.taxableValue.toFixed(2),
            taxAmount: tax.taxAmount.toFixed(2),
            total: tax.total.toFixed(2),
            snapshot: snapshot as unknown as Prisma.InputJsonValue,
            issuedAt: now,
          },
        });
      });
    } catch (err) {
      // Issued meanwhile by another process: the number taken above was rolled back.
      const existing = await prisma.taxDocument.findUnique({ where: { walletTransactionId: transactionId } });
      if (existing) return existing;
      throw err;
    }
  }

  /** Invoices missed because the process stopped between the credit and the invoice. */
  async issuePending(limit = 50) {
    const orders = await this.getPrisma().rechargeOrder.findMany({
      where: { status: 'Paid', walletCredit: { not: null }, transaction: { is: { taxDocument: { is: null } } } },
      select: { orderReference: true },
      orderBy: { createdAt: 'asc' },
      take: limit,
    });
    for (const { orderReference } of orders) await this.issueForOrder(orderReference);
    return orders.length;
  }

  /** Credits part or all of an invoice. Credit notes of an invoice never add up past its total. */
  async issueCreditNote(
    invoiceId: string,
    amount: number,
    reason: string,
    { now = new Date(), refundItemId }: { now?: Date; refundItemId?: string } = {}
  ) {
    return this.getPrisma().$transaction(async (tx) => {
      const invoice = await tx.taxDocument.findFirst({ where: { id: invoiceId, type: 'INVOICE' } });
      if (!invoice) throw new NotFoundError('Invoice not found');
      const source = invoice.snapshot as unknown as Snapshot;
      // Taking the number first makes parallel credit notes wait, so the sum below is current.
      const { year, number } = await nextNumber(tx, 'CREDIT_NOTE', source.creditNotePrefix, now);
      const credited = await tx.taxDocument.aggregate({
        where: { originalDocumentId: invoiceId },
        _sum: { total: true },
      });
      const left = round2(Number(invoice.total) - Number(credited._sum.total ?? 0));
      // A refund credits what is left if a manual credit note already covered part of it.
      const total = refundItemId ? Math.min(round2(amount), left) : round2(amount);
      if (total <= 0 || total > left) {
        throw new BadRequestError(`At most ${left.toFixed(2)} of this invoice can still be credited`);
      }
      const taxableValue = round2((total * Number(invoice.taxableValue)) / Number(invoice.total));
      const taxAmount = round2(total - taxableValue);
      const snapshot: Snapshot = {
        ...source,
        ...splitTax(taxAmount, source.seller.stateCode, source.buyer.stateCode),
        originalNumber: invoice.number,
        originalDate: invoice.issuedAt.toISOString(),
        reason,
      };
      return tx.taxDocument.create({
        data: {
          type: 'CREDIT_NOTE',
          number,
          financialYear: year,
          customerId: invoice.customerId,
          originalDocumentId: invoice.id,
          refundItemId: refundItemId ?? null,
          currency: invoice.currency,
          taxableValue: taxableValue.toFixed(2),
          taxAmount: taxAmount.toFixed(2),
          total: total.toFixed(2),
          snapshot: snapshot as unknown as Prisma.InputJsonValue,
          issuedAt: now,
        },
      });
    });
  }

  async list(customerId?: string) {
    const rows = await this.getPrisma().taxDocument.findMany({
      where: customerId ? { customerId } : {},
      orderBy: { issuedAt: 'desc' },
      take: 200,
      include: { customer: { select: { companyName: true } } },
    });
    return rows.map((row) => ({ ...view(row), snapshot: undefined }));
  }

  /** `customerId` limits the lookup to one workspace. */
  async pdf(id: string, customerId?: string) {
    const doc = await this.getPrisma().taxDocument.findFirst({
      where: { id, ...(customerId ? { customerId } : {}) },
    });
    if (!doc) throw new NotFoundError('Document not found');
    return { filename: `${doc.number.replace(/\//g, '-')}.pdf`, content: renderPdf(documentLines(doc)) };
  }
}

export function documentLines(doc: TaxDocument): PdfLine[] {
  const s = doc.snapshot as unknown as Snapshot;
  const credit = doc.type === 'CREDIT_NOTE';
  const day = (d: Date) => d.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' });
  const money = (n: unknown) => `${doc.currency} ${Number(n).toFixed(2)}`;
  const half = s.ratePercent / 2;
  return [
    { text: credit ? 'CREDIT NOTE' : 'TAX INVOICE', bold: true, size: 18 },
    { text: `Number: ${doc.number}`, bold: true, gap: 6 },
    { text: `Date: ${day(doc.issuedAt)}` },
    ...(s.originalNumber
      ? [{ text: `Against invoice ${s.originalNumber} dated ${day(new Date(s.originalDate!))}. Reason: ${s.reason}` }]
      : []),
    { text: s.seller.name, bold: true, size: 12, gap: 16 },
    { text: `GSTIN: ${s.seller.gstin}` },
    { text: s.seller.address },
    { text: `State: ${stateLabel(s.seller.stateCode)}` },
    { text: credit ? 'Issued to' : 'Billed to', bold: true, gap: 14 },
    { text: s.buyer.name },
    ...(s.buyer.gstin ? [{ text: `GSTIN: ${s.buyer.gstin}` }] : []),
    ...(s.buyer.address ? [{ text: s.buyer.address }] : []),
    { text: `Place of supply: ${stateLabel(s.buyer.stateCode)}` },
    { text: 'Prepaid messaging wallet recharge', bold: true, gap: 16 },
    { text: `SAC: ${s.sacCode}` },
    { text: `Taxable value: ${money(doc.taxableValue)}`, gap: 8 },
    ...(s.igst > 0 || s.buyer.stateCode !== s.seller.stateCode
      ? [{ text: `IGST @ ${s.ratePercent}%: ${money(s.igst)}` }]
      : [{ text: `CGST @ ${half}%: ${money(s.cgst)}` }, { text: `SGST @ ${half}%: ${money(s.sgst)}` }]),
    { text: `Total: ${money(doc.total)}`, bold: true, size: 12, gap: 6 },
    ...(s.paymentReference ? [{ text: `Payment reference: ${s.paymentReference}`, gap: 14 }] : []),
    { text: 'This is a computer generated document.', size: 8, gap: 24 },
  ];
}
