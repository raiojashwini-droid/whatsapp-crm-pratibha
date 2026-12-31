import { buildTemplateSendComponents, getBodyPlaceholderKeys } from '../templates/templateSend';
import { WhatsAppDispatchService, readStoredTemplate } from '../whatsapp/whatsappDispatch.service';
import type { Prisma, PrismaClient } from '@prisma/client';
import { ACTIVE_ROLES, DASHBOARD_TIERS, type ActiveRole, type DashboardTier } from '../../common/constants/roles';
import { BadRequestError, ForbiddenError, NotFoundError, QuotaExceededError } from '../../common/errors/AppError';
import { buildPaginationMeta, type paginationQuerySchema } from '../../common/utils/pagination';
import { MetaGraphClient, normalizeWhatsAppRecipient } from '../../common/services/metaGraphClient';
import { decryptSecret } from '../../common/utils/crypto';
import { isWhatsAppUserId } from '../../common/utils/whatsappRecipient';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { createLogger } from '../../config/logger';
import { WalletService } from '../wallet/wallet.service';
import {
  INBOX_RETRY_MARKER,
  findCampaignLink,
  syncCampaignRecipient,
} from '../campaigns/campaignRecipientSync';
import { enqueueMessageJob } from '../../queues';
import { NOT_QUEUED_REASON, SENDING_MARKER } from '../../common/constants/outbound';
import { realtimeEmitter } from '../../realtime/socket';
import { normalizeLeadPhoneE164 } from '../leads/sharedLead.utils';
import { QuotaService, quotaExhaustedMessage } from '../quota/quota.service';
import type { z } from 'zod';
import type {
  CreateConversationDto,
  ListConversationsQuery,
  SendMessageDto,
  UpdateConversationDto,
  UploadMediaDto,
} from './conversations.dto';

export interface ConversationActorContext {
  userId: string;
  role: ActiveRole;
  dashboardTier: DashboardTier;
  tenantCustomerId: string | null;
}

const REPLY_WINDOW_MS = 24 * 60 * 60 * 1000;

/** WhatsApp only allows free text within 24 hours of the customer's last message. */
function assertReplyWindowOpen(conv: { channel: string; lastInboundAt?: Date | null }): void {
  if (conv.channel !== 'WhatsApp') return;
  if (conv.lastInboundAt && Date.now() - conv.lastInboundAt.getTime() < REPLY_WINDOW_MS) return;
  throw new BadRequestError(
    'The 24-hour reply window is closed. Send an approved template instead.'
  );
}

export class ConversationsService {
  constructor(
    private readonly getPrisma: () => PrismaClient = getPrismaClient,
    private readonly env: AppEnv = getEnv(),
    private readonly metaClient: MetaGraphClient = new MetaGraphClient(env),
    private readonly quotaService: QuotaService = new QuotaService(getPrisma)
  ) {}

  async downloadWhatsAppMedia(mediaId: string, actor: ConversationActorContext) {
    if (!actor.tenantCustomerId) {
      throw new BadRequestError('Tenant workspace context is required to fetch media');
    }
    const prisma = this.getPrisma();
    const account = await prisma.channelAccount.findFirst({
      where: {
        customerId: actor.tenantCustomerId,
        channelType: 'WhatsApp',
        status: 'connected',
      },
      orderBy: { updatedAt: 'desc' },
      select: { accessTokenEncrypted: true },
    });

    if (!account?.accessTokenEncrypted) {
      throw new NotFoundError('Connected WhatsApp account not found for media download');
    }

    const accessToken = decryptSecret(account.accessTokenEncrypted, this.env);
    const info = await this.metaClient.getWhatsAppMediaInfo({ mediaId, accessToken });
    return this.metaClient.downloadWhatsAppMedia({ mediaUrl: info.url, accessToken });
  }

