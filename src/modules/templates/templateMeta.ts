import { isDeepStrictEqual } from 'node:util';
import { BadRequestError } from '../../common/errors/AppError';
import type { MetaTemplateSummary } from '../../common/services/metaGraphClient';

/** Display labels older versions of the UI stored instead of Meta locale codes. */
const LANGUAGE_LABEL_TO_CODE: Record<string, string> = {
  'english (us)': 'en_US',
  'english (uk)': 'en_GB',
  english: 'en',
  spanish: 'es',
  hindi: 'hi',
  arabic: 'ar',
  french: 'fr',
  german: 'de',
};

export function normalizeTemplateLanguage(language: string): string {
  const trimmed = language.trim();
  return LANGUAGE_LABEL_TO_CODE[trimmed.toLowerCase()] ?? trimmed;
}

export interface TemplateContent {
  category: string;
  header: unknown;
  body: string;
  footer: string | null;
  variables: unknown;
  buttons: unknown;
}

interface NormalizedHeader {
  format: string;
  text: string;
  sample?: string;
  handle?: string;
}

function normalizeHeader(header: unknown): NormalizedHeader | null {
  if (!header || typeof header !== 'object') return null;
  // The UI stores { type: 'TEXT' }, Meta sync stores { format: 'TEXT' }
  const raw = header as {
    type?: unknown;
    format?: unknown;
    text?: unknown;
    sample?: unknown;
    handle?: unknown;
  };
  const format = String(raw.format ?? raw.type ?? 'TEXT').toUpperCase();
  const text = typeof raw.text === 'string' ? raw.text.trim() : '';
  const sample = typeof raw.sample === 'string' ? raw.sample.trim() : '';
  if (format === 'TEXT' && !text) return null;
  return {
    format,
    text,
    ...(sample ? { sample } : {}),
    ...(typeof raw.handle === 'string' && raw.handle ? { handle: raw.handle } : {}),
  };
}

function normalizeButtons(buttons: unknown): Array<Record<string, unknown>> {
  return Array.isArray(buttons) ? (buttons as Array<Record<string, unknown>>) : [];
}

function prepareMetaButtons(buttons: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return buttons.map((btn, idx) => {
    const type = String(btn.type ?? '').toUpperCase();
    const text = typeof btn.text === 'string' ? btn.text.trim() : '';
    if (text.length > 25) {
      throw new BadRequestError(`Button ${idx + 1} text can be at most 25 characters`);
    }
    if (type !== 'URL') return btn;
    const url = typeof btn.url === 'string' ? btn.url.trim() : '';
    const hasVar = /\{\{\s*\d+\s*\}\}/.test(url);
    if (!hasVar) {
      const { example: _unused, ...rest } = btn;
      return rest;
    }
    const rawEx = Array.isArray(btn.example) ? btn.example[0] : btn.example;
    const ex = typeof rawEx === 'string' ? rawEx.trim() : '';
    if (!ex) {
      throw new BadRequestError(`Provide an example URL for dynamic URL button "${text || idx + 1}"`);
    }
    return { ...btn, example: [ex] };
  });
}

function sampleValues(variables: unknown): string[] {
  if (!Array.isArray(variables)) return [];
  return variables.map((v) => {
    if (typeof v === 'string') return v;
    const sample = (v as { sample?: unknown } | null)?.sample;
    return typeof sample === 'string' ? sample : '';
  });
}

/** Returns how many {{n}} placeholders the text has; Meta requires 1..n without gaps. */
function countPlaceholders(text: string, label: string): number {
  const tokens = [...text.matchAll(/\{\{\s*([^{}]*?)\s*\}\}/g)].map((m) => m[1] ?? '');
  if (tokens.some((t) => !/^\d+$/.test(t))) {
    throw new BadRequestError(`${label} variables must be numbered, like {{1}} and {{2}}`);
  }
  const keys = [...new Set(tokens.map(Number))].sort((a, b) => a - b);
  if (keys.some((key, idx) => key !== idx + 1)) {
    throw new BadRequestError(`${label} variables must be in order without gaps: {{1}}, {{2}}, {{3}}`);
  }
  return keys.length;
}

const MEDIA_HEADER_FORMATS = ['IMAGE', 'VIDEO', 'DOCUMENT'];

/**
 * Meta writes the text of authentication (OTP) templates itself; only the security line, the expiry
 * and the copy-code button label are ours to choose.
 */
function buildAuthenticationComponents(tpl: TemplateContent): unknown[] {
  const minutes = Number(/(\d+)\s*minute/i.exec(tpl.footer ?? '')?.[1]);
  if (minutes && minutes > 90) throw new BadRequestError('Code expiry can be at most 90 minutes');
  const label = normalizeButtons(tpl.buttons)[0]?.text;
  return [
    { type: 'BODY', add_security_recommendation: /do not share/i.test(tpl.body) },
    ...(minutes ? [{ type: 'FOOTER', code_expiration_minutes: minutes }] : []),
    {
      type: 'BUTTONS',
      buttons: [{ type: 'OTP', otp_type: 'COPY_CODE', ...(typeof label === 'string' ? { text: label } : {}) }],
    },
  ];
}

