/**
 * Task 5 — Super Admin Financial Reports, Wallet Liability, GST & Tax Document Contract Tests.
 * Covers revenue separation, wallet liability (total/reserved/available), GST inclusive/exclusive,
 * CGST/SGST vs IGST, missing GST config, unique invoice + credit note persistence, duplicate
 * prevention, tenant isolation, Super Admin RBAC, date/customer filtering, and invalid date ranges.
 */
import crypto from 'node:crypto';
import express from 'express';
import pino from 'pino';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('argon2', () => ({ default: {} }));

import { ACTIVE_ROLES } from '../../src/common/constants/roles';
import { signAccessToken } from '../../src/common/utils/jwt';
import { parseEnv } from '../../src/config/env';
import { createAuthenticateJwt } from '../../src/middleware/authenticateJwt';
import { createErrorHandler } from '../../src/middleware/errorHandler';
import { requireRoles } from '../../src/middleware/requireRoles';
import { BillingController } from '../../src/modules/billing/billing.controller';
import { BillingService } from '../../src/modules/billing/billing.service';
import {
  DEFAULT_GST_SETTINGS,
  quoteRecharge,
  splitTax,
  type GstSettings,
} from '../../src/modules/invoices/gst';
import { addTaxAdminRoutes, addTaxWorkspaceRoutes } from '../../src/modules/invoices/taxDocument.routes';
import { TaxDocumentService } from '../../src/modules/invoices/taxDocument.service';

const TEST_ENV = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
});

const CUST_1 = '11111111-1111-4111-8111-111111111111';
const CUST_2 = '22222222-2222-4222-8222-222222222222';
const SUPER_ADMIN_ID = '33333333-3333-4333-8333-333333333333';
const BIZ_ADMIN_ID = '44444444-4444-4444-8444-444444444444';

