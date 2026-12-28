/** LF-3: lead/contact/business sources whose name, phone and address came from Google. */
export const GOOGLE_DATA_SOURCES = ['Google Places API', 'Google Maps Scraper', 'Google Places'];

export function isGoogleDataSource(source: string | null | undefined): boolean {
  return GOOGLE_DATA_SOURCES.includes(String(source));
}
