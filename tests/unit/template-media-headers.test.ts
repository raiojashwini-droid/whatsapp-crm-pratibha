import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { encryptSecret } from '../../src/common/utils/crypto';
import type { AppEnv } from '../../src/config/env';
import type { MetaGraphClient } from '../../src/common/services/metaGraphClient';
import { CampaignsService } from '../../src/modules/campaigns/campaigns.service';
import { uploadMediaDtoSchema } from '../../src/modules/conversations/conversations.dto';
import { ConversationsService } from '../../src/modules/conversations/conversations.service';
import { TemplatesService } from '../../src/modules/templates/templates.service';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const USER_ID = '33333333-3333-4333-8333-333333333333';

const TEST_ENV = {
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef',
  META_APP_ID: '1234567890',
  META_GRAPH_API_VERSION: 'v27.0',
} as unknown as AppEnv;

const makeBase64OfBytes = (bytes: number) => Buffer.alloc(bytes, 1).toString('base64');

describe('Media header upload tenant scope & size limits (Items 2 & 3)', () => {
  const buildConversationsService = () => {
    const encrypted = encryptSecret('test-access-token', TEST_ENV);
    const findFirst = vi.fn().mockResolvedValue({
      phoneNumberId: 'phone-123',
      accessTokenEncrypted: encrypted,
    });
    const prisma = { channelAccount: { findFirst } } as unknown as PrismaClient;
    const uploadWhatsAppMedia = vi.fn().mockResolvedValue({ mediaId: '555666777' });
    const metaClient = { uploadWhatsAppMedia } as unknown as MetaGraphClient;
    const service = new ConversationsService(() => prisma, TEST_ENV, metaClient);
    return { service, findFirst, uploadWhatsAppMedia };
  };

  it('allows SUPER_ADMIN to pass customerId in uploadMediaDtoSchema and uploads for that tenant', async () => {
    const { service, findFirst } = buildConversationsService();
    const dto = uploadMediaDtoSchema.parse({
      customerId: TENANT_B,
      fileName: 'banner.png',
      mimeType: 'image/png',
      dataBase64: makeBase64OfBytes(1024),
    });

    const res = await service.uploadWhatsAppMedia(dto, {
      userId: USER_ID,
      role: ACTIVE_ROLES.SUPER_ADMIN,
      dashboardTier: DASHBOARD_TIERS.SUPER_ADMIN,
      tenantCustomerId: null,
    });

    expect(res.mediaId).toBe('555666777');
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ customerId: TENANT_B }),
      })
    );
  });

  it('blocks non-SUPER_ADMIN from uploading for another workspace while allowing own tenant', async () => {
    const { service, findFirst } = buildConversationsService();
    const payload = {
      fileName: 'banner.jpg',
      mimeType: 'image/jpeg' as const,
      dataBase64: makeBase64OfBytes(512),
    };

    await expect(
      service.uploadWhatsAppMedia(
        { ...payload, customerId: TENANT_B },
        {
          userId: USER_ID,
          role: ACTIVE_ROLES.CUSTOMER_ADMIN,
          dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN,
          tenantCustomerId: TENANT_A,
        }
      )
    ).rejects.toThrow(/another workspace/i);

    await expect(
      service.uploadWhatsAppMedia(
        { ...payload, customerId: TENANT_B },
        {
          userId: USER_ID,
          role: ACTIVE_ROLES.AGENT,
          dashboardTier: DASHBOARD_TIERS.AGENT,
          tenantCustomerId: TENANT_A,
        }
      )
    ).rejects.toThrow(/another workspace/i);

    const ownRes = await service.uploadWhatsAppMedia(
      { ...payload, customerId: TENANT_A },
      {
        userId: USER_ID,
        role: ACTIVE_ROLES.AGENT,
        dashboardTier: DASHBOARD_TIERS.AGENT,
        tenantCustomerId: TENANT_A,
      }
    );
    expect(ownRes.mediaId).toBe('555666777');
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ customerId: TENANT_A }),
      })
    );
  });

  it('enforces 5 MB image limit and 16 MB limit for video/PDF/audio on POST /conversations/media', async () => {
    const { service } = buildConversationsService();
    const actor = {
      userId: USER_ID,
      role: ACTIVE_ROLES.CUSTOMER_ADMIN,
      dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN,
      tenantCustomerId: TENANT_A,
    };

    // Image > 5 MB rejected
    await expect(
      service.uploadWhatsAppMedia(
        {
          fileName: 'big.jpg',
          mimeType: 'image/jpeg',
          dataBase64: makeBase64OfBytes(5 * 1024 * 1024 + 1),
        },
        actor
      )
    ).rejects.toThrow(/5 MB/i);

    // Video 6 MB allowed (<= 16 MB)
    const videoRes = await service.uploadWhatsAppMedia(
      {
        fileName: 'clip.mp4',
        mimeType: 'video/mp4',
        dataBase64: makeBase64OfBytes(6 * 1024 * 1024),
      },
      actor
    );
    expect(videoRes.mediaId).toBe('555666777');

    // Audio 6 MB still allowed (existing inbox limit not reduced)
    const audioRes = await service.uploadWhatsAppMedia(
      {
        fileName: 'voice.ogg',
        mimeType: 'audio/ogg',
        dataBase64: makeBase64OfBytes(6 * 1024 * 1024),
      },
      actor
    );
    expect(audioRes.mediaId).toBe('555666777');

    // PDF > 16 MB rejected
    await expect(
      service.uploadWhatsAppMedia(
        {
          fileName: 'huge.pdf',
          mimeType: 'application/pdf',
          dataBase64: makeBase64OfBytes(16 * 1024 * 1024 + 1),
        },
        actor
      )
    ).rejects.toThrow(/16 MB/i);
  });

  it('enforces 5 MB image limit and 16 MB limit for video/PDF on uploadHeaderSample', async () => {
    const encrypted = encryptSecret('test-access-token', TEST_ENV);
    const prisma = {
      channelAccount: {
        findFirst: vi.fn().mockResolvedValue({
          wabaId: 'waba-123',
          accessTokenEncrypted: encrypted,
        }),
      },
    } as unknown as PrismaClient;
    const metaClient = {
      uploadTemplateSample: vi.fn().mockResolvedValue('4:handle123'),
    } as unknown as MetaGraphClient;
    const service = new TemplatesService(() => prisma, TEST_ENV, metaClient);
    const actor = {
      userId: USER_ID,
      role: ACTIVE_ROLES.CUSTOMER_ADMIN,
      tenantCustomerId: TENANT_A,
    };

    await expect(
      service.uploadHeaderSample(
        {
          fileName: 'big.png',
          mimeType: 'image/png',
          dataBase64: makeBase64OfBytes(5 * 1024 * 1024 + 1),
        },
        actor
      )
    ).rejects.toThrow(/5 MB/i);

    const pdfRes = await service.uploadHeaderSample(
      {
        fileName: 'doc.pdf',
        mimeType: 'application/pdf',
        dataBase64: makeBase64OfBytes(6 * 1024 * 1024),
      },
      actor
    );
    expect(pdfRes.handle).toBe('4:handle123');

    await expect(
      service.uploadHeaderSample(
        {
          fileName: 'huge.mp4',
          mimeType: 'video/mp4',
          dataBase64: makeBase64OfBytes(16 * 1024 * 1024 + 1),
        },
        actor
      )
    ).rejects.toThrow(/16 MB/i);
  });
});