function createReportsAndGstPrisma() {
  const customers = new Map<string, any>([
    [
      CUST_1,
      {
        id: CUST_1,
        companyName: 'Acme Delhi Pvt Ltd',
        currency: 'INR',
        deletedAt: null,
        walletBalance: '500.0000',
        reservedBalance: '25.0000',
        subscriptionStatus: 'Active',
        subscriptionExpiresAt: new Date('2027-06-01T00:00:00Z'),
        billingDetails: { legalName: 'Acme Delhi Pvt Ltd', gstin: '07AAAAA0000A1Z5', stateCode: '07' },
      },
    ],
    [
      CUST_2,
      {
        id: CUST_2,
        companyName: 'Beta Mumbai Corp',
        currency: 'INR',
        deletedAt: null,
        walletBalance: '200.0000',
        reservedBalance: '10.0000',
        subscriptionStatus: 'Expired',
        subscriptionExpiresAt: new Date('2025-01-01T00:00:00Z'),
        billingDetails: { legalName: 'Beta Mumbai Corp', gstin: '27BBBBB0000B1Z5', stateCode: '27' },
      },
    ],
  ]);

  const settings = new Map<string, any>();
  const transactions: any[] = [];
  const subscriptionPayments: any[] = [];
  const releasedHolds: any[] = [];
  const rechargeOrders = new Map<string, any>();
  const taxDocuments = new Map<string, any>();
  const counters = new Map<string, number>();

  const tx: any = {
    $queryRaw: vi.fn(async (_strings: TemplateStringsArray, ...values: any[]) => {
      const key = `${values[0]}:${values[1]}`;
      const next = (counters.get(key) ?? 0) + 1;
      counters.set(key, next);
      return [{ last: next }];
    }),
    platformSetting: {
      findUnique: vi.fn(async ({ where }: any) => settings.get(where.key) ?? null),
      upsert: vi.fn(async ({ where, create, update }: any) => {
        const next = { key: where.key, value: update.value ?? create.value };
        settings.set(where.key, next);
        return next;
      }),
    },
    customer: {
      findMany: vi.fn(async ({ where }: any = {}) =>
        [...customers.values()].filter((c) => !where?.id || c.id === where.id)
      ),
      findFirst: vi.fn(async ({ where }: any) => {
        const c = customers.get(where.id);
        return c && c.deletedAt === null ? { ...c } : null;
      }),
      update: vi.fn(async ({ where, data }: any) => {
        const c = customers.get(where.id);
        const next = { ...c, ...data };
        customers.set(where.id, next);
        return { ...next };
      }),
    },
    walletTransaction: {
      findMany: vi.fn(async ({ where }: any = {}) =>
        transactions.filter((t) => {
          if (where?.customerId && t.customerId !== where.customerId) return false;
          if (where?.createdAt?.gte && t.createdAt < where.createdAt.gte) return false;
          if (where?.createdAt?.lte && t.createdAt > where.createdAt.lte) return false;
          return true;
        })
      ),
    },
    subscriptionPayment: {
      findMany: vi.fn(async ({ where }: any = {}) =>
        subscriptionPayments.filter((p) => {
          if (where?.customerId && p.customerId !== where.customerId) return false;
          if (where?.createdAt?.gte && p.createdAt < where.createdAt.gte) return false;
          if (where?.createdAt?.lte && p.createdAt > where.createdAt.lte) return false;
          return true;
        })
      ),
    },
    messageHold: {
      findMany: vi.fn(async ({ where }: any = {}) =>
        releasedHolds.filter((h) => !where?.customerId || h.customerId === where.customerId)
      ),
    },
    rechargeOrder: {
      findMany: vi.fn(async () => [...rechargeOrders.values()]),
      findUnique: vi.fn(async ({ where }: any) => {
        const o = rechargeOrders.get(where.orderReference);
        if (!o) return null;
        const doc = [...taxDocuments.values()].find((d) => d.walletTransactionId === o.transaction?.id) ?? null;
        return {
          ...o,
          customer: customers.get(o.customerId),
          transaction: o.transaction ? { ...o.transaction, taxDocument: doc } : null,
        };
      }),
    },
    taxDocument: {
      findMany: vi.fn(async ({ where }: any = {}) =>
        [...taxDocuments.values()]
          .filter((d) => {
            if (where?.customerId && d.customerId !== where.customerId) return false;
            if (where?.issuedAt?.gte && d.issuedAt < where.issuedAt.gte) return false;
            if (where?.issuedAt?.lte && d.issuedAt > where.issuedAt.lte) return false;
            return true;
          })
          .map((d) => ({ ...d, customer: { companyName: customers.get(d.customerId)?.companyName } }))
      ),
      findFirst: vi.fn(async ({ where }: any) => {
        for (const d of taxDocuments.values()) {
          if (where.id && d.id !== where.id) continue;
          if (where.type && d.type !== where.type) continue;
          if (where.customerId && d.customerId !== where.customerId) continue;
          return { ...d };
        }
        return null;
      }),
      findUnique: vi.fn(async ({ where }: any) => {
        if (where.walletTransactionId) {
          return [...taxDocuments.values()].find((d) => d.walletTransactionId === where.walletTransactionId) ?? null;
        }
        return null;
      }),
      aggregate: vi.fn(async ({ where }: any) => {
        const sum = [...taxDocuments.values()]
          .filter((d) => d.originalDocumentId === where.originalDocumentId)
          .reduce((acc, d) => acc + Number(d.total), 0);
        return { _sum: { total: sum } };
      }),
      create: vi.fn(async ({ data }: any) => {
        const row = { id: crypto.randomUUID(), ...data };
        taxDocuments.set(row.id, row);
        return { ...row };
      }),
    },
  };

  const prisma: any = {
    ...tx,
    $transaction: vi.fn(async (fn: any) => fn(tx)),
    _state: { customers, settings, transactions, subscriptionPayments, releasedHolds, rechargeOrders, taxDocuments },
  };
  return prisma;
}