  async uploadWhatsAppMedia(dto: UploadMediaDto, actor: ConversationActorContext) {
    if (
      dto.customerId &&
      actor.role !== ACTIVE_ROLES.SUPER_ADMIN &&
      dto.customerId !== actor.tenantCustomerId
    ) {
      throw new ForbiddenError('Cannot upload media for another workspace');
    }
    const targetCustomerId =
      actor.role === ACTIVE_ROLES.SUPER_ADMIN
        ? (dto.customerId ?? actor.tenantCustomerId)
        : actor.tenantCustomerId;
    if (!targetCustomerId) {
      throw new BadRequestError('Tenant workspace context is required to upload media');
    }
    const cleanBase64 = dto.dataBase64.replace(/^data:[^;]+;base64,/i, '');
    const fileBuffer = Buffer.from(cleanBase64, 'base64');
    const isImage = dto.mimeType.startsWith('image/');
    const maxBytes = isImage ? 5 * 1024 * 1024 : 16 * 1024 * 1024;
    if (!fileBuffer.length || fileBuffer.length > maxBytes) {
      throw new BadRequestError(
        isImage
          ? 'Image files must be between 1 byte and 5 MB'
          : 'Media file must be between 1 byte and 16 MB'
      );
    }

    const prisma = this.getPrisma();
    const account = await prisma.channelAccount.findFirst({
      where: {
        customerId: targetCustomerId,
        channelType: 'WhatsApp',
        status: 'connected',
      },
      orderBy: { updatedAt: 'desc' },
      select: { phoneNumberId: true, accessTokenEncrypted: true },
    });

    if (!account?.phoneNumberId || !account.accessTokenEncrypted) {
      throw new NotFoundError('Connected WhatsApp account not found for media upload');
    }

    const accessToken = decryptSecret(account.accessTokenEncrypted, this.env);
    const uploaded = await this.metaClient.uploadWhatsAppMedia({
      phoneNumberId: account.phoneNumberId,
      accessToken,
      fileBuffer,
      mimeType: dto.mimeType,
      fileName: dto.fileName,
    });

    return {
      mediaId: uploaded.mediaId,
      mediaUrl: `/api/v1/conversations/media/${encodeURIComponent(uploaded.mediaId)}`,
      mimeType: dto.mimeType,
      fileName: dto.fileName,
    };
  }

