import type { PrismaClient } from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACTIVE_ROLES } from '../../src/common/constants/roles';
import { encryptSecret } from '../../src/common/utils/crypto';
import { DEFAULT_QUIET_HOURS } from '../../src/common/utils/quietDefaults';
import { getEnv } from '../../src/config/env';
import { AiAgentService } from '../../src/modules/ai-agent/aiAgent.service';
import { runAiTool } from '../../src/modules/ai-agent/aiTools';
import { AiProviderRegistry } from '../../src/modules/ai-agent/providers/aiProvider.registry';
import { AutomationsService } from '../../src/modules/automations/automations.service';
import type { TelegramDispatchService } from '../../src/modules/campaigns/telegramDispatch.service';
import { GoogleService } from '../../src/modules/google/google.service';
import { WebhooksService } from '../../src/modules/webhooks/webhooks.service';
import type { WhatsAppDispatchService } from '../../src/modules/whatsapp/whatsappDispatch.service';
import { memoryPrisma, type Row } from '../helpers/memoryPrisma';

const CUST = '00000000-0000-4000-8000-000000000101';
const USER = '00000000-0000-4000-8000-000000000201';
const T1 = '11111111-1111-4111-8111-111111111111';
const T_MEDIA = '22222222-2222-4222-8222-222222222222';
const BIZ = '33333333-3333-4333-8333-333333333333';
const PHONE = '+919876500001';
const actor = { userId: USER, role: ACTIVE_ROLES.CUSTOMER_ADMIN, tenantCustomerId: CUST };

const ist = (date: string, time: string) => new Date(`${date}T${time}:00+05:30`);
const day = (date: string) => new Date(`${date}T00:00:00Z`);

afterEach(() => {
  DEFAULT_QUIET_HOURS.enabled = false;
  vi.useRealTimers();
});

