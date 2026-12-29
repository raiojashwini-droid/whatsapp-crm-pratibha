import type { Prisma, PrismaClient } from '@prisma/client';
import { BadRequestError } from '../../common/errors/AppError';

export const GST_SETTING_KEY = 'billing.gst';

export type TaxMode = 'INCLUSIVE' | 'EXCLUSIVE';

export interface GstSettings {
  gstRatePercent: number | null;
  sacCode: string | null;
  taxMode: TaxMode | null;
  invoicePrefix: string;
  creditNotePrefix: string;
  seller: { name: string; gstin: string; address: string; stateCode: string };
}

/** The seller the client gave. Rate, SAC and mode have no default: nothing is issued without them. */
export const DEFAULT_GST_SETTINGS: GstSettings = {
  gstRatePercent: null,
  sacCode: null,
  taxMode: null,
  invoicePrefix: 'INV',
  creditNotePrefix: 'CN',
  seller: {
    name: 'DORFIE LABS PRIVATE LIMITED',
    gstin: '07AAKCD1032A1ZD',
    address:
      'G/F, L-38-A, Gali No 5&1, Kartar Nagar, Garhi Mandu, Shahdara, New Delhi, North East Delhi, Delhi 110053',
    stateCode: '07',
  },
};

export async function readGstSettings(db: PrismaClient | Prisma.TransactionClient): Promise<GstSettings> {
  const row = await db.platformSetting?.findUnique({ where: { key: GST_SETTING_KEY } });
  const saved = (row?.value ?? {}) as Partial<GstSettings>;
  return { ...DEFAULT_GST_SETTINGS, ...saved, seller: { ...DEFAULT_GST_SETTINGS.seller, ...saved.seller } };
}

export async function saveGstSettings(db: PrismaClient, next: GstSettings): Promise<GstSettings> {
  if (next.invoicePrefix === next.creditNotePrefix) {
    throw new BadRequestError('Invoices and credit notes need different prefixes');
  }
  const value = next as unknown as Prisma.InputJsonValue;
  await db.platformSetting.upsert({
    where: { key: GST_SETTING_KEY },
    update: { value },
    create: { key: GST_SETTING_KEY, value },
  });
  return next;
}

/** GST state codes, as used in a GSTIN's first two digits. */
const STATE_NAMES: Record<string, string> = {
  '01': 'Jammu and Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh',
  '05': 'Uttarakhand', '06': 'Haryana', '07': 'Delhi', '08': 'Rajasthan', '09': 'Uttar Pradesh',
  '10': 'Bihar', '11': 'Sikkim', '12': 'Arunachal Pradesh', '13': 'Nagaland', '14': 'Manipur',
  '15': 'Mizoram', '16': 'Tripura', '17': 'Meghalaya', '18': 'Assam', '19': 'West Bengal',
  '20': 'Jharkhand', '21': 'Odisha', '22': 'Chhattisgarh', '23': 'Madhya Pradesh', '24': 'Gujarat',
  '25': 'Daman and Diu', '26': 'Dadra and Nagar Haveli and Daman and Diu', '27': 'Maharashtra',
  '28': 'Andhra Pradesh (before division)', '29': 'Karnataka', '30': 'Goa', '31': 'Lakshadweep',
  '32': 'Kerala', '33': 'Tamil Nadu', '34': 'Puducherry', '35': 'Andaman and Nicobar Islands',
  '36': 'Telangana', '37': 'Andhra Pradesh', '38': 'Ladakh', '97': 'Other Territory',
};

/** "Maharashtra (27)"; a code we do not know is shown as it is. */
export const stateLabel = (code: string) => `${STATE_NAMES[code] ?? 'Unknown state'} (${code})`;

export const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export interface TaxSnapshot {
  mode: TaxMode;
  ratePercent: number;
  sacCode: string;
  invoicePrefix: string;
  creditNotePrefix: string;
  seller: GstSettings['seller'];
  taxableValue: number;
  taxAmount: number;
  total: number;
}

/**
 * What a recharge of `amount` costs and credits. Exclusive: GST is added on top and the wallet gets
 * `amount`. Inclusive: `amount` is paid and credited, and contains the GST.
 * GST invoices are for INR wallets only.
 */
export function quoteRecharge(settings: GstSettings, currency: string, amount: number) {
  const { gstRatePercent: ratePercent, sacCode, taxMode: mode } = settings;
  if (currency !== 'INR' || ratePercent === null || !sacCode || !mode) {
    return { payable: amount, walletCredit: amount, snapshot: null };
  }
  const taxAmount =
    mode === 'EXCLUSIVE'
      ? round2((amount * ratePercent) / 100)
      : round2((amount * ratePercent) / (100 + ratePercent));
  const total = mode === 'EXCLUSIVE' ? round2(amount + taxAmount) : amount;
  const snapshot: TaxSnapshot = {
    mode,
    ratePercent,
    sacCode,
    invoicePrefix: settings.invoicePrefix,
    creditNotePrefix: settings.creditNotePrefix,
    seller: settings.seller,
    taxableValue: round2(total - taxAmount),
    taxAmount,
    total,
  };
  return { payable: total, walletCredit: amount, snapshot };
}

/** April to March, in Indian time: 2026-27 is "26-27". */
export function financialYear(at: Date): string {
  const ist = new Date(at.getTime() + 330 * 60_000);
  const year = ist.getUTCFullYear() - (ist.getUTCMonth() < 3 ? 1 : 0);
  const two = (n: number) => String(n % 100).padStart(2, '0');
  return `${two(year)}-${two(year + 1)}`;
}

/** Same state: CGST and SGST halves. Another state: IGST. */
export function splitTax(taxAmount: number, sellerState: string, buyerState: string) {
  if (buyerState !== sellerState) return { cgst: 0, sgst: 0, igst: taxAmount };
  const cgst = round2(taxAmount / 2);
  return { cgst, sgst: round2(taxAmount - cgst), igst: 0 };
}