describe('Campaign 29-day scheduling limit for media ID headers (Item 4)', () => {
  const actor = {
    userId: USER_ID,
    role: ACTIVE_ROLES.CUSTOMER_ADMIN,
    tenantCustomerId: TENANT_A,
  };

  const daysFromNow = (days: number) => new Date(Date.now() + days * 24 * 60 * 60 * 1000);

  const buildCampaignsService = () => {
    const campaignCreate = vi.fn().mockResolvedValue({ id: 'camp-1', customerId: TENANT_A });
    const campaignUpdate = vi.fn().mockResolvedValue({ id: 'camp-1', customerId: TENANT_A });
    const campaignFindFirst = vi.fn();
    const prisma = {
      contact: {
        findMany: vi.fn().mockResolvedValue([{ phone: '+919876543210', consentStatus: 'Opted_In' }]),
      },
      conversation: { findMany: vi.fn().mockResolvedValue([]) },
      campaign: {
        findFirst: campaignFindFirst,
        update: campaignUpdate,
      },
      campaignRecipient: {
        count: vi.fn().mockResolvedValue(1),
        createMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      whatsAppTemplate: {
        findFirst: vi.fn().mockResolvedValue({ status: 'Approved' }),
      },
      $transaction: vi.fn(async (cb: (tx: unknown) => Promise<unknown>) =>
        cb({
          campaign: { create: campaignCreate },
          campaignRecipient: { createMany: vi.fn().mockResolvedValue({ count: 1 }) },
        })
      ),
    } as unknown as PrismaClient;

    const service = new CampaignsService(() => prisma, TEST_ENV);
    return { service, campaignCreate, campaignUpdate, campaignFindFirst };
  };

  it('rejects creating a campaign > 29 days ahead when header_media is a media ID', async () => {
    const { service } = buildCampaignsService();
    await expect(
      service.create(
        {
          channel: 'WhatsApp',
          name: 'Future Media ID Campaign',
          type: 'Bulk',
          audienceSource: 'MANUAL',
          scheduledFor: daysFromNow(31),
          variableMappings: {
            mappings: [{ key: 'header_media', source: 'custom', customValue: '1234567890' }],
          },
          recipients: [{ name: 'Asha', phone: '+919876543210' }],
        },
        actor
      )
    ).rejects.toThrow(/29 days/i);
  });

  it('allows creating a campaign > 29 days ahead with an https:// link or no media header, and <= 29 days with media ID', async () => {
    const { service, campaignCreate } = buildCampaignsService();

    // Link > 29 days -> allowed
    await service.create(
      {
        channel: 'WhatsApp',
        name: 'Future Link Campaign',
        type: 'Bulk',
        audienceSource: 'MANUAL',
        scheduledFor: daysFromNow(45),
        variableMappings: {
          mappings: [{ key: 'header_media', source: 'custom', customValue: 'https://cdn.example.com/a.jpg' }],
        },
        recipients: [{ name: 'Asha', phone: '+919876543210' }],
      },
      actor
    );

    // Media ID <= 29 days -> allowed
    await service.create(
      {
        channel: 'WhatsApp',
        name: 'Within Window Media ID Campaign',
        type: 'Bulk',
        audienceSource: 'MANUAL',
        scheduledFor: daysFromNow(10),
        variableMappings: {
          mappings: [{ key: 'header_media', source: 'custom', customValue: '1234567890' }],
        },
        recipients: [{ name: 'Asha', phone: '+919876543210' }],
      },
      actor
    );

    expect(campaignCreate).toHaveBeenCalledTimes(2);
  });

  it('rejects updating a campaign schedule > 29 days ahead when header_media is a media ID', async () => {
    const { service, campaignFindFirst } = buildCampaignsService();
    campaignFindFirst.mockResolvedValue({
      id: 'camp-1',
      scheduledFor: daysFromNow(5),
      variableMappings: {
        mappings: [{ key: 'header_media', source: 'custom', customValue: '999888777' }],
      },
    });

    await expect(
      service.update('camp-1', { scheduledFor: daysFromNow(35) }, actor)
    ).rejects.toThrow(/29 days/i);
  });

  it('rejects resuming a paused campaign > 29 days ahead when header_media is a media ID', async () => {
    const { service, campaignFindFirst } = buildCampaignsService();
    campaignFindFirst.mockResolvedValue({
      id: 'camp-1',
      customerId: TENANT_A,
      channel: 'WhatsApp',
      status: 'Paused',
      templateId: null,
      stats: { pausedFrom: 'Scheduled' },
      scheduledFor: daysFromNow(-1),
      variableMappings: {
        mappings: [{ key: 'header_media', source: 'custom', customValue: '999888777' }],
      },
    });

    await expect(
      service.transition('camp-1', 'resume', actor, { scheduledFor: daysFromNow(35) })
    ).rejects.toThrow(/29 days/i);
  });
});