describe('Super Admin Reports, Wallet Liability, GST & Tax Documents Contract', () => {
  let prisma: ReturnType<typeof createReportsAndGstPrisma>;
  let app: express.Express;
  let taxService: TaxDocumentService;
  let superAdminToken: string;
  let bizAdminToken: string;

  beforeEach(() => {
    prisma = createReportsAndGstPrisma();
    const billingService = new BillingService(() => prisma);
    const billingController = new BillingController(billingService);
    taxService = new TaxDocumentService(() => prisma);
    const authenticate = createAuthenticateJwt(TEST_ENV);

    app = express();
    app.use(express.json());

    const billingRouter = express.Router();
    billingRouter.use(authenticate, requireRoles(ACTIVE_ROLES.SUPER_ADMIN));
    billingRouter.get('/reports', (req, res, next) => billingController.reports(req, res).catch(next));
    addTaxAdminRoutes(billingRouter, taxService);
    app.use('/api/v1/billing', billingRouter);

    const walletRouter = express.Router();
    walletRouter.use((req: any, _res, next) => {
      req.user = { userId: BIZ_ADMIN_ID, role: 'CUSTOMER_ADMIN', customerId: CUST_1 };
      req.tenantCustomerId = CUST_1;
      next();
    });
    addTaxWorkspaceRoutes(walletRouter, taxService);
    app.use('/api/v1/wallet', walletRouter);

    app.use(createErrorHandler(pino({ level: 'silent' })));

    superAdminToken = signAccessToken(
      { sub: SUPER_ADMIN_ID, role: 'SUPER_ADMIN', dashboardTier: 'SUPER_ADMIN', email: 'sa@crm.test', customerId: null },
      TEST_ENV
    );
    bizAdminToken = signAccessToken(
      { sub: BIZ_ADMIN_ID, role: 'CUSTOMER_ADMIN', dashboardTier: 'CUSTOMER_ADMIN', email: 'biz@acme.test', customerId: CUST_1 },
      TEST_ENV
    );
  });

  it('computes GST inclusive/exclusive quotes, CGST/SGST vs IGST splits, and skips GST when unconfigured', () => {
    // Unconfigured GST -> no tax applied
    expect(quoteRecharge(DEFAULT_GST_SETTINGS, 'INR', 1000)).toEqual({
      payable: 1000,
      walletCredit: 1000,
      snapshot: null,
    });

    // Exclusive 18% GST: wallet gets 1000, customer pays 1180
    const exclSettings: GstSettings = { ...DEFAULT_GST_SETTINGS, gstRatePercent: 18, sacCode: '998314', taxMode: 'EXCLUSIVE' };
    const excl = quoteRecharge(exclSettings, 'INR', 1000);
    expect(excl).toMatchObject({ payable: 1180, walletCredit: 1000 });
    expect(excl.snapshot).toMatchObject({ taxableValue: 1000, taxAmount: 180, total: 1180 });

    // Inclusive 18% GST: customer pays 1180, wallet gets 1180, taxableValue 1000, tax 180
    const inclSettings: GstSettings = { ...DEFAULT_GST_SETTINGS, gstRatePercent: 18, sacCode: '998314', taxMode: 'INCLUSIVE' };
    const incl = quoteRecharge(inclSettings, 'INR', 1180);
    expect(incl).toMatchObject({ payable: 1180, walletCredit: 1180 });
    expect(incl.snapshot).toMatchObject({ taxableValue: 1000, taxAmount: 180, total: 1180 });

    // Intra-state (Delhi 07 -> Delhi 07) => CGST + SGST; Inter-state (Delhi 07 -> Maharashtra 27) => IGST
    expect(splitTax(180, '07', '07')).toEqual({ cgst: 90, sgst: 90, igst: 0 });
    expect(splitTax(180, '07', '27')).toEqual({ cgst: 0, sgst: 0, igst: 180 });
  });

  it('persists unique invoices, prevents duplicates, enforces credit note cap, and isolates tenant PDF access', async () => {
    const gstCfg: GstSettings = { ...DEFAULT_GST_SETTINGS, gstRatePercent: 18, sacCode: '998314', taxMode: 'EXCLUSIVE' };
    const quote = quoteRecharge(gstCfg, 'INR', 1000);

    prisma._state.rechargeOrders.set('order_inv_1', {
      orderReference: 'order_inv_1',
      customerId: CUST_1,
      status: 'Paid',
      currency: 'INR',
      amount: '1180.0000',
      taxSnapshot: quote.snapshot,
      transaction: { id: 'tx-inv-1', gatewayReference: 'pay_inv_1' },
    });

    const inv1 = await taxService.issueForOrder('order_inv_1', new Date('2026-06-15T10:00:00Z'));
    expect(inv1).not.toBeNull();
    expect(inv1!.number).toBe('INV/26-27/000001');
    expect(Number(inv1!.taxAmount)).toBe(180);

    // Duplicate call returns exact same invoice without issuing a second number
    const invDup = await taxService.issueForOrder('order_inv_1', new Date('2026-06-15T10:05:00Z'));
    expect(invDup!.id).toBe(inv1!.id);
    expect(prisma._state.taxDocuments.size).toBe(1);

    // Partial credit note succeeds; over-crediting beyond remaining invoice total is rejected
    const cn = await taxService.issueCreditNote(inv1!.id, 590, 'Partial refund', { now: new Date('2026-06-16T10:00:00Z') });
    expect(cn.number).toBe('CN/26-27/000001');
    expect(Number(cn.taxAmount)).toBe(90);

    await expect(taxService.issueCreditNote(inv1!.id, 600, 'Too much')).rejects.toThrow(/At most 590\.00/);

    // Tenant isolation: CUST_1 can download its own PDF; CUST_2's document cannot be accessed by CUST_1
    const ownPdf = await request(app).get(`/api/v1/wallet/tax-documents/${inv1!.id}/pdf`);
    expect(ownPdf.status).toBe(200);
    expect(ownPdf.headers['content-type']).toContain('application/pdf');

    prisma._state.rechargeOrders.set('order_inv_2', {
      orderReference: 'order_inv_2',
      customerId: CUST_2,
      status: 'Paid',
      currency: 'INR',
      amount: '1180.0000',
      taxSnapshot: quote.snapshot,
      transaction: { id: 'tx-inv-2', gatewayReference: 'pay_inv_2' },
    });
    const invCust2 = await taxService.issueForOrder('order_inv_2', new Date('2026-06-15T10:00:00Z'));
    const otherPdf = await request(app).get(`/api/v1/wallet/tax-documents/${invCust2!.id}/pdf`);
    expect(otherPdf.status).toBe(404);
  });

  it('returns accurate revenue, wallet liability (total/reserved/available), GST summary, subscription summary, and filters', async () => {
    const gstCfg: GstSettings = { ...DEFAULT_GST_SETTINGS, gstRatePercent: 18, sacCode: '998314', taxMode: 'EXCLUSIVE' };
    await taxService.saveSettings(gstCfg);

    const inRange = new Date('2026-06-15T10:00:00Z');
    prisma._state.transactions.push(
      // Recharge (liability, NOT platform revenue)
      { id: 't1', customerId: CUST_1, type: 'Recharge', entryType: 'Recharge', amount: '1000.00', status: 'Success', createdAt: inRange },
      // WhatsApp Marketing debit (platformFee=1.00, metaCostInfo=0.80 -> only 1.00 is revenue)
      {
        id: 't2',
        customerId: CUST_1,
        type: 'Deduction',
        entryType: 'Debit',
        category: 'Marketing',
        quantity: 2,
        amount: '2.00',
        status: 'Success',
        rateSnapshot: { platformFee: 1.0, metaCostInfo: 0.8, countryCode: 'IN' },
        createdAt: inRange,
      },
      // Failed message refund (reduces net WA platform fee & net msg count)
      {
        id: 't3',
        customerId: CUST_1,
        type: 'Credit',
        entryType: 'Refund',
        category: 'Marketing',
        quantity: 1,
        amount: '1.00',
        status: 'Success',
        rateSnapshot: { countryCode: 'IN' },
        createdAt: inRange,
      },
      // LeadFinder search debit (separate from WA messages)
      {
        id: 't4',
        customerId: CUST_1,
        type: 'Deduction',
        entryType: 'Debit',
        category: 'LeadFinder_Search',
        quantity: 1,
        amount: '2.00',
        status: 'Success',
        rateSnapshot: { platformFee: 2.0 },
        createdAt: inRange,
      },
      // Super Admin manual credit adjustment (separate from revenue & refunds)
      {
        id: 't5',
        customerId: CUST_1,
        type: 'Credit',
        entryType: 'Adjustment',
        paymentMethod: 'Admin Adjustment',
        amount: '50.00',
        status: 'Success',
        createdAt: inRange,
      }
    );

    prisma._state.subscriptionPayments.push(
      { id: 's1', customerId: CUST_1, netAmount: '1999.00', discountAmount: '0.00', currency: 'INR', months: 1, paymentMode: 'Online', status: 'Approved', createdAt: inRange },
      { id: 's2', customerId: CUST_2, netAmount: '1999.00', discountAmount: '200.00', currency: 'INR', months: 1, paymentMode: 'Offline', status: 'Pending', createdAt: inRange },
      { id: 's3', customerId: CUST_2, netAmount: '1999.00', discountAmount: '0.00', currency: 'INR', months: 1, paymentMode: 'Offline', status: 'Rejected', createdAt: inRange }
    );

    // Persisted invoice (180 GST: 90 CGST + 90 SGST) and credit note (90 GST: 45 CGST + 45 SGST)
    prisma._state.taxDocuments.set('doc1', {
      id: 'doc1',
      type: 'INVOICE',
      customerId: CUST_1,
      taxableValue: '1000.00',
      taxAmount: '180.00',
      total: '1180.00',
      snapshot: { cgst: 90, sgst: 90, igst: 0 },
      issuedAt: inRange,
    });
    prisma._state.taxDocuments.set('doc2', {
      id: 'doc2',
      type: 'CREDIT_NOTE',
      customerId: CUST_1,
      taxableValue: '500.00',
      taxAmount: '90.00',
      total: '590.00',
      snapshot: { cgst: 45, sgst: 45, igst: 0 },
      issuedAt: inRange,
    });

    const res = await request(app)
      .get('/api/v1/billing/reports?startDate=2026-06-01&endDate=2026-06-30')
      .set('Authorization', `Bearer ${superAdminToken}`);

    expect(res.status).toBe(200);
    expect(res.body.data.summary).toMatchObject({
      subscriptionRevenue: 1999,
      totalWalletBalance: 700,
      totalReservedBalance: 35,
      totalAvailableBalance: 665,
      walletRechargesLiability: 1000,
      grossPlatformFeeRevenue: 2,
      failedMessageRefunds: 1,
      netPlatformFeeRevenue: 1,
      billedMessages: 1,
      searchQueries: 1,
      netSearchRevenue: 2,
      manualCreditAdjustments: 50,
      informationalMetaCost: 1.6,
    });
    expect(res.body.data.gstSummary).toMatchObject({
      configured: true,
      gstRatePercent: 18,
      taxMode: 'EXCLUSIVE',
      invoiceCount: 1,
      creditNoteCount: 1,
      invoicedGst: 180,
      creditedGst: 90,
      netGst: 90,
      cgst: 45,
      sgst: 45,
      igst: 0,
    });
    expect(res.body.data.subscriptionSummary).toMatchObject({
      activeSubscriptions: 1,
      expiredSubscriptions: 1,
      pendingPayments: 1,
      approvedOnlinePayments: 1,
      approvedOfflinePayments: 0,
      rejectedPayments: 1,
    });

    // Customer-filtered report isolates CUST_1
    const cust1Res = await request(app)
      .get(`/api/v1/billing/reports?customerId=${CUST_1}`)
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(cust1Res.status).toBe(200);
    expect(cust1Res.body.data.byBusiness).toHaveLength(1);
    expect(cust1Res.body.data.byBusiness[0]).toMatchObject({
      customerId: CUST_1,
      walletBalance: 500,
      reservedBalance: 25,
      availableBalance: 475,
    });
  });

  it('rejects invalid date ranges (400) and blocks non-Super Admin access (403)', async () => {
    const badRange = await request(app)
      .get('/api/v1/billing/reports?startDate=2026-07-01&endDate=2026-06-01')
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(badRange.status).toBe(400);

    const forbiddenReports = await request(app)
      .get('/api/v1/billing/reports')
      .set('Authorization', `Bearer ${bizAdminToken}`);
    expect(forbiddenReports.status).toBe(403);

    const forbiddenGst = await request(app)
      .get('/api/v1/billing/gst-settings')
      .set('Authorization', `Bearer ${bizAdminToken}`);
    expect(forbiddenGst.status).toBe(403);
  });
});