  private buildScopedWhere(
    query: Partial<ListConversationsQuery>,
    actor: ConversationActorContext
  ): Prisma.ConversationWhereInput {
    const where: Prisma.ConversationWhereInput = {
      deletedAt: null,
      ...(actor.tenantCustomerId ? { customerId: actor.tenantCustomerId } : {}),
      ...(query.channel ? { channel: query.channel } : {}),
      ...(query.assignedTo ? { assignedTo: query.assignedTo } : {}),
      ...(query.handoverStatus ? { handoverStatus: query.handoverStatus } : {}),
      ...(query.search
        ? {
            OR: [
              { externalContactId: { contains: query.search, mode: 'insensitive' } },
              { lastMessagePreview: { contains: query.search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    if (actor.dashboardTier === DASHBOARD_TIERS.AGENT) {
      where.AND = [
        {
          OR: [{ assignedTo: actor.userId }, { assignedTo: null }],
        },
      ];
    }

    return where;
  }

  private async findScopedConversation(id: string, actor: ConversationActorContext) {
    const prisma = this.getPrisma();
    const conv = await prisma.conversation.findFirst({
      where: {
        id,
        deletedAt: null,
        ...(actor.role !== ACTIVE_ROLES.SUPER_ADMIN && actor.tenantCustomerId
          ? { customerId: actor.tenantCustomerId }
          : {}),
        ...(actor.dashboardTier === DASHBOARD_TIERS.AGENT
          ? { OR: [{ assignedTo: actor.userId }, { assignedTo: null }] }
          : {}),
      },
    });
    if (!conv) {
      throw new NotFoundError('Conversation not found');
    }
    return conv;
  }

  async softDelete(id: string, actor: ConversationActorContext) {
    const prisma = this.getPrisma();
    const existing = await this.findScopedConversation(id, actor);
    const deletedAt = new Date();

    const updated = await prisma.conversation.update({
      where: { id: existing.id },
      data: {
        deletedAt,
        unreadCount: 0,
      },
      select: {
        id: true,
        customerId: true,
        deletedAt: true,
      },
    });

    await prisma.auditLog
      .create({
        data: {
          customerId: existing.customerId,
          actorUserId: actor.userId,
          action: 'CONVERSATION_SOFT_DELETE',
          resourceType: 'Conversation',
          resourceId: existing.id,
          afterState: {
            deletedAt: deletedAt.toISOString(),
            channel: existing.channel,
            externalContactId: existing.externalContactId,
          },
        },
      })
      .catch(() => {});

    return updated;
  }

  async list(query: ListConversationsQuery, actor: ConversationActorContext) {
    const prisma = this.getPrisma();
    const where = this.buildScopedWhere(query, actor);
    const skip = (query.page - 1) * query.limit;

    const [rawItems, total] = await Promise.all([
      prisma.conversation.findMany({
        where,
        skip,
        take: query.limit,
        orderBy: [{ lastMessageAt: 'desc' }, { updatedAt: 'desc' }],
        include: {
          lead: { select: { id: true, name: true, phone: true, stage: true } },
          assignedUser: { select: { id: true, name: true, email: true } },
          messages: {
            where: { senderType: 'Agent', isInternalNote: false },
            orderBy: { createdAt: 'desc' },
            take: 1,
            select: { createdAt: true },
          },
        },
      }),
      prisma.conversation.count({ where }),
    ]);

    const hiddenNumberNames = await this.getHiddenNumberNames(rawItems);

    const items = rawItems.map((conv) => {
      const { messages: agentMessages, ...rest } = conv as typeof conv & {
        messages?: Array<{ createdAt: Date }>;
      };
      return {
        ...rest,
        ...hiddenNumberNames.get(conv.id),
        lastAgentReplyAt: agentMessages?.[0]?.createdAt ?? null,
      };
    });

    return {
      items,
      meta: buildPaginationMeta(total, query.page, query.limit),
    };
  }

  /** Names of people who hide their phone number; they have no Contact, so read the last message. */
  private async getHiddenNumberNames(
    conversations: Array<{ id: string; externalContactId: string }>
  ): Promise<Map<string, { contactName: string | null; contactUsername: string | null }>> {
    const ids = conversations.filter((c) => isWhatsAppUserId(c.externalContactId)).map((c) => c.id);
    if (ids.length === 0) return new Map();

    const messages = await this.getPrisma().message.findMany({
      where: { conversationId: { in: ids }, senderType: 'Customer' },
      orderBy: { createdAt: 'desc' },
      distinct: ['conversationId'],
      select: { conversationId: true, metadata: true },
    });
    return new Map(
      messages.map((m) => {
        const meta = (m.metadata ?? {}) as { contactName?: string; contactUsername?: string };
        return [
          m.conversationId,
          { contactName: meta.contactName ?? null, contactUsername: meta.contactUsername ?? null },
        ];
      })
    );
  }

  private async ensureTenantContactForConversation(
    prisma: PrismaClient,
    params: {
      customerId: string;
      channel: 'WhatsApp' | 'Telegram';
      externalContactId: string;
      leadId?: string | null;
      assignedTo: string | null;
      allowNullLeadCustomerId?: boolean;
    }
  ) {
    const hasContactModel =
      typeof (prisma as unknown as { contact?: { findFirst?: unknown; create?: unknown } }).contact?.findFirst ===
        'function' &&
      typeof (prisma as unknown as { contact?: { create?: unknown } }).contact?.create === 'function';
    if (!hasContactModel) return null;

    const lead =
      params.leadId &&
      typeof (prisma as unknown as { lead?: { findFirst?: unknown } }).lead?.findFirst === 'function'
        ? await prisma.lead.findFirst({
            where: {
              id: params.leadId,
              deletedAt: null,
              ...(params.allowNullLeadCustomerId
                ? { OR: [{ customerId: params.customerId }, { customerId: null }] }
                : { customerId: params.customerId }),
            },
          })
        : null;

    // A hidden number must not be saved as a phone: its digits would look like someone else's number
    const contactPhone = isWhatsAppUserId(params.externalContactId) ? '' : params.externalContactId;
    const rawPhone = String(lead?.phone || contactPhone || '').trim();
    if (!rawPhone && isWhatsAppUserId(params.externalContactId)) return null;
    const normalizedPhone = normalizeLeadPhoneE164(rawPhone);

    const existingContact = await prisma.contact.findFirst({
      where: {
        customerId: params.customerId,
        deletedAt: null,
        OR: [
          ...(rawPhone ? [{ phone: rawPhone }] : []),
          ...(normalizedPhone && normalizedPhone !== rawPhone ? [{ phone: normalizedPhone }] : []),
          ...(lead?.id ? [{ leadId: lead.id }] : []),
        ],
      },
    });

    if (existingContact) {
      if (lead?.id && !existingContact.leadId && typeof prisma.contact.update === 'function') {
        return prisma.contact.update({
          where: { id: existingContact.id },
          data: { leadId: lead.id },
        });
      }
      return existingContact;
    }

    try {
      return await prisma.contact.create({
        data: {
          customerId: params.customerId,
          leadId: lead?.id ?? params.leadId ?? null,
          assignedTo: params.assignedTo,
          name: lead?.name || rawPhone || 'Contact',
          phone: normalizedPhone || rawPhone || 'unknown',
          email: lead?.email ?? null,
          companyName: lead?.companyName ?? null,
          channel: params.channel,
          source: lead?.source || params.channel,
          // Never copy another tenant's consent records onto a newly created tenant Contact.
          consentStatus: 'Consent_Pending',
          customerSince: new Date(),
        },
      });
    } catch (err) {
      if (typeof err === 'object' && err !== null && (err as { code?: string }).code === 'P2002') {
        return prisma.contact.findFirst({
          where: {
            customerId: params.customerId,
            deletedAt: null,
            OR: [
              ...(rawPhone ? [{ phone: rawPhone }] : []),
              ...(normalizedPhone && normalizedPhone !== rawPhone ? [{ phone: normalizedPhone }] : []),
            ],
          },
        });
      }
      throw err;
    }
  }

  async create(dto: CreateConversationDto, actor: ConversationActorContext) {
    const prisma = this.getPrisma();
    // Super Admin must explicitly select a valid Customer workspace; never infer from lead.customerId.
    const customerId =
      actor.role === ACTIVE_ROLES.SUPER_ADMIN
        ? (dto.customerId ?? null)
        : actor.tenantCustomerId;

    if (!customerId) {
      throw new BadRequestError('A valid Customer workspace (customerId) is required to create a conversation');
    }

    if (typeof (prisma as unknown as { customer?: { findFirst?: unknown } }).customer?.findFirst === 'function') {
      const customer = await prisma.customer.findFirst({
        where: { id: customerId, deletedAt: null },
        select: { id: true },
      });
      if (!customer) {
        throw new BadRequestError('Selected Customer workspace was not found');
      }
    }

    if (
      dto.leadId &&
      typeof (prisma as unknown as { lead?: { findFirst?: unknown } }).lead?.findFirst === 'function'
    ) {
      const scopedLead = await prisma.lead.findFirst({
        where: {
          id: dto.leadId,
          deletedAt: null,
          ...(actor.role === ACTIVE_ROLES.SUPER_ADMIN
            ? { OR: [{ customerId }, { customerId: null }] }
            : { customerId }),
        },
        select: { id: true },
      });
      if (!scopedLead) {
        throw new NotFoundError('Lead not found in this workspace');
      }
    }

    // Validate assignedTo belongs to the target tenant; never transfer cross-tenant assignments.
    let resolvedAssignedTo: string | null =
      actor.dashboardTier === DASHBOARD_TIERS.AGENT ? actor.userId : null;
    if (dto.assignedTo && actor.dashboardTier !== DASHBOARD_TIERS.AGENT) {
      if (typeof (prisma as unknown as { user?: { findFirst?: unknown } }).user?.findFirst === 'function') {
        const tenantUser = await prisma.user.findFirst({
          where: { id: dto.assignedTo, customerId, deletedAt: null },
          select: { id: true },
        });
        resolvedAssignedTo = tenantUser ? tenantUser.id : null;
      } else {
        resolvedAssignedTo = null;
      }
    }

    const isWhatsAppPhone =
      dto.channel === 'WhatsApp' && !isWhatsAppUserId(dto.externalContactId);
    const normalizedDigits = isWhatsAppPhone
      ? normalizeWhatsAppRecipient(dto.externalContactId)
      : null;
    const canonicalExternalContactId = isWhatsAppPhone
      ? normalizedDigits || dto.externalContactId.trim()
      : dto.externalContactId;
    const candidateExternalIds = isWhatsAppPhone
      ? Array.from(
          new Set(
            [
              dto.externalContactId.trim(),
              canonicalExternalContactId,
              ...(normalizedDigits ? [`+${normalizedDigits}`] : []),
            ].filter(Boolean)
          )
        )
      : [dto.externalContactId];

    const contact = await this.ensureTenantContactForConversation(prisma, {
      customerId,
      channel: dto.channel,
      externalContactId: canonicalExternalContactId,
      leadId: dto.leadId,
      assignedTo: resolvedAssignedTo,
      allowNullLeadCustomerId: actor.role === ACTIVE_ROLES.SUPER_ADMIN,
    });

    const existing = await prisma.conversation.findFirst({
      where: {
        customerId,
        channel: dto.channel,
        OR: [
          { externalContactId: { in: candidateExternalIds } },
          ...(dto.leadId ? [{ leadId: dto.leadId }] : []),
        ],
      },
      include: {
        lead: { select: { id: true, name: true, phone: true, stage: true } },
        assignedUser: { select: { id: true, name: true, email: true } },
      },
    });

    if (existing) {
      if (existing.deletedAt) {
        // Opening a chat again after it was deleted: show it in the inbox instead of a hidden one
        const restored = await prisma.conversation.update({
          where: { id: existing.id },
          data: { deletedAt: null },
          include: {
            lead: { select: { id: true, name: true, phone: true, stage: true } },
            assignedUser: { select: { id: true, name: true, email: true } },
          },
        });
        realtimeEmitter.emitToTenant(customerId, 'conversation:updated', restored);
        return { conversation: restored, contact, created: false };
      }
      return { conversation: existing, contact, created: false };
    }

    let channelAccount = await prisma.channelAccount.findFirst({
      where: { customerId, channelType: dto.channel },
    });

    if (!channelAccount) {
      channelAccount = await prisma.channelAccount.create({
        data: {
          customerId,
          channelType: dto.channel,
          status: 'disconnected',
          businessName: dto.channel === 'Telegram' ? 'Telegram Bot' : 'WhatsApp Business',
          phoneOrUsername: 'pending',
        },
      });
    }

    let conversation;
    try {
      conversation = await prisma.conversation.create({
        data: {
          customerId,
          channelAccountId: channelAccount.id,
          leadId: dto.leadId ?? null,
          assignedTo: resolvedAssignedTo,
          channel: dto.channel,
          externalContactId: canonicalExternalContactId,
          tags: dto.tags ?? [],
        },
        include: {
          lead: { select: { id: true, name: true, phone: true, stage: true } },
          assignedUser: { select: { id: true, name: true, email: true } },
        },
      });
    } catch (err) {
      if (typeof err === 'object' && err !== null && (err as { code?: string }).code === 'P2002') {
        const concurrent = await prisma.conversation.findFirst({
          where: {
            customerId,
            channel: dto.channel,
            externalContactId: { in: candidateExternalIds },
          },
          include: {
            lead: { select: { id: true, name: true, phone: true, stage: true } },
            assignedUser: { select: { id: true, name: true, email: true } },
          },
        });
        if (concurrent) {
          return { conversation: concurrent, contact, created: false };
        }
      }
      throw err;
    }

    realtimeEmitter.emitToTenant(customerId, 'conversation:updated', conversation);
    return { conversation, contact, created: true };
  }

  async update(id: string, dto: UpdateConversationDto, actor: ConversationActorContext) {
    const prisma = this.getPrisma();
    const existing = await this.findScopedConversation(id, actor);

    if (dto.assignedTo) {
      const targetUser = await prisma.user.findFirst({
        where: { id: dto.assignedTo, customerId: existing.customerId, deletedAt: null },
        select: { id: true },
      });
      if (!targetUser) {
        throw new BadRequestError('Assigned user does not belong to this workspace');
      }
    }

    const updated = await prisma.conversation.update({
      where: { id },
      data: {
        ...(dto.assignedTo !== undefined ? { assignedTo: dto.assignedTo } : {}),
        // Keep handover state consistent with manual edits (resume AI / assign).
        ...(dto.aiPaused === false
          ? { handoverStatus: 'None' as const, handoverReason: null, handoverNote: null, handoverRequestedAt: null, aiFailureCount: 0 }
          : {}),
        ...(dto.assignedTo && dto.aiPaused !== false && existing.handoverStatus === 'Pending'
          ? { handoverStatus: 'Assigned' as const }
          : {}),
        ...(dto.tags !== undefined ? { tags: dto.tags as Prisma.InputJsonValue } : {}),
        ...(dto.optedOut !== undefined ? { optedOut: dto.optedOut } : {}),
        ...(dto.aiPaused !== undefined ? { aiPaused: dto.aiPaused } : {}),
        ...(dto.unreadCount !== undefined ? { unreadCount: dto.unreadCount } : {}),
      },
    });

    let note;
    if (dto.notes !== undefined && dto.notes !== null && dto.notes.trim()) {
      const noteNow = new Date();
      note = await prisma.message.create({
        data: {
          customerId: existing.customerId,
          conversationId: existing.id,
          senderUserId: actor.userId,
          senderType: 'Agent',
          messageType: 'note',
          body: dto.notes.trim(),
          providerTimestamp: noteNow,
          status: 'sent',
          isInternalNote: true,
        },
      });
    }

    return {
      ...updated,
      ...(dto.notes !== undefined ? { notes: dto.notes } : {}),
      ...(note ? { note } : {}),
    };
  }

  async listMessages(
    conversationId: string,
    query: z.infer<typeof paginationQuerySchema> & { order?: 'asc' | 'desc' },
    actor: ConversationActorContext
  ) {
    const prisma = this.getPrisma();
    const conv = await this.findScopedConversation(conversationId, actor);
    const order = query.order ?? 'asc';
    const where: Prisma.MessageWhereInput = {
      customerId: conv.customerId,
      conversationId: conv.id,
    };
    const skip = (query.page - 1) * query.limit;

    const [items, total] = await Promise.all([
      prisma.message.findMany({
        where,
        skip,
        take: query.limit,
        orderBy: [
          { providerTimestamp: { sort: order, nulls: order === 'desc' ? 'last' : 'first' } },
          { createdAt: order },
        ],
        include: {
          senderUser: { select: { id: true, name: true, email: true } },
        },
      }),
      prisma.message.count({ where }),
    ]);

    return {
      items,
      meta: buildPaginationMeta(total, query.page, query.limit),
    };
  }

  async sendMessage(
    conversationId: string,
    dto: SendMessageDto,
    actor: ConversationActorContext
  ) {
    const prisma = this.getPrisma();
    const conv = await this.findScopedConversation(conversationId, actor);

    if (conv.optedOut && !dto.isInternalNote) {
      throw new BadRequestError('Cannot send outbound message to an opted-out contact');
    }

    const now = new Date();
    const isNote = dto.isInternalNote || dto.messageType === 'note';
    if (!isNote) assertReplyWindowOpen(conv);

    const createdMsg = await prisma.$transaction(async (tx) => {
      const msg = await tx.message.create({
        data: {
          customerId: conv.customerId,
          conversationId: conv.id,
          senderUserId: actor.userId,
          senderType: 'Agent',
          origin: 'CRM_API',
          messageType: isNote ? 'note' : dto.messageType,
          body: dto.body,
          mediaUrl: dto.mediaUrl ?? null,
          mediaMimeType: dto.mediaMimeType ?? null,
          providerTimestamp: now,
          status: isNote ? 'sent' : 'queued',
          isInternalNote: isNote,
        },
      });

      if (!isNote) {
        await tx.conversation.update({
          where: { id: conv.id },
          data: {
            lastMessagePreview: dto.body.slice(0, 255),
            lastMessageAt: now,
            unreadCount: 0,
            aiPaused: true,
          },
        });
      }

      return msg;
    });

    if (!isNote && conv.channel === 'WhatsApp') {
      // Admit against the monthly WhatsApp quota before anything is queued.
      const admission = await this.quotaService.reserve(conv.customerId, createdMsg.id);
      if (!admission.ok) {
        const reason = quotaExhaustedMessage(admission.usage);
        const failed = await prisma.message.update({
          where: { id: createdMsg.id },
          data: { status: 'failed', errorReason: reason },
        });
        realtimeEmitter.emitToTenant(conv.customerId, 'conversation:message', failed);
        throw new QuotaExceededError(reason);
      }
    }

    realtimeEmitter.emitToTenant(conv.customerId, 'conversation:message', createdMsg);
    if (!isNote) {
      enqueueMessageJob({
        customerId: conv.customerId,
        conversationId: conv.id,
        messageId: createdMsg.id,
        channel: conv.channel,
      }).catch((err: unknown) => this.failUnqueued(createdMsg, conv.channel, err));
    }

    return createdMsg;
  }

  /** Sends an approved template from the inbox; the only way to message after the 24h window. */
  async sendTemplate(
    conversationId: string,
    dto: { templateId: string; values: Record<string, string> },
    actor: ConversationActorContext
  ) {
    const prisma = this.getPrisma();
    const conv = await this.findScopedConversation(conversationId, actor);
    if (conv.channel !== 'WhatsApp') throw new BadRequestError('Templates are a WhatsApp feature');
    if (conv.optedOut) throw new BadRequestError('Cannot send outbound message to an opted-out contact');
    if (isWhatsAppUserId(conv.externalContactId)) {
      throw new BadRequestError('This chat has no phone number, so a template cannot be sent from here');
    }
    const template = await prisma.whatsAppTemplate.findFirst({
      where: { id: dto.templateId, customerId: conv.customerId, deletedAt: null, status: 'Approved' },
    });
    if (!template) throw new NotFoundError('Approved template not found');

    const keys = getBodyPlaceholderKeys(template.body);
    const bodyParameters = keys.map((key) => dto.values[key]?.trim() ?? '');
    if (bodyParameters.some((value) => !value)) {
      throw new BadRequestError('Fill in every template variable');
    }
    const built = buildTemplateSendComponents({
      template,
      bodyParameters,
      resolveExtra: (key) => dto.values[key],
    });
    if (!built.ok) throw new BadRequestError(built.errorReason);

    const dispatch = new WhatsAppDispatchService(this.getPrisma, this.env, this.metaClient);
    const result = await dispatch.sendDirectMessage({
      customerId: conv.customerId,
      phone: conv.externalContactId,
      type: 'template',
      body: keys.reduce(
        (text, key, i) => text.split(`{{${key}}}`).join(bodyParameters[i] ?? ''),
        template.body
      ),
      templateName: template.name,
      templateLanguage: template.language,
      templateComponents: built.components,
      pricingCategory: template.category,
      note: `Inbox template ${template.name}`,
    });
    if (!result.ok) throw new BadRequestError(result.errorReason || 'Template could not be sent');
    await prisma.conversation.update({ where: { id: conv.id }, data: { aiPaused: true, unreadCount: 0 } });
    return result;
  }

  async retryMessage(messageId: string, actor: ConversationActorContext) {
    const prisma = this.getPrisma();
    const msg = await prisma.message.findFirst({
      where: {
        id: messageId,
        ...(actor.role !== ACTIVE_ROLES.SUPER_ADMIN && actor.tenantCustomerId
          ? { customerId: actor.tenantCustomerId }
          : {}),
      },
    });

    if (!msg) {
      throw new NotFoundError('Message not found');
    }

    if (msg.status !== 'failed') {
      throw new BadRequestError('Only failed messages can be retried');
    }

    // Retry on the real channel of the message (Telegram must not go through WhatsApp or its quota).
    const retryConv = await prisma.conversation.findFirst({
      where: { id: msg.conversationId, customerId: msg.customerId },
      select: { channel: true, lastInboundAt: true, externalContactId: true },
    });
    const retryChannel = retryConv?.channel ?? 'WhatsApp';
    // A template is resent as the same template, which is allowed outside the 24h window.
    const isWaTemplate = retryChannel === 'WhatsApp' && msg.messageType === 'template';
    if (isWaTemplate && !readStoredTemplate(msg.metadata)) {
      throw new BadRequestError(
        'This template message cannot be retried because its template details were not saved. Send the template again.'
      );
    }
    if (retryConv && !isWaTemplate) assertReplyWindowOpen({ ...retryConv, channel: retryChannel });

    // Claim failed -> queued under the customer row lock that refunds take, so a double click
    // creates one job and a retry never interleaves with a refund.
    const claimed = await prisma.$transaction(async (tx) => {
      if (typeof tx.$queryRaw === 'function') {
        await tx.$queryRaw`SELECT "id" FROM "Customer" WHERE "id" = ${msg.customerId}::uuid FOR UPDATE`;
      }
      const current = await tx.message.findFirst({
        where: { id: msg.id, customerId: msg.customerId },
      });
      if (current?.status !== 'failed') return null;
      const previous = {
        externalMessageId: current.externalMessageId,
        errorReason: current.errorReason,
      };
      if (previous.externalMessageId) {
        createLogger(this.env).info(
          { messageId: msg.id, externalMessageId: previous.externalMessageId },
          'Clearing external message id before retry'
        );
      }
      // A campaign message takes its recipient with it, so campaign "retry failed" cannot send
      // the same thing a second time, and this cannot resend what the campaign already resent.
      const link =
        retryChannel === 'WhatsApp'
          ? await findCampaignLink(tx, {
              ...current,
              externalContactId: retryConv?.externalContactId,
            })
          : null;
      if (link) {
        const claim = await tx.campaignRecipient.updateMany({
          where: {
            id: link.campaignRecipientId,
            customerId: msg.customerId,
            OR: [
              { status: 'Failed' },
              ...(previous.externalMessageId
                ? [{ status: 'Sent' as const, externalMessageId: previous.externalMessageId }]
                : []),
            ],
          },
          data: { status: 'Pending', errorReason: INBOX_RETRY_MARKER, externalMessageId: null },
        });
        if (claim.count !== 1) {
          throw new BadRequestError(
            'This campaign recipient has already been retried or sent. Refresh the campaign.'
          );
        }
      }
      // The old provider id is cleared so a late 'failed' webhook for it cannot touch this retry.
      const res = await tx.message.updateMany({
        where: { id: msg.id, status: 'failed' },
        data: {
          status: 'queued',
          errorReason: null,
          externalMessageId: null,
          chargeAttempt: { increment: 1 },
          ...(link
            ? {
                metadata: {
                  ...((current.metadata as Record<string, unknown> | null) ?? {}),
                  ...link,
                } as Prisma.InputJsonValue,
              }
            : {}),
        },
      });
      return res.count === 1 ? previous : null;
    });
    if (!claimed) {
      throw new BadRequestError('Only failed messages can be retried');
    }

    if (retryChannel === 'WhatsApp') {
      try {
        // A retry re-uses the message id, so an existing reservation is never charged twice.
        await this.quotaService.releaseForRetry?.(msg.id);
        await this.quotaService.assertReserved(msg.customerId, msg.id);
      } catch (err) {
        // Not admitted: nothing will be sent, so refund any open charge and put the failure back.
        await new WalletService(this.getPrisma, this.env)
          .refundLatestMessageCharge({
            customerId: msg.customerId,
            messageId: msg.id,
            expect: { status: 'queued' },
            note: `Refund for unsent outbound WhatsApp message (${msg.id})`,
          })
          .catch((refundErr: unknown) => {
            createLogger(this.env).error(
              {
                err: refundErr instanceof Error ? refundErr.message : String(refundErr),
                customerId: msg.customerId,
                messageId: msg.id,
              },
              'Wallet refund failed for WhatsApp message'
            );
          });
        await prisma.message.update({
          where: { id: msg.id },
          data: { status: 'failed', ...claimed },
        });
        await syncCampaignRecipient(prisma, msg.id).catch((syncErr: unknown) => {
          createLogger(this.env).error(
            {
              err: syncErr instanceof Error ? syncErr.message : String(syncErr),
              customerId: msg.customerId,
              messageId: msg.id,
            },
            'Campaign recipient sync failed'
          );
        });
        throw err;
      }
    }

    const retried = { ...msg, status: 'queued' as const, errorReason: null, externalMessageId: null };
    realtimeEmitter.emitToTenant(msg.customerId, 'conversation:message', retried);
    enqueueMessageJob({
      customerId: msg.customerId,
      conversationId: msg.conversationId,
      messageId: retried.id,
      channel: retryChannel,
    }).catch((err: unknown) =>
      this.failUnqueued(msg, retryChannel, err, claimed.externalMessageId)
    );
    return retried;
  }

  /**
   * The queue refused the job. Only a message still 'queued' is failed; its charge or hold and its
   * quota slot are given back, so a retry starts clean.
   */
  private async failUnqueued(
    msg: { id: string; customerId: string },
    channel: string,
    cause: unknown,
    previousExternalMessageId: string | null = null
  ): Promise<void> {
    const logger = createLogger(this.env);
    const context = { customerId: msg.customerId, messageId: msg.id };
    const reasonOf = (err: unknown) => (err instanceof Error ? err.message : String(err));
    logger.error({ ...context, err: reasonOf(cause) }, 'Could not queue outbound message');
    try {
      const prisma = this.getPrisma();
      // The queue can report a failure after taking the job. A sender that has the message keeps it.
      const claim = await prisma.message.updateMany({
        where: { id: msg.id, customerId: msg.customerId, status: 'queued', errorReason: null },
        data: { errorReason: SENDING_MARKER },
      });
      if (claim.count !== 1) return;
      if (channel === 'WhatsApp') {
        // Before the status changes: the refund only applies to a message that is still queued.
        await new WalletService(this.getPrisma, this.env)
          .refundLatestMessageCharge({
            ...context,
            expect: { status: 'queued' },
            note: `Refund for unsent outbound WhatsApp message (${msg.id})`,
          })
          .catch((err: unknown) =>
            logger.error({ ...context, err: reasonOf(err) }, 'Wallet refund failed for WhatsApp message')
          );
      }
      const res = await prisma.message.updateMany({
        where: { id: msg.id, customerId: msg.customerId, status: 'queued' },
        data: {
          status: 'failed',
          errorReason: NOT_QUEUED_REASON,
          externalMessageId: previousExternalMessageId,
        },
      });
      if (res.count !== 1) return;
      if (channel === 'WhatsApp') {
        await this.quotaService.release(msg.id);
        await syncCampaignRecipient(prisma, msg.id).catch((err: unknown) =>
          logger.error({ ...context, err: reasonOf(err) }, 'Campaign recipient sync failed')
        );
      }
      const failed = await prisma.message.findFirst({
        where: { id: msg.id, customerId: msg.customerId },
      });
      if (failed) realtimeEmitter.emitToTenant(msg.customerId, 'conversation:message', failed);
    } catch (err) {
      logger.error({ ...context, err: reasonOf(err) }, 'Could not mark an unqueued message failed');
    }
  }
}
