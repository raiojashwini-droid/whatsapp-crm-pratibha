import type { PrismaClient } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MetaGraphClient } from '../../src/common/services/metaGraphClient';
import { encryptSecret } from '../../src/common/utils/crypto';
import { parseEnv } from '../../src/config/env';
import { createTemplateDtoSchema } from '../../src/modules/templates/templates.dto';
import {
  TemplatesService,
  upsertMetaTemplatesForCustomer,
} from '../../src/modules/templates/templates.service';

const env = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: 'test-encryption-key-with-at-least-32-chars',
});
const CUST = '11111111-1111-4111-8111-111111111111';
const actor = { userId: 'u1', role: 'CUSTOMER_ADMIN' as const, tenantCustomerId: CUST };

type Reply = { status?: number; body: unknown };
type Call = { method: string; url: string; body?: Record<string, unknown> };

function setup(row: Record<string, unknown>, replies: Reply[], connected = true) {
  const tpl: Record<string, unknown> = {
    id: 't1',
    customerId: CUST,
    metaTemplateId: null,
    name: 'order_update',
    title: 'Order Update',
    category: 'Utility',
    language: 'en_US',
    status: 'Draft',
    header: null,
    body: 'Hi {{1}}, order {{2}} is ready.',
    footer: null,
    variables: ['Aarav', 'A-100'],
    buttons: [],
    deletedAt: null,
    ...row,
  };
  const calls: Call[] = [];
  const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({
      method: init.method ?? 'GET',
      url,
      ...(init.body ? { body: JSON.parse(init.body as string) as Record<string, unknown> } : {}),
    });
    const reply = replies.shift();
    if (!reply) throw new Error(`Unexpected Meta call: ${init.method} ${url}`);
    const status = reply.status ?? 200;
    return { ok: status < 400, status, headers: { get: () => null }, json: async () => reply.body };
  });
  const create = vi.fn();
  const prisma = {
    whatsAppTemplate: {
      findFirst: async () => tpl,
      create,
      update: async ({ data }: { data: Record<string, unknown> }) => Object.assign(tpl, data),
    },
    channelAccount: {
      findFirst: async () =>
        connected ? { wabaId: 'waba-1', accessTokenEncrypted: encryptSecret('tok', env) } : null,
    },
  } as unknown as PrismaClient;
  const client = new MetaGraphClient(env, fetchMock as unknown as typeof fetch);
  return { tpl, calls, prisma, create, service: new TemplatesService(() => prisma, env, client) };
}

const remote = (over: Record<string, unknown> = {}) => ({
  body: {
    id: 'm1',
    name: 'order_update',
    language: 'en_US',
    status: 'APPROVED',
    category: 'UTILITY',
    components: [{ type: 'BODY', text: 'Hi' }],
    ...over,
  },
});

