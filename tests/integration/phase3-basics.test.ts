import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { keyHasScope, licenseBlockReason } from '../../src/modules/ingest/apiKeyAccess';
import { applyNewLeadSettings } from '../../src/modules/leads/leadAutomation';
import { ConversationsService } from '../../src/modules/conversations/conversations.service';
import { buildMetaTemplateComponents } from '../../src/modules/templates/templateMeta';
import { buildTemplateSendComponents } from '../../src/modules/templates/templateSend';
import { parseEnv } from '../../src/config/env';

const env = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
});

describe('existing templates send exactly as before', () => {
  const send = (template: Record<string, unknown>, extras: Record<string, string> = {}, body = ['Asha']) =>
    buildTemplateSendComponents({ template, bodyParameters: body, resolveExtra: (key) => extras[key] });
  const bodyComponent = { type: 'body', parameters: [{ type: 'text', text: 'Asha' }] };

  it('text header, body and static buttons', () => {
    expect(send({ category: 'Utility', header: { type: 'TEXT', text: 'Hello' }, buttons: [{ type: 'QUICK_REPLY', text: 'Ok' }] }))
      .toEqual({ ok: true, components: [bodyComponent] });
  });

  it('media header synced from Meta still takes the campaign link', () => {
    expect(send({ category: 'Marketing', header: { format: 'IMAGE', text: '' } }, { header_media: 'https://x.test/a.png' }))
      .toEqual({
        ok: true,
        components: [{ type: 'header', parameters: [{ type: 'image', image: { link: 'https://x.test/a.png' } }] }, bodyComponent],
      });
  });

  it('an OTP template made here sends its code in the body and the copy button', () => {
    const buttons = [{ type: 'URL', text: 'Copy code', url: 'https://www.whatsapp.com/otp/code/?code=otp{{1}}' }];
    expect(send({ category: 'Authentication', header: null, buttons }, {}, ['4821'])).toEqual({
      ok: true,
      components: [
        { type: 'body', parameters: [{ type: 'text', text: '4821' }] },
        { type: 'button', sub_type: 'url', index: expect.anything(), parameters: [{ type: 'text', text: '4821' }] },
      ],
    });
  });
});

describe('WA-2 components submitted to Meta', () => {
  it('uses the sample handle for a media header', () => {
    const [header] = buildMetaTemplateComponents({
      category: 'Utility', header: { format: 'DOCUMENT', handle: 'h1' }, body: 'Hi', footer: null, buttons: [], variables: [],
    });
    expect(header).toEqual({ type: 'HEADER', format: 'DOCUMENT', example: { header_handle: ['h1'] } });
  });

  it("sends Meta's fixed OTP shape for authentication", () => {
    expect(
      buildMetaTemplateComponents({
        category: 'Authentication', header: null, body: '{{1}} is your verification code. For your security, do not share this code.',
        footer: 'This code expires in 10 minutes.', buttons: [{ type: 'URL', text: 'Copy code' }], variables: [],
      })
    ).toEqual([
      { type: 'BODY', add_security_recommendation: true },
      { type: 'FOOTER', code_expiration_minutes: 10 },
      { type: 'BUTTONS', buttons: [{ type: 'OTP', otp_type: 'COPY_CODE', text: 'Copy code' }] },
    ]);
  });
});

describe('INT-2 key access', () => {
  it('blocks only a clearly inactive or expired license; unscoped keys keep full access', () => {
    expect(licenseBlockReason(null)).toBeNull();
    expect(licenseBlockReason({ status: 'Active', expiresAt: null })).toBeNull();
    expect(licenseBlockReason({ status: 'Revoked' })).toMatch(/revoked/);
    expect(licenseBlockReason({ status: 'Active', expiresAt: new Date(Date.now() - 1000) })).toMatch(/expired/);
    expect(keyHasScope(null, 'events:write')).toBe(true);
    expect(keyHasScope(['contacts:write'], 'events:write')).toBe(false);
  });
});

describe('WA-5 24 hour window', () => {
  it('refuses free text when the customer has not written for over a day', async () => {
    const create = vi.fn();
    const prisma = {
      conversation: {
        findFirst: async () => ({ id: 'c1', customerId: 't1', channel: 'WhatsApp', optedOut: false, lastInboundAt: new Date(Date.now() - 25 * 3_600_000) }),
      },
      message: { create },
    } as unknown as PrismaClient;
    const service = new ConversationsService(() => prisma, env);
    await expect(
      service.sendMessage('c1', { messageType: 'text', body: 'hi', isInternalNote: false }, {
        userId: 'u', role: 'CUSTOMER_ADMIN' as never, dashboardTier: 'CUSTOMER_ADMIN' as never, tenantCustomerId: 't1',
      })
    ).rejects.toThrow(/24-hour/);
    expect(create).not.toHaveBeenCalled();
  });
});

describe('LD-4 workspace setting', () => {
  const lead = { id: 'l1', customerId: 't1', name: 'Asha', phone: '+919800000001' };
  const run = async (brandingConfig: unknown) => {
    const fireEventTrigger = vi.fn().mockResolvedValue({});
    const $transaction = vi.fn().mockResolvedValue({ assignedTo: null, reason: 'no_eligible_agents' });
    const prisma = { customer: { findFirst: async () => ({ brandingConfig }) }, $transaction } as unknown as PrismaClient;
    await applyNewLeadSettings(prisma, lead, { automations: { fireEventTrigger } as never });
    return { fireEventTrigger, $transaction };
  };

  it('does nothing when off (the default)', async () => {
    const off = await run({ quietHours: {} });
    expect(off.$transaction).not.toHaveBeenCalled();
    expect(off.fireEventTrigger).not.toHaveBeenCalled();
  });

  it('assigns and starts the follow-up when on', async () => {
    const on = await run({ leadAutomation: true });
    expect(on.$transaction).toHaveBeenCalledTimes(1);
    expect(on.fireEventTrigger).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'lead.created', duplicateKey: 'lead.created:l1' }));
  });
});