describe('Item 1: shared AutomationsService for new-lead follow-ups & missing dispatch failure logging', () => {
  it('logs Failed (not Success) when dispatch service is unavailable and does not burn duplicateKey', async () => {
    const db = memoryPrisma({
      customer: [{ id: CUST, brandingConfig: { quietHours: { enabled: false } } }],
      contact: [{ id: 'k1', customerId: CUST, name: 'Asha', phone: PHONE, consentStatus: 'Opted_In' }],
      automation: [
        {
          id: 'rule-lead',
          customerId: CUST,
          name: 'New Lead Welcome',
          type: 'lead.created',
          triggerType: 'EVENT_RELATIVE',
          status: 'Active',
          conditions: { eventType: 'lead.created' },
          templateId: null,
        },
      ],
    });

    const noDispatch = new AutomationsService(() => db.prisma);
    const failedRes = await noDispatch.fireEventTrigger({
      customerId: CUST,
      eventType: 'lead.created',
      recipientName: 'Asha',
      recipientPhone: PHONE,
      duplicateKey: 'lead.created:L1',
      variables: { name: 'Asha' },
    });

    expect(failedRes).toMatchObject({ matchedRules: 1, executed: 0, failed: 1 });
    expect(db.rows('automationExecution')).toHaveLength(1);
    expect(db.rows('automationExecution')[0]).toMatchObject({
      status: 'Failed',
      reason: 'Dispatch service unavailable in current context',
    });

    // A later run with real dispatch must still send because Failed does not block duplicates.
    const sendDirectMessage = vi.fn(async () => ({ ok: true }));
    const withDispatch = new AutomationsService(
      () => db.prisma,
      { sendDirectMessage } as unknown as WhatsAppDispatchService
    );
    const okRes = await withDispatch.fireEventTrigger({
      customerId: CUST,
      eventType: 'lead.created',
      recipientName: 'Asha',
      recipientPhone: PHONE,
      duplicateKey: 'lead.created:L1',
      variables: { name: 'Asha' },
    });
    expect(okRes).toMatchObject({ matchedRules: 1, executed: 1, failed: 0 });
    expect(sendDirectMessage).toHaveBeenCalledTimes(1);
  });

  it('passes shared AutomationsService from WebhooksService for Click-to-WhatsApp leads and enforces consent', async () => {
    const db = memoryPrisma({
      customer: [{ id: CUST, brandingConfig: { leadAutomation: true, quietHours: { enabled: false } } }],
      channelAccount: [
        {
          id: 'ch1',
          customerId: CUST,
          channelType: 'WhatsApp',
          status: 'connected',
          phoneNumberId: 'pn-1',
        },
      ],
      automation: [
        {
          id: 'rule-lead',
          customerId: CUST,
          name: 'Lead Welcome',
          type: 'lead.created',
          triggerType: 'EVENT_RELATIVE',
          status: 'Active',
          conditions: { eventType: 'lead.created' },
          templateId: null,
        },
      ],
      contact: [{ id: 'k1', customerId: CUST, name: 'Riya', phone: PHONE, consentStatus: 'Opted_In' }],
    });

    const sendDirectMessage = vi.fn(async () => ({ ok: true }));
    const automations = new AutomationsService(
      () => db.prisma,
      { sendDirectMessage } as unknown as WhatsAppDispatchService
    );
    const webhooks = new WebhooksService(() => db.prisma, getEnv());
    webhooks.setAutomationsService(automations);

    await webhooks.processMetaWebhook({
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: 'pn-1' },
                contacts: [{ wa_id: '919876500001', profile: { name: 'Riya' } }],
                messages: [
                  {
                    id: 'wamid.ctwa.1',
                    from: '919876500001',
                    timestamp: String(Math.floor(Date.now() / 1000)),
                    type: 'text',
                    text: { body: 'Interested in pricing' },
                    referral: {
                      source_type: 'ad',
                      source_id: 'ad-123',
                      headline: 'Spring Offer',
                      ctwa_clid: 'clid-123',
                    },
                  },
                ],
              },
            },
          ],
        },
      ],
    });

    expect(sendDirectMessage).toHaveBeenCalledTimes(1);
    expect(db.rows('automationExecution').some((e) => e.status === 'Success')).toBe(true);
  });

  it('passes shared AutomationsService from GoogleService when importing opted-in leads', async () => {
    const db = memoryPrisma({
      customer: [{ id: CUST, brandingConfig: { leadAutomation: true, quietHours: { enabled: false } } }],
      contact: [{ id: 'k1', customerId: CUST, name: 'Clinic', phone: PHONE, consentStatus: 'Opted_In' }],
      automation: [
        {
          id: 'rule-lead',
          customerId: CUST,
          name: 'Lead Welcome',
          type: 'lead.created',
          triggerType: 'EVENT_RELATIVE',
          status: 'Active',
          conditions: { eventType: 'lead.created' },
          templateId: null,
        },
      ],
      googleExtractedBusiness: [
        {
          id: BIZ,
          customerId: CUST,
          name: 'Sunrise Clinic',
          phone: PHONE,
          email: null,
          source: 'Google Scraper',
          status: 'Extracted',
          rating: null,
          category: 'Clinic',
          website: null,
          city: 'Pune',
        },
      ],
    });

    const sendDirectMessage = vi.fn(async () => ({ ok: true }));
    const automations = new AutomationsService(
      () => db.prisma,
      { sendDirectMessage } as unknown as WhatsAppDispatchService
    );
    const google = new GoogleService(() => db.prisma, getEnv());
    google.setAutomationsService(automations);

    await google.importBusinessesToLeads(
      CUST,
      {
        businessIds: [BIZ],
        duplicateStrategy: 'skip',
        optInRecorded: true,
        optInText: 'Opted in via web form',
      },
      USER
    );

    expect(sendDirectMessage).toHaveBeenCalledTimes(1);
    expect(db.rows('automationExecution')[0]).toMatchObject({ status: 'Success' });
  });

  it('passes shared AutomationsService from AiAgentService (WhatsApp & Telegram) and runAiTool', async () => {
    const env = { ...getEnv(), OPENAI_API_KEY: 'sk-test-1234567890' };
    const db = memoryPrisma({
      customer: [{ id: CUST, brandingConfig: { leadAutomation: true, quietHours: { enabled: false } } }],
      aiAgentConfig: [
        {
          id: 'ai1',
          customerId: CUST,
          agentEnabled: true,
          automationEnabled: true,
          selectedProvider: 'chatgpt',
          autoFallbackEnabled: false,
          monthlySpendCapUsd: 100,
          apiKeyEncrypted: encryptSecret('sk-test-key-1234567890', env),
          settings: { aiTools: { enabled: false } },
        },
      ],
      contact: [
        {
          id: 'k1',
          customerId: CUST,
          name: 'Asha',
          phone: PHONE,
          channel: 'WhatsApp',
          consentStatus: 'Opted_In',
        },
        {
          id: 'k2',
          customerId: CUST,
          name: 'TG Lead',
          phone: '5550101234',
          channel: 'Telegram',
          telegramChatId: '5550101234',
          consentStatus: 'Opted_In',
        },
      ],
      conversation: [
        {
          id: 'conv-wa',
          customerId: CUST,
          channel: 'WhatsApp',
          externalContactId: '919876500001',
          optedOut: false,
          aiPaused: false,
          handoverStatus: 'None',
        },
        {
          id: 'conv-tg',
          customerId: CUST,
          channel: 'Telegram',
          channelAccountId: 'tg-acc-1',
          externalContactId: '5550101234',
          optedOut: false,
          aiPaused: false,
          handoverStatus: 'None',
        },
      ],
      channelAccount: [
        {
          id: 'tg-acc-1',
          customerId: CUST,
          channelType: 'Telegram',
          status: 'connected',
          botTokenEncrypted: encryptSecret('123456:TEST_BOT_TOKEN', env),
        },
      ],
      automation: [
        {
          id: 'rule-wa',
          customerId: CUST,
          name: 'WA Lead Welcome',
          type: 'lead.created',
          triggerType: 'EVENT_RELATIVE',
          status: 'Active',
          conditions: { eventType: 'lead.created' },
          templateId: null,
        },
        {
          id: 'rule-tg',
          customerId: CUST,
          name: 'TG Lead Welcome',
          type: 'lead.created',
          triggerType: 'EVENT_RELATIVE',
          status: 'Active',
          conditions: { eventType: 'lead.created', channel: 'Telegram', telegramText: 'Welcome {{name}}!' },
          templateId: null,
        },
      ],
    });

    const sendDirectMessage = vi.fn(async () => ({ ok: true }));
    const sendAutomationMessage = vi.fn(async () => ({ ok: true as const }));
    const automations = new AutomationsService(
      () => db.prisma,
      { sendDirectMessage } as unknown as WhatsAppDispatchService,
      { telegram: { sendAutomationMessage } as unknown as Pick<TelegramDispatchService, 'sendAutomationMessage'> }
    );

    const providerRegistry = new AiProviderRegistry('gpt-4o-mini');
    providerRegistry.register({
      id: 'chatgpt',
      generateCompletion: async () => ({
        reply: 'Sure, our team will reach out! [LEAD_QUALIFIED: Interested in Pro plan]',
        model: 'gpt-4o-mini',
        promptTokens: 10,
        completionTokens: 10,
        estimatedCostUsd: 0.001,
      }),
    });
    const telegramClient = {
      sendMessage: vi.fn(async () => ({ messageId: 101, chatId: '5550101234' })),
    };

    const aiAgent = new AiAgentService(
      () => db.prisma,
      env,
      providerRegistry,
      { sendDirectMessage: vi.fn(async () => ({ ok: true })) } as unknown as WhatsAppDispatchService,
      telegramClient as never
    );
    aiAgent.setAutomationsService(automations);

    await aiAgent.handleInboundWhatsAppMessage({
      customerId: CUST,
      conversationId: 'conv-wa',
      fromPhone: PHONE,
      bodyText: 'I want the Pro plan',
      aiPaused: false,
      optedOut: false,
    });
    expect(sendDirectMessage).toHaveBeenCalledTimes(1);

    await aiAgent.handleInboundTelegramMessage({
      customerId: CUST,
      channelAccountId: 'tg-acc-1',
      conversationId: 'conv-tg',
      chatId: '5550101234',
      bodyText: 'Tell me about Pro plan',
      aiPaused: false,
      optedOut: false,
    });
    expect(sendAutomationMessage).toHaveBeenCalledTimes(1);
    expect(sendAutomationMessage).toHaveBeenCalledWith(
      expect.objectContaining({ customerId: CUST, chatId: '5550101234', text: 'Welcome TG Lead!' })
    );

    // Also verify runAiTool capture_lead passes params.automations directly
    const toolFire = vi.fn(async () => ({ matchedRules: 1, executed: 1, skipped: 0, failed: 0 }));
    db.rows('contact').push({
      id: 'k3',
      customerId: CUST,
      name: 'Maya',
      phone: '+919876500009',
      channel: 'WhatsApp',
      consentStatus: 'Opted_In',
      deletedAt: null,
    });
    db.rows('conversation').push({
      id: 'conv-tool',
      customerId: CUST,
      channel: 'WhatsApp',
      externalContactId: '919876500009',
      optedOut: false,
      deletedAt: null,
    });

    const outcome = await runAiTool({
      prisma: db.prisma,
      customerId: CUST,
      conversationId: 'conv-tool',
      settings: { enabled: true },
      call: { id: 'tc1', name: 'capture_lead', arguments: JSON.stringify({ requirement: 'Demo request' }) },
      now: new Date(),
      automations: { fireEventTrigger: toolFire },
    });
    expect(outcome).toMatchObject({ kind: 'result', leadCaptured: true });
    expect(toolFire).toHaveBeenCalledTimes(1);
  });
});