describe('WhatsApp templates on Meta', () => {
  let live: Record<string, unknown>;
  beforeEach(() => {
    live = { metaTemplateId: 'm1', status: 'Approved' };
  });

  it('creates with a locale code, TEXT header format and variable samples', async () => {
    const s = setup({ language: 'English (US)', header: { type: 'TEXT', text: 'Order' } }, [
      { body: { id: 'm9', status: 'PENDING' } },
    ]);
    const saved = await s.service.submit('t1', actor);
    expect(s.calls[0]?.body).toEqual({
      name: 'order_update',
      category: 'UTILITY',
      language: 'en_US',
      components: [
        { type: 'HEADER', format: 'TEXT', text: 'Order' },
        {
          type: 'BODY',
          text: 'Hi {{1}}, order {{2}} is ready.',
          example: { body_text: [['Aarav', 'A-100']] },
        },
      ],
    });
    expect(saved).toMatchObject({ status: 'Pending', metaTemplateId: 'm9', language: 'en_US' });
    expect(
      createTemplateDtoSchema.parse({
        name: 'ab',
        title: 'ab',
        category: 'Utility',
        language: 'Hindi',
        body: 'x',
      }).language
    ).toBe('hi');
  });

  it('does not pretend to submit when WhatsApp is not connected', async () => {
    const s = setup({}, [], false);
    await expect(s.service.submit('t1', actor)).rejects.toThrow(/not connected/);
    expect(s.tpl.status).toBe('Draft');
  });

  it('sends an approved template edit to Meta and stores the new status', async () => {
    const s = setup(live, [remote(), { body: { success: true } }, remote({ status: 'PENDING' })]);
    await s.service.update('t1', { body: 'Hello {{1}}, order {{2}} shipped.' }, actor);
    expect(s.calls.map((c) => c.method)).toEqual(['GET', 'POST', 'GET']);
    expect(s.calls[1]?.url).toMatch(/\/m1$/);
    expect(s.calls[1]?.body).not.toHaveProperty('category');
    expect(s.tpl).toMatchObject({ status: 'Pending', body: 'Hello {{1}}, order {{2}} shipped.' });
  });

  it('keeps a title-only change local', async () => {
    const s = setup(live, []);
    await s.service.update('t1', { title: 'New', body: s.tpl.body as string, header: null }, actor);
    expect(s.calls).toHaveLength(0);
    expect(s.tpl).toMatchObject({ title: 'New', status: 'Approved' });
  });

  it.each([
    ['status under review', { status: 'PENDING' }, { body: 'New' }, /PENDING/],
    ['approved category change', {}, { category: 'Marketing' as const }, /category/],
    ['image header', { components: [{ type: 'HEADER', format: 'IMAGE' }] }, { body: 'New' }, /Manager/],
    ['carousel', { components: [{ type: 'CAROUSEL' }] }, { body: 'New' }, /Manager/],
  ])('refuses an edit Meta would reject or damage: %s', async (_n, over, dto, message) => {
    const s = setup(live, [remote(over)]);
    const before = { ...s.tpl };
    await expect(s.service.update('t1', dto, actor)).rejects.toThrow(message);
    expect(s.calls).toHaveLength(1);
    expect(s.tpl).toEqual(before);
  });

  it('shows the Meta explanation and keeps local content when the edit fails', async () => {
    const s = setup(live, [
      remote(),
      { status: 400, body: { error: { message: 'Invalid', code: 100, error_user_msg: 'Edit limit reached' } } },
    ]);
    await expect(s.service.update('t1', { body: 'New' }, actor)).rejects.toMatchObject({
      statusCode: 400,
      message: 'Meta: Edit limit reached',
    });
    expect(s.tpl.body).toBe('Hi {{1}}, order {{2}} is ready.');
  });

  it('resubmits a rejected template as an edit', async () => {
    const s = setup({ metaTemplateId: 'm1', status: 'Rejected' }, [
      remote({ status: 'REJECTED' }),
      { body: { success: true } },
      remote({ status: 'PENDING' }),
    ]);
    await s.service.submit('t1', actor);
    expect(s.calls[1]?.url).toMatch(/\/m1$/);
    expect(s.tpl.status).toBe('Pending');
  });

  it('rejects variables with gaps before calling Meta', async () => {
    const s = setup({ body: 'Hi {{1}} {{3}}' }, []);
    await expect(s.service.submit('t1', actor)).rejects.toThrow(/without gaps/);
  });

  it('deletes one language on Meta, then locally', async () => {
    const s = setup(live, [{ body: { success: true } }]);
    await s.service.softDelete('t1', actor);
    expect(s.calls[0]?.method).toBe('DELETE');
    expect(s.calls[0]?.url).toContain('/waba-1/message_templates?hsm_id=m1&name=order_update');
    expect(s.tpl.deletedAt).toBeInstanceOf(Date);
  });

  it('keeps the template when Meta refuses, but removes it when already gone there', async () => {
    const err = { status: 400, body: { error: { message: 'nope', code: 100 } } };
    const refused = setup(live, [err, remote()]);
    await expect(refused.service.softDelete('t1', actor)).rejects.toThrow('Meta: nope');
    expect(refused.tpl.deletedAt).toBeNull();

    const gone = setup(live, [err, err]);
    await gone.service.softDelete('t1', actor);
    expect(gone.tpl.deletedAt).toBeInstanceOf(Date);
  });

  it('does not restore a deleted template while Meta still lists it as pending deletion', async () => {
    const deletedAt = new Date();
    const s = setup({ ...live, deletedAt }, []);
    await upsertMetaTemplatesForCustomer(s.prisma, CUST, [
      { id: 'm1', name: 'order_update', language: 'en_US', status: 'PENDING_DELETION', category: 'UTILITY' },
    ]);
    expect(s.tpl.deletedAt).toBe(deletedAt);
    expect(s.create).not.toHaveBeenCalled();
  });

  it('sends HEADER/BODY/FOOTER/BUTTONS (never type: TEXT at components[0]) for Utility text-header templates', async () => {
    const dto = createTemplateDtoSchema.parse({
      name: 'utility_text_header_test',
      title: 'Utility Text Header Test',
      category: 'Utility',
      language: 'en_US',
      header: { type: 'TEXT', text: 'hello' },
      body: 'Hi {{1}}, your order {{2}} is confirmed.',
      footer: 'Reply STOP to opt out',
      variables: ['Aarav', 'ORD-42'],
      buttons: [{ type: 'QUICK_REPLY', text: 'View Details' }],
    });

    const s = setup(
      {
        id: 't-new',
        name: dto.name,
        title: dto.title,
        category: dto.category,
        language: dto.language,
        header: dto.header,
        body: dto.body,
        footer: dto.footer,
        variables: dto.variables,
        buttons: dto.buttons,
      },
      [{ body: { id: 'meta-tpl-123', status: 'PENDING' } }]
    );

    await s.service.submit('t-new', actor);
    const sentBody = s.calls[0]?.body;
    console.log('META_SUBMIT_JSON:', JSON.stringify(sentBody));

    const components = (sentBody?.components ?? []) as Array<Record<string, unknown>>;
    expect(components[0]).toEqual({ type: 'HEADER', format: 'TEXT', text: 'hello' });
    expect(components[1]).toEqual({
      type: 'BODY',
      text: 'Hi {{1}}, your order {{2}} is confirmed.',
      example: { body_text: [['Aarav', 'ORD-42']] },
    });
    expect(components[2]).toEqual({ type: 'FOOTER', text: 'Reply STOP to opt out' });
    expect(components[3]).toEqual({
      type: 'BUTTONS',
      buttons: [{ type: 'QUICK_REPLY', text: 'View Details' }],
    });
  });

  it('uses header.sample for header_text, sends dynamic URL button example, and enforces body variable placement & length limits on submit', async () => {
    const s = setup(
      {
        id: 't-samples',
        header: { type: 'TEXT', text: 'Hello {{1}}', sample: 'HeaderPerson' },
        body: 'Order {{1}} is confirmed.',
        footer: 'Thanks',
        variables: ['ORD-99'],
        buttons: [
          { type: 'URL', text: 'Track Order', url: 'https://example.com/{{1}}', example: ['https://example.com/ORD-99'] },
          { type: 'URL', text: 'Home', url: 'https://example.com', example: ['should-strip'] },
        ],
      },
      [{ body: { id: 'm-samples', status: 'PENDING' } }]
    );

    await s.service.submit('t-samples', actor);
    const comps = (s.calls[0]?.body?.components ?? []) as Array<Record<string, unknown>>;
    expect(comps[0]).toEqual({
      type: 'HEADER',
      format: 'TEXT',
      text: 'Hello {{1}}',
      example: { header_text: ['HeaderPerson'] },
    });
    expect(comps[3]).toEqual({
      type: 'BUTTONS',
      buttons: [
        { type: 'URL', text: 'Track Order', url: 'https://example.com/{{1}}', example: ['https://example.com/ORD-99'] },
        { type: 'URL', text: 'Home', url: 'https://example.com' },
      ],
    });

    // Reject missing dynamic URL button example
    await expect(
      setup({ buttons: [{ type: 'URL', text: 'Track', url: 'https://example.com/{{1}}' }] }, []).service.submit('t1', actor)
    ).rejects.toThrow(/example URL/i);

    // Reject body starting, ending, or having adjacent variables (except Authentication)
    await expect(setup({ body: '{{1}} is ready.' }, []).service.submit('t1', actor)).rejects.toThrow(/cannot start/i);
    await expect(setup({ body: 'Ready for {{1}}' }, []).service.submit('t1', actor)).rejects.toThrow(/cannot end/i);
    await expect(setup({ body: 'Hi {{1}}{{2}}!' }, []).service.submit('t1', actor)).rejects.toThrow(/adjacent/i);

    // Authentication category still works even though body starts with {{1}}
    const authSetup = setup(
      { category: 'Authentication', body: '{{1}} is your verification code.', footer: 'Expires in 5 minutes', buttons: [{ type: 'OTP', text: 'Copy' }] },
      [{ body: { id: 'm-auth', status: 'PENDING' } }]
    );
    await expect(authSetup.service.submit('t1', actor)).resolves.toBeDefined();

    // Enforce length limits: header 60, footer 60, button text 25
    await expect(
      setup({ header: { type: 'TEXT', text: 'a'.repeat(61) } }, []).service.submit('t1', actor)
    ).rejects.toThrow(/60 characters/);
    await expect(
      setup({ footer: 'b'.repeat(61) }, []).service.submit('t1', actor)
    ).rejects.toThrow(/60 characters/);
    await expect(
      setup({ buttons: [{ type: 'QUICK_REPLY', text: 'c'.repeat(26) }] }, []).service.submit('t1', actor)
    ).rejects.toThrow(/25 characters/);
  });
});
