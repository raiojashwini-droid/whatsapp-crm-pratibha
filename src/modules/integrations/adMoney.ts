/**
 * Meta takes and returns budgets in each currency's smallest unit. These currencies have
 * offset 1; every other currency has offset 100.
 * https://developers.facebook.com/docs/marketing-api/currencies
 */
const WHOLE_UNIT_CURRENCIES = new Set([
  'CLP', 'COP', 'CRC', 'HUF', 'IDR', 'ISK', 'JPY', 'KRW', 'PYG', 'TWD', 'VND',
]);

export function metaCurrencyOffset(currency: string): 1 | 100 {
  return WHOLE_UNIT_CURRENCIES.has(currency.toUpperCase()) ? 1 : 100;
}

export function metaFromMinor(value: string | number | undefined, currency: string): number {
  return Number(value ?? 0) / metaCurrencyOffset(currency);
}

export function metaToMinor(amount: number, currency: string): number {
  return Math.round(amount * metaCurrencyOffset(currency));
}

/** Whether the currency can express this amount exactly. */
export function fitsCurrency(amount: number, currency: string): boolean {
  const minor = amount * metaCurrencyOffset(currency);
  return Math.abs(minor - Math.round(minor)) < 1e-6;
}
