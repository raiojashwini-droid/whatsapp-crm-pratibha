/**
 * Longest-prefix E.164 calling code to ISO 3166-1 alpha-2 country code resolver.
 * Used for country-wise WhatsApp platform fee resolution based on the recipient's phone number.
 */
const CALLING_CODE_PREFIXES: Array<[string, string]> = [
  ['971', 'AE'],
  ['966', 'SA'],
  ['974', 'QA'],
  ['973', 'BH'],
  ['968', 'OM'],
  ['965', 'KW'],
  ['977', 'NP'],
  ['94', 'LK'],
  ['92', 'PK'],
  ['91', 'IN'],
  ['90', 'TR'],
  ['880', 'BD'],
  ['86', 'CN'],
  ['84', 'VN'],
  ['82', 'KR'],
  ['81', 'JP'],
  ['66', 'TH'],
  ['65', 'SG'],
  ['64', 'NZ'],
  ['63', 'PH'],
  ['62', 'ID'],
  ['61', 'AU'],
  ['60', 'MY'],
  ['55', 'BR'],
  ['52', 'MX'],
  ['49', 'DE'],
  ['44', 'GB'],
  ['41', 'CH'],
  ['39', 'IT'],
  ['34', 'ES'],
  ['33', 'FR'],
  ['31', 'NL'],
  ['27', 'ZA'],
  ['20', 'EG'],
  ['7', 'RU'],
  ['1', 'US'],
];

export function normalizeCountryCode(code?: string | null): string | null {
  const trimmed = code?.trim().toUpperCase();
  if (!trimmed) return null;
  return /^[A-Z]{2}$/.test(trimmed) ? trimmed : null;
}

export function resolveCountryCodeFromPhone(phone?: string | null): string | null {
  if (!phone) return null;
  const digits = phone.replace(/\D/g, '');
  if (!digits) return null;
  for (const [prefix, iso] of CALLING_CODE_PREFIXES) {
    if (digits.startsWith(prefix)) {
      return iso;
    }
  }
  return null;
}
