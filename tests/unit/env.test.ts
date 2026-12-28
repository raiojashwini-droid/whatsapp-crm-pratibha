import { describe, expect, it } from 'vitest';
import { parseEnv } from '../../src/config/env';

describe('Environment Validation (Zod)', () => {
  it('applies safe defaults when optional variables are omitted', () => {
    const parsed = parseEnv({});
    expect(parsed.NODE_ENV).toBe('development');
    expect(parsed.PORT).toBe(4000);
    expect(parsed.API_PREFIX).toBe('/api/v1');
    expect(parsed.CORS_ORIGINS).toEqual(['http://localhost:3000']);
    expect(parsed.LOG_LEVEL).toBe('info');
  });

  it('parses comma-separated CORS_ORIGINS and custom port', () => {
    const parsed = parseEnv({
      NODE_ENV: 'production',
      PORT: '4500',
      API_PREFIX: '/api/v1',
      CORS_ORIGINS: 'http://localhost:3000, https://crm.example.com',
    });
    expect(parsed.PORT).toBe(4500);
    expect(parsed.CORS_ORIGINS).toEqual(['http://localhost:3000', 'https://crm.example.com']);
  });

  it('rejects invalid PORT and invalid API_PREFIX', () => {
    expect(() => parseEnv({ PORT: '99999' })).toThrow();
    expect(() => parseEnv({ API_PREFIX: 'api/v1' })).toThrow();
  });

  it('treats empty or whitespace-only optional and defaulted variables as unset', () => {
    const parsed = parseEnv({
      NODE_ENV: '',
      PORT: '   ',
      API_PREFIX: '',
      CORS_ORIGINS: '  ',
      DATABASE_URL: '',
      REDIS_URL: '   ',
      JWT_ACCESS_EXPIRES_IN: '',
      JWT_REFRESH_EXPIRES_IN: '',
      APP_PUBLIC_URL: '',
      OPENAI_API_KEY: '',
      GOOGLE_SCRAPER_URL: '',
    });
    expect(parsed.NODE_ENV).toBe('development');
    expect(parsed.PORT).toBe(4000);
    expect(parsed.API_PREFIX).toBe('/api/v1');
    expect(parsed.CORS_ORIGINS).toEqual(['http://localhost:3000']);
    expect(parsed.DATABASE_URL).toBeUndefined();
    expect(parsed.REDIS_URL).toBeUndefined();
    expect(parsed.JWT_ACCESS_EXPIRES_IN).toBe('15m');
    expect(parsed.JWT_REFRESH_EXPIRES_IN).toBe('7d');
    expect(parsed.APP_PUBLIC_URL).toBe('http://localhost:4000');
    expect(parsed.OPENAI_API_KEY).toBeUndefined();
    expect(parsed.GOOGLE_SCRAPER_URL).toBeUndefined();
  });
});
