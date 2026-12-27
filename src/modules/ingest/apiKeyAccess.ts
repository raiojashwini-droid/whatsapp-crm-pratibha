/** INT-2: what a workspace API key may do, and when its workspace license blocks it. */
export const API_KEY_SCOPES = ['events:write', 'contacts:write'] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

/** Keys without stored scopes (all keys issued before scopes existed) keep full access. */
export function keyHasScope(scopes: unknown, scope: ApiKeyScope): boolean {
  return !Array.isArray(scopes) || scopes.includes(scope);
}

/**
 * Why a key must be refused, or null. A workspace with no license record is not blocked here:
 * only a license that is clearly inactive or expired is.
 */
export function licenseBlockReason(
  license: { status?: string; expiresAt?: Date | null } | null | undefined,
  now: Date = new Date()
): string | null {
  if (!license) return null;
  if (license.status && license.status !== 'Active') {
    return 'External integration license is inactive or revoked';
  }
  if (license.expiresAt && license.expiresAt <= now) {
    return 'External integration license has expired';
  }
  return null;
}