describe('Item 3: customer_since custom reminder uses workspace timezone calendar day while invoice_due/plan_expiry stay strict', () => {
  const createAndActivateCustom = async (
    service: AutomationsService,
    key: string,
    repeat: 'once' | 'yearly',
    at: Date
  ) => {
    const rule = (await service.create(
      {
        name: `Custom ${key}`,
        type: 'x',
        triggerType: 'EVENT_RELATIVE',
        status: 'Draft',
        conditions: {
          recipe: {
            kind: 'custom',
            dateField: { source: 'builtin', key },
            repeat,
            sendTime: '10:00',
            reminders: [
              {
                offsetDays: 0,
                templateId: T1,
                variableMappings: { '1': { source: 'name' }, '2': { source: 'date' } },
              },
            ],
          },
        },
      } as never,
      actor
    )) as Row;
    vi.useFakeTimers({ now: at, toFake: ['Date'] });
    await service.update(rule.id, { status: 'Active' } as never, actor);
    vi.useRealTimers();
    return rule;
  };

  it('compares customer_since by calendar day in Asia/Kolkata vs America/New_York', async () => {
    // 2027-03-09T20:00:00Z is 2027-03-10 01:30 in Asia/Kolkata, and 2027-03-09 15:00 in America/New_York.
    const joinedAt = new Date('2027-03-09T20:00:00Z');

    const istDb = memoryPrisma({
      customer: [{ id: CUST, brandingConfig: { timezone: 'Asia/Kolkata', quietHours: { enabled: false } } }],
      contact: [
        {
          id: 'k1',
          customerId: CUST,
          name: 'Asha',
          phone: PHONE,
          customerSince: joinedAt,
          consentStatus: 'Opted_In',
        },
      ],
      whatsAppTemplate: [
        { id: T1, customerId: CUST, name: 'tpl', body: 'Hi {{1}}, {{2}}', status: 'Approved', category: 'Utility' },
      ],
    });
    const istSend = vi.fn(async () => ({ ok: true }));
    const istService = new AutomationsService(
      () => istDb.prisma,
      { sendDirectMessage: istSend } as unknown as WhatsAppDispatchService
    );
    await createAndActivateCustom(istService, 'customer_since', 'yearly', ist('2027-03-01', '08:00'));

    await istService.processDueScheduledJobs(ist('2027-03-09', '10:00'));
    expect(istSend).not.toHaveBeenCalled();

    await istService.processDueScheduledJobs(ist('2027-03-10', '10:00'));
    expect(istSend).toHaveBeenCalledTimes(1);
    expect((istSend.mock.calls[0] as unknown as [Row])[0].body).toBe('Hi Asha, 2027-03-10');

    // Repeats on 2028-03-10 in IST
    await istService.processDueScheduledJobs(ist('2028-03-10', '10:00'));
    expect(istSend).toHaveBeenCalledTimes(2);

    // Same timestamp in America/New_York belongs to 2027-03-09
    const nyDb = memoryPrisma({
      customer: [{ id: CUST, brandingConfig: { timezone: 'America/New_York', quietHours: { enabled: false } } }],
      contact: [
        {
          id: 'k1',
          customerId: CUST,
          name: 'Asha',
          phone: PHONE,
          customerSince: joinedAt,
          consentStatus: 'Opted_In',
        },
      ],
      whatsAppTemplate: [
        { id: T1, customerId: CUST, name: 'tpl', body: 'Hi {{1}}, {{2}}', status: 'Approved', category: 'Utility' },
      ],
    });
    const nySend = vi.fn(async () => ({ ok: true }));
    const nyService = new AutomationsService(
      () => nyDb.prisma,
      { sendDirectMessage: nySend } as unknown as WhatsAppDispatchService
    );
    await createAndActivateCustom(nyService, 'customer_since', 'once', new Date('2027-03-01T13:00:00Z'));

    // 2027-03-09 10:00 EST (UTC-5) = 2027-03-09T15:00:00Z
    await nyService.processDueScheduledJobs(new Date('2027-03-09T15:00:00Z'));
    expect(nySend).toHaveBeenCalledTimes(1);
    expect((nySend.mock.calls[0] as unknown as [Row])[0].body).toBe('Hi Asha, 2027-03-09');

    await nyService.processDueScheduledJobs(new Date('2027-03-10T15:00:00Z'));
    expect(nySend).toHaveBeenCalledTimes(1);
  });

  it('keeps strict UTC-midnight date checks for invoice_due and plan_expiry', async () => {
    const nonMidnight = new Date('2027-03-10T11:30:00Z');
    const invDb = memoryPrisma({
      customer: [{ id: CUST, brandingConfig: { timezone: 'Asia/Kolkata', quietHours: { enabled: false } } }],
      contact: [{ id: 'k1', customerId: CUST, name: 'Asha', phone: PHONE, consentStatus: 'Opted_In' }],
      paymentInvoice: [
        {
          id: 'inv1',
          customerId: CUST,
          contactId: 'k1',
          phone: PHONE,
          invoiceNumber: 'INV-1',
          dueDate: nonMidnight,
          status: 'Pending',
          totalAmount: 500,
          paidAmount: 0,
          outstandingAmount: 500,
          currency: 'INR',
        },
      ],
      whatsAppTemplate: [
        { id: T1, customerId: CUST, name: 'tpl', body: 'Hi {{1}}, {{2}}', status: 'Approved', category: 'Utility' },
      ],
    });
    const invSend = vi.fn(async () => ({ ok: true }));
    const invService = new AutomationsService(
      () => invDb.prisma,
      { sendDirectMessage: invSend } as unknown as WhatsAppDispatchService
    );
    await createAndActivateCustom(invService, 'invoice_due', 'once', ist('2027-03-01', '08:00'));
    await invService.processDueScheduledJobs(ist('2027-03-10', '10:00'));
    expect(invSend).not.toHaveBeenCalled();
    expect(invDb.rows('automationExecution')[0]?.reason).toMatch(/date is missing or unclear/);

    const planDb = memoryPrisma({
      customer: [{ id: CUST, brandingConfig: { timezone: 'Asia/Kolkata', quietHours: { enabled: false } } }],
      contact: [{ id: 'k1', customerId: CUST, name: 'Asha', phone: PHONE, consentStatus: 'Opted_In' }],
      contactMembership: [
        {
          id: 'mem1',
          customerId: CUST,
          contactId: 'k1',
          planName: 'Gold',
          expiryDate: nonMidnight,
          status: 'ACTIVE',
        },
      ],
      whatsAppTemplate: [
        { id: T1, customerId: CUST, name: 'tpl', body: 'Hi {{1}}, {{2}}', status: 'Approved', category: 'Utility' },
      ],
    });
    const planSend = vi.fn(async () => ({ ok: true }));
    const planService = new AutomationsService(
      () => planDb.prisma,
      { sendDirectMessage: planSend } as unknown as WhatsAppDispatchService
    );
    await createAndActivateCustom(planService, 'plan_expiry', 'once', ist('2027-03-01', '08:00'));
    await planService.processDueScheduledJobs(ist('2027-03-10', '10:00'));
    expect(planSend).not.toHaveBeenCalled();
    expect(planDb.rows('automationExecution')[0]?.reason).toMatch(/date is missing or unclear/);
  });
});

