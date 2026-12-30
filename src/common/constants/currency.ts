/**
 * WL-4: the wallet currencies. A workspace has one, and nothing is ever converted between them.
 */
export const WALLET_CURRENCIES = ['INR', 'USD', 'GBP', 'EUR'] as const;
export type WalletCurrency = (typeof WALLET_CURRENCIES)[number];

const SYMBOLS: Record<string, string> = { INR: '₹', USD: '$', GBP: '£', EUR: '€' };

export const currencySymbol = (currency: string) => SYMBOLS[currency] ?? `${currency} `;

export const formatMoney = (value: number, currency = 'INR') =>
  `${currencySymbol(currency)}${value.toFixed(2)}`;