export function buildMetaTemplateComponents(tpl: TemplateContent): unknown[] {
  if (tpl.category === 'Authentication') return buildAuthenticationComponents(tpl);
  const samples = sampleValues(tpl.variables);
  const sampleAt = (idx: number) => samples[idx]?.trim() || `Sample ${idx + 1}`;
  const components: unknown[] = [];

  const header = normalizeHeader(tpl.header);
  if (header && header.format !== 'TEXT') {
    if (!MEDIA_HEADER_FORMATS.includes(header.format)) {
      throw new BadRequestError('This header type can only be changed in WhatsApp Manager');
    }
    if (!header.handle) {
      throw new BadRequestError(`Choose a sample ${header.format.toLowerCase()} file for the header`);
    }
    components.push({ type: 'HEADER', format: header.format, example: { header_handle: [header.handle] } });
  } else if (header) {
    if (header.text.length > 60) {
      throw new BadRequestError('Header text can be at most 60 characters');
    }
    const headerVars = countPlaceholders(header.text, 'Header');
    if (headerVars > 1) {
      throw new BadRequestError('Template header can contain only one variable');
    }
    components.push({
      type: 'HEADER',
      format: 'TEXT',
      text: header.text,
      ...(headerVars === 1 ? { example: { header_text: [header.sample || sampleAt(0)] } } : {}),
    });
  }

  const bodyVars = countPlaceholders(tpl.body, 'Body');
  const trimmedBody = tpl.body.trim();
  if (/^\{\{\s*\d+\s*\}\}/.test(trimmedBody)) {
    throw new BadRequestError('Template body cannot start with a variable');
  }
  if (/\{\{\s*\d+\s*\}\}$/.test(trimmedBody)) {
    throw new BadRequestError('Template body cannot end with a variable');
  }
  if (/\{\{\s*\d+\s*\}\}\s*\{\{\s*\d+\s*\}\}/.test(trimmedBody)) {
    throw new BadRequestError('Template body cannot have adjacent variables without text between them');
  }

  components.push({
    type: 'BODY',
    text: tpl.body,
    ...(bodyVars > 0
      ? { example: { body_text: [Array.from({ length: bodyVars }, (_, i) => sampleAt(i))] } }
      : {}),
  });

  if (tpl.footer?.trim()) {
    const footerText = tpl.footer.trim();
    if (footerText.length > 60) {
      throw new BadRequestError('Footer text can be at most 60 characters');
    }
    components.push({ type: 'FOOTER', text: footerText });
  }

  const buttons = prepareMetaButtons(normalizeButtons(tpl.buttons));
  if (buttons.length > 0) {
    components.push({ type: 'BUTTONS', buttons });
  }
  return components;
}

export function hasTemplateContentChanged(before: TemplateContent, after: TemplateContent): boolean {
  if (before.category !== after.category) return true;
  if (before.body !== after.body) return true;
  if ((before.footer ?? '').trim() !== (after.footer ?? '').trim()) return true;
  if (!isDeepStrictEqual(normalizeHeader(before.header), normalizeHeader(after.header))) return true;
  if (!isDeepStrictEqual(normalizeButtons(before.buttons), normalizeButtons(after.buttons))) return true;
  // Templates synced before samples were stored have none: that alone is not an edit
  return (
    Array.isArray(before.variables) &&
    !isDeepStrictEqual(sampleValues(before.variables), sampleValues(after.variables))
  );
}

/** Body sample values Meta returns with a template, in {{1}}, {{2}} order. */
export function extractBodySamples(remote: MetaTemplateSummary): string[] | undefined {
  const body = remote.components?.find((c) => c.type?.toUpperCase() === 'BODY');
  const row = body?.example?.body_text?.[0];
  if (!Array.isArray(row) || row.length === 0) return undefined;
  return row.map((v) => String(v).slice(0, 255));
}

const EDITABLE_STATUSES = ['APPROVED', 'REJECTED', 'PAUSED'];
const EDITABLE_COMPONENTS = ['HEADER', 'BODY', 'FOOTER', 'BUTTONS'];

/**
 * Meta replaces all components on edit, so anything this CRM does not store would be lost.
 * Refuse those templates instead of silently stripping them.
 */
export function assertRemoteTemplateEditable(
  remote: MetaTemplateSummary,
  nextCategory: string,
  nextHeader?: unknown
): void {
  const status = (remote.status || '').toUpperCase();
  if (!EDITABLE_STATUSES.includes(status)) {
    throw new BadRequestError(
      `Meta does not allow editing this template while its status is ${status || 'unknown'}. Try again after the review is complete.`
    );
  }
  if (status === 'APPROVED' && remote.category?.toUpperCase() !== nextCategory.toUpperCase()) {
    throw new BadRequestError(
      'Meta does not allow changing the category of an approved template. Create a new template instead.'
    );
  }
  const unsupported = (remote.components ?? []).some((c) => {
    const type = c.type?.toUpperCase();
    if (!EDITABLE_COMPONENTS.includes(type)) return true;
    // a media header survives an edit only if the new content carries the same kind of header
    const format = (c.format ?? 'TEXT').toUpperCase();
    return type === 'HEADER' && format !== 'TEXT' && normalizeHeader(nextHeader)?.format !== format;
  });
  if (unsupported || remote.category?.toUpperCase() === 'AUTHENTICATION') {
    throw new BadRequestError(
      'This template uses media, carousel or authentication content that can only be changed in WhatsApp Manager'
    );
  }
}