describe('Item 4 & Item 5: Appointment confirmation during quiet hours & media/button templates on recipes', () => {
  it('sends ONLY appointment confirmation during quiet hours, holding reminders and birthday recipes', async () => {
    DEFAULT_QUIET_HOURS.enabled = true;
    const db = memoryPrisma({
      customer: [{ id: CUST, brandingConfig: { timezone: 'Asia/Kolkata' } }],
      contact: [
        {
          id: 'k1',
          customerId: CUST,
          name: 'Asha',
          phone: PHONE,
          dateOfBirth: day('1990-03-10'),
          consentStatus: 'Opted_In',
        },
      ],
      whatsAppTemplate: [
        { id: T1, customerId: CUST, name: 'tpl', body: 'Hi {{1}}', status: 'Approved', category: 'Utility' },
      ],
    });
    const sendDirectMessage = vi.fn(async () => ({ ok: true }));
    const service = new AutomationsService(
      () => db.prisma,
      { sendDirectMessage } as unknown as WhatsAppDispatchService
    );

    const activateRecipe = async (recipe: Row, at: Date) => {
      const rule = (await service.create(
        { name: recipe.kind, type: 'x', triggerType: 'EVENT_RELATIVE', status: 'Draft', conditions: { recipe } } as never,
        actor
      )) as Row;
      vi.useFakeTimers({ now: at, toFake: ['Date'] });
      await service.update(rule.id, { status: 'Active' } as never, actor);
      vi.useRealTimers();
    };

    const msg = { templateId: T1, variableMappings: { '1': { source: 'name' } } };
    await activateRecipe(
      {
        kind: 'appointment',
        confirmation: { enabled: true, ...msg },
        early: { enabled: true, hoursBefore: 24, ...msg },
        late: { enabled: true, hoursBefore: 2, ...msg },
      },
      ist('2027-03-01', '12:00')
    );
    await activateRecipe({ kind: 'birthday', sendTime: '00:30', ...msg }, ist('2027-03-01', '12:00'));

    // Appointment booked at 22:00 IST (during 21:00–09:00 quiet hours) for next morning 08:30 IST.
    // Its 2h reminder would fall at 06:30 IST (also inside quiet hours) and must NOT go during quiet hours.
    await db.prisma.appointment.create({
      data: {
        customerId: CUST,
        contactId: 'k1',
        customerName: 'Asha',
        phone: PHONE,
        appointmentType: 'Consultation',
        scheduledDate: '2027-03-10',
        scheduledTime: '08:30',
        timezone: 'Asia/Kolkata',
        status: 'Scheduled',
        createdAt: ist('2027-03-09', '22:00'),
      },
    });

    // At 22:01 IST (quiet hours): ONLY confirmation sends.
    await service.processDueScheduledJobs(ist('2027-03-09', '22:01'));
    expect(sendDirectMessage).toHaveBeenCalledTimes(1);

    // At 06:30 IST (quiet hours, 2h before 08:30 appointment & after 00:30 birthday sendTime):
    // neither the 2h reminder nor the birthday recipe may send during quiet hours.
    await service.processDueScheduledJobs(ist('2027-03-10', '06:30'));
    expect(sendDirectMessage).toHaveBeenCalledTimes(1);

    // At 09:00 IST (quiet hours end): birthday recipe sends once.
    await service.processDueScheduledJobs(ist('2027-03-10', '09:00'));
    expect(sendDirectMessage).toHaveBeenCalledTimes(2);
  });

  it('activates and dispatches a recipe using an image-header + dynamic URL button template', async () => {
    const db = memoryPrisma({
      customer: [{ id: CUST, brandingConfig: { timezone: 'Asia/Kolkata', quietHours: { enabled: false } } }],
      contact: [
        {
          id: 'k1',
          customerId: CUST,
          name: 'Asha',
          phone: PHONE,
          dateOfBirth: day('1990-03-10'),
          consentStatus: 'Opted_In',
        },
      ],
      whatsAppTemplate: [
        {
          id: T_MEDIA,
          customerId: CUST,
          name: 'bday_banner',
          body: 'Happy birthday {{1}}!',
          header: { format: 'IMAGE', handle: 'h:123' },
          buttons: [{ type: 'URL', text: 'Claim Gift', url: 'https://shop.example.com/{{1}}' }],
          status: 'Approved',
          category: 'Marketing',
        },
      ],
    });
    const sendDirectMessage = vi.fn(async () => ({ ok: true }));
    const service = new AutomationsService(
      () => db.prisma,
      { sendDirectMessage } as unknown as WhatsAppDispatchService
    );

    const rule = (await service.create(
      {
        name: 'Media Birthday',
        type: 'recipe_birthday',
        triggerType: 'SCHEDULE_ANNUAL',
        status: 'Draft',
        conditions: {
          recipe: {
            kind: 'birthday',
            sendTime: '09:00',
            templateId: T_MEDIA,
            variableMappings: { '1': { source: 'name' } },
          },
        },
      } as never,
      actor
    )) as Row;

    // Without header_media / button_0, activation is blocked.
    await expect(service.update(rule.id, { status: 'Active' } as never, actor)).rejects.toThrow();

    // Save TemplateExtraFields mappings (header_media + button_0) and activate.
    vi.useFakeTimers({ now: ist('2027-03-09', '12:00'), toFake: ['Date'] });
    await service.update(
      rule.id,
      {
        status: 'Active',
        conditions: {
          recipe: {
            kind: 'birthday',
            sendTime: '09:00',
            templateId: T_MEDIA,
            variableMappings: {
              '1': { source: 'name' },
              header_media: { source: 'custom', customValue: 'https://cdn.example.com/bday.jpg', fallback: '' },
              button_0: { source: 'custom', customValue: 'vip-2027', fallback: '' },
            },
          },
        },
      } as never,
      actor
    );
    vi.useRealTimers();

    await service.processDueScheduledJobs(ist('2027-03-10', '09:00'));
    expect(sendDirectMessage).toHaveBeenCalledTimes(1);
    const call = (sendDirectMessage.mock.calls[0] as unknown as [Row])[0];
    expect(call.templateComponents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'header',
          parameters: [{ type: 'image', image: { link: 'https://cdn.example.com/bday.jpg' } }],
        }),
        expect.objectContaining({
          type: 'button',
          sub_type: 'url',
          index: '0',
          parameters: [{ type: 'text', text: 'vip-2027' }],
        }),
      ])
    );
  });
});
