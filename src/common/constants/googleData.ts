/** LF-3: lead/contact/business sources whose name, phone and address came from Google. */
/** Scraper results saved as a Place ID only (LF-2). Older 'Google Maps Scraper' rows hold full data. */
export const SCRAPER_PLACE_ID_SOURCE = 'Google Scraper (Place ID)';

export const GOOGLE_DATA_SOURCES = [
  'Google Places API',
  'Google Maps Scraper',
  'Google Places',
  SCRAPER_PLACE_ID_SOURCE,
];

export function isGoogleDataSource(source: string | null | undefined): boolean {
  return GOOGLE_DATA_SOURCES.includes(String(source));
}
