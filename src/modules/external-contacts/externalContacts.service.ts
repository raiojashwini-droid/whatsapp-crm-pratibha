import type { AppointmentStatus, InvoiceStatus, MembershipStatus, PrismaClient } from '@prisma/client';
import { getPrismaClient } from '../../config/database';
import { normalizePhoneE164 } from '../ingest/ingest.service';
import { externalContactItemSchema, type ExternalContactItem } from './externalContacts.dto';
import { mergeSyncedPayment } from './mergeSyncedPayment';

export interface ExternalContactErrorDetail {
  index: number;
  name?: string;
  phone?: string;
  error: string;
}

export interface ExternalContactsPushResult {
  success: boolean;
  syncLogId: string | null;
  totalReceived: number;
  created: number;
  updated: number;
  failed: number;
  nestedSummary: {
    appointmentsUpserted: number;
    membershipsUpserted: number;
    paymentsUpserted: number;
  };
  errors: ExternalContactErrorDetail[];
}

export interface ExternalContactsPushContext {
  customerId: string;
  integrationId: string | null;
}

interface ExistingContact {
  id: string;
  phone: string;
  consentStatus?: string | null;
}

/**
 * Consent to store for an existing contact, or undefined to leave it alone. An opt-out is never
 * lifted, and an opt-in given for one number does not follow the contact to another.
 */
async function resolveConsent(
  tx: PrismaClient,
  customerId: string,
  existing: ExistingContact,
  phone: string,
  requested: 'Opted_In' | 'Opted_Out' | undefined
): Promise<'Opted_In' | 'Opted_Out' | 'Consent_Pending' | undefined> {
  if (requested === 'Opted_Out') return 'Opted_Out';
  if (existing.consentStatus === 'Opted_Out') return undefined;

  const digits = (value: string) => normalizePhoneE164(value).replace(/\D/g, '');
  const numberChanged = digits(existing.phone) !== digits(phone);
  if (numberChanged) {
    // A STOP sent from the old number lives on its conversation; carry it onto the contact.
    const conversations = (tx as { conversation?: PrismaClient['conversation'] }).conversation;
    const stopped =
      typeof conversations?.findFirst === 'function'
        ? await conversations.findFirst({
            where: {
              customerId,
              channel: 'WhatsApp',
              optedOut: true,
              externalContactId: { in: [existing.phone, existing.phone.replace(/^\+/, '')] },
            },
            select: { id: true },
          })
        : null;
    if (stopped) return 'Opted_Out';
    return requested ?? 'Consent_Pending';
  }
  return requested;
}

/**
 * Matches by the caller's external ID first, then by phone. Every query is limited to one
 * workspace. A new number that already belongs to another contact is rejected, never merged.
 */
async function findExistingContact(
  tx: PrismaClient,
  customerId: string,
  externalId: string | undefined,
  phone: string
): Promise<ExistingContact | null> {
  const scope = { customerId, deletedAt: null };
  const select = { id: true, phone: true, consentStatus: true } as const;

  if (externalId) {
    // Older data may repeat an external ID; prefer the row that already has this number.
    const match =
      (await tx.contact.findFirst({ where: { ...scope, externalId, phone }, select })) ??
      (await tx.contact.findFirst({ where: { ...scope, externalId }, select }));
    if (match) {
      if (match.phone !== phone) {
        const owner = await tx.contact.findFirst({ where: { ...scope, phone }, select });
        if (owner && owner.id !== match.id) {
          throw new Error(
            'Phone number already belongs to another contact; contact was not changed'
          );
        }
      }
      return match;
    }
  }

  return tx.contact.findFirst({ where: { ...scope, phone }, select });
}

function normalizeAndValidatePhone(raw: string): string | null {
  const trimmed = raw.trim();
  if (!/^\+?[0-9\s\-().]+$/.test(trimmed)) {
    return null;
  }
  const normalized = normalizePhoneE164(trimmed);
  const digits = normalized.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) {
    return null;
  }
  return normalized;
}

function parseIsoDateUtc(dateStr: string): Date {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1, d!));
}

function mapAppointmentStatus(status: NonNullable<ExternalContactItem['appointments']>[number]['status']): AppointmentStatus {
  switch (status) {
    case 'SCHEDULED':
      return 'Scheduled';
    case 'CONFIRMED':
      return 'Confirmed';
    case 'COMPLETED':
      return 'Completed';
    case 'MISSED':
    case 'NO_SHOW':
      return 'Missed';
    case 'RESCHEDULED':
      return 'Rescheduled';
    case 'CANCELLED':
      return 'Cancelled';
  }
}

/**
 * Cancels the pending reminders of exactly the records this push cancelled or marked Paid. Other
 * messages (booking, cancellation notice, receipt) are left alone, and a failure here never fails
 * the push.
 */
async function cancelSettledReminders(
  prisma: PrismaClient,
  customerId: string,
  settled: { cancelledAppointmentIds: string[]; paidInvoiceIds: string[] }
): Promise<void> {
  const targets = [
    {
      ids: settled.cancelledAppointmentIds,
      where: { eventType: { in: ['appointment.reminder', 'appointment.day_reminder'] } },
      key: 'appointmentId',
      reason: 'Appointment cancelled',
    },
    {
      ids: settled.paidInvoiceIds,
      where: { eventType: { in: ['payment.due'] } },
      key: 'invoiceId',
      reason: 'Payment received',
    },
  ];
  for (const target of targets) {
    if (target.ids.length === 0) continue;
    try {
      await prisma.scheduledAutomationJob?.updateMany({
        where: {
          customerId,
          status: 'Pending',
          ...target.where,
          [target.key]: { in: target.ids },
        },
        data: { status: 'Cancelled', cancelReason: target.reason },
      });
    } catch {
      // the records are saved; the reminder can still be cancelled from the CRM
    }
  }
}

function mapInvoiceStatus(status: NonNullable<ExternalContactItem['payments']>[number]['status']): InvoiceStatus {
  switch (status) {
    case 'PAID':
      return 'Paid';
    case 'PARTIALLY_PAID':
      return 'Partially_Paid';
    case 'OVERDUE':
      return 'Overdue';
    case 'PENDING':
      return 'Pending';
  }
}

export class ExternalContactsService {
  constructor(private readonly getPrisma: () => PrismaClient = getPrismaClient) {}

  getPrismaClientInstance(): PrismaClient {
    return this.getPrisma();
  }

  async pushContacts(
    rawItems: unknown[],
    context: ExternalContactsPushContext
  ): Promise<ExternalContactsPushResult> {
    const prisma = this.getPrisma();
    const totalReceived = rawItems.length;
    let created = 0;
    let updated = 0;
    let failed = 0;
    let appointmentsUpserted = 0;
    let membershipsUpserted = 0;
    let paymentsUpserted = 0;
    const errors: ExternalContactErrorDetail[] = [];

    for (let index = 0; index < rawItems.length; index += 1) {
      const rawItem = rawItems[index];
      const parsed = externalContactItemSchema.safeParse(rawItem);

      if (!parsed.success) {
        const rawObj =
          rawItem && typeof rawItem === 'object' && !Array.isArray(rawItem)
            ? (rawItem as Record<string, unknown>)
            : {};
        failed += 1;
        errors.push({
          index,
          ...(typeof rawObj.name === 'string' ? { name: rawObj.name } : {}),
          ...(typeof rawObj.phone === 'string' ? { phone: rawObj.phone } : {}),
          error: parsed.error.issues.map((i) => i.message).join('; '),
        });
        continue;
      }

      const data = parsed.data;
      const normalizedPhone = normalizeAndValidatePhone(data.phone);
      if (!normalizedPhone) {
        failed += 1;
        errors.push({
          index,
          name: data.name,
          phone: data.phone,
          error: 'Invalid phone number format; expected 7 to 15 digits (e.g. +919876543210)',
        });
        continue;
      }

      try {
        const runTx = async (tx: PrismaClient) => {
          // Serialises pushes per workspace so parallel requests cannot both create the contact.
          if (typeof tx.$executeRaw === 'function') {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`external-contacts:${context.customerId}`}))`;
          }

          const existing = await findExistingContact(
            tx,
            context.customerId,
            data.externalId,
            normalizedPhone
          );

          const optionalUpdateFields = {
            ...(data.email !== undefined ? { email: data.email } : {}),
            ...(data.organization !== undefined ? { companyName: data.organization } : {}),
            ...(data.label !== undefined ? { label: data.label } : {}),
            ...(data.source !== undefined ? { source: data.source } : {}),
            ...(data.externalId !== undefined ? { externalId: data.externalId } : {}),
            ...(data.dateOfBirth !== undefined
              ? { dateOfBirth: parseIsoDateUtc(data.dateOfBirth) }
              : {}),
            ...(data.description !== undefined ? { description: data.description } : {}),
            ...(data.preferredLanguage !== undefined
              ? { preferredLanguage: data.preferredLanguage }
              : {}),
            ...(data.timezone !== undefined ? { timezone: data.timezone } : {}),
            ...(data.address !== undefined ? { address: data.address } : {}),
          };

          let contactId: string;
          let wasCreated = false;

          if (existing) {
            const consentStatus = await resolveConsent(
              tx,
              context.customerId,
              existing,
              normalizedPhone,
              data.consentStatus
            );
            await tx.contact.update({
              where: { id: existing.id },
              data: {
                name: data.name,
                phone: normalizedPhone,
                ...optionalUpdateFields,
                ...(consentStatus ? { consentStatus } : {}),
              },
            });
            contactId = existing.id;

            // Reminders already queued must follow the contact to the new number.
            const jobs = (tx as { scheduledAutomationJob?: PrismaClient['scheduledAutomationJob'] })
              .scheduledAutomationJob;
            if (existing.phone !== normalizedPhone && typeof jobs?.updateMany === 'function') {
              await jobs.updateMany({
                where: {
                  customerId: context.customerId,
                  status: 'Pending',
                  recipientPhone: existing.phone,
                  OR: [{ contactId: existing.id }, { contactId: null }],
                },
                data: { recipientPhone: normalizedPhone },
              });
            }
          } else {
            const createdContact = await tx.contact.create({
              data: {
                customerId: context.customerId,
                name: data.name,
                phone: normalizedPhone,
                channel: 'WhatsApp',
                source: data.source ?? 'External Software API',
                consentStatus: data.consentStatus ?? 'Consent_Pending',
                customerSince: new Date(),
                ...optionalUpdateFields,
              },
              select: { id: true },
            });
            contactId = createdContact.id;
            wasCreated = true;
          }

          let aptCount = 0;
          const cancelledAppointmentIds: string[] = [];
          const paidInvoiceIds: string[] = [];
          if (data.appointments && data.appointments.length > 0) {
            for (const apt of data.appointments) {
              const aptPayload = {
                contactId,
                bookingId: apt.bookingId ?? null,
                customerName: data.name,
                phone: normalizedPhone,
                appointmentType: apt.serviceName,
                counselorName: apt.staffName ?? null,
                location: apt.location ?? null,
                scheduledDate: apt.appointmentDate,
                scheduledTime: apt.appointmentTime,
                timezone: data.timezone ?? null,
                status: mapAppointmentStatus(apt.status),
                source: data.source ?? 'External Software API',
              };
              const saved = await tx.appointment.upsert({
                where: {
                  customerId_externalAppointmentId: {
                    customerId: context.customerId,
                    externalAppointmentId: apt.externalId,
                  },
                },
                update: aptPayload,
                create: {
                  customerId: context.customerId,
                  externalAppointmentId: apt.externalId,
                  ...aptPayload,
                },
              });
              if (aptPayload.status === 'Cancelled' && saved?.id) cancelledAppointmentIds.push(saved.id);
              aptCount += 1;
            }
          }

          let memCount = 0;
          if (data.memberships && data.memberships.length > 0) {
            for (const mem of data.memberships) {
              await tx.contactMembership.upsert({
                where: {
                  customerId_externalId: {
                    customerId: context.customerId,
                    externalId: mem.externalId,
                  },
                },
                update: {
                  contactId,
                  planName: mem.planName,
                  ...(mem.startDate !== undefined
                    ? { startDate: parseIsoDateUtc(mem.startDate) }
                    : {}),
                  ...(mem.expiryDate !== undefined
                    ? { expiryDate: parseIsoDateUtc(mem.expiryDate) }
                    : {}),
                  status: mem.status as MembershipStatus,
                },
                create: {
                  customerId: context.customerId,
                  contactId,
                  externalId: mem.externalId,
                  planName: mem.planName,
                  startDate: mem.startDate ? parseIsoDateUtc(mem.startDate) : null,
                  expiryDate: mem.expiryDate ? parseIsoDateUtc(mem.expiryDate) : null,
                  status: mem.status as MembershipStatus,
                },
              });
              memCount += 1;
            }
          }

          let payCount = 0;
          if (data.payments && data.payments.length > 0) {
            for (const pay of data.payments) {
              const invoiceNumber = pay.invoiceNo || pay.externalId;
              const mappedStatus = mapInvoiceStatus(pay.status);
              const paidAmount = mappedStatus === 'Paid' ? pay.amount : 0;
              const outstandingAmount = mappedStatus === 'Paid' ? 0 : pay.amount;

              const matches = await tx.paymentInvoice.findMany({
                where: {
                  customerId: context.customerId,
                  OR: [{ externalId: pay.externalId }, { invoiceNumber }],
                },
                select: {
                  id: true,
                  externalId: true,
                  invoiceNumber: true,
                  status: true,
                  totalAmount: true,
                  paidAmount: true,
                  outstandingAmount: true,
                  currency: true,
                },
                take: 2,
              });

              const byExternalId = matches.find((m) => m.externalId === pay.externalId);
              const byInvoiceNo = matches.find((m) => m.invoiceNumber === invoiceNumber);
              if (byExternalId && byInvoiceNo && byExternalId.id !== byInvoiceNo.id) {
                throw new Error(
                  `Ambiguous payment update: externalId "${pay.externalId}" and invoiceNo "${invoiceNumber}" match different invoices`
                );
              }
              const existingPay = byExternalId ?? byInvoiceNo ?? null;

              const payPayload = {
                contactId,
                externalId: pay.externalId,
                invoiceNumber,
                clientName: data.name,
                phone: normalizedPhone,
                email: data.email ?? null,
                totalAmount: pay.amount,
                paidAmount,
                outstandingAmount,
                currency: pay.currency,
                dueDate: parseIsoDateUtc(pay.dueDate),
                paymentLink: pay.paymentLink ?? null,
                status: mappedStatus,
              };

              if (existingPay) {
                const amounts = mergeSyncedPayment(existingPay, {
                  status: mappedStatus,
                  totalAmount: pay.amount,
                  paidAmount,
                  outstandingAmount,
                  currency: pay.currency,
                });
                await tx.paymentInvoice.update({
                  where: { id: existingPay.id },
                  data: { ...payPayload, ...amounts },
                });
                if (amounts.status === 'Paid') paidInvoiceIds.push(existingPay.id);
              } else {
                await tx.paymentInvoice.create({
                  data: {
                    customerId: context.customerId,
                    ...payPayload,
                  },
                });
              }
              payCount += 1;
            }
          }

          return { wasCreated, aptCount, memCount, payCount, cancelledAppointmentIds, paidInvoiceIds };
        };

        const txResult =
          typeof prisma.$transaction === 'function'
            ? await prisma.$transaction((tx) => runTx(tx as PrismaClient))
            : await runTx(prisma);

        await cancelSettledReminders(prisma, context.customerId, txResult);

        if (txResult.wasCreated) created += 1;
        else updated += 1;
        appointmentsUpserted += txResult.aptCount;
        membershipsUpserted += txResult.memCount;
        paymentsUpserted += txResult.payCount;
      } catch (err) {
        failed += 1;
        errors.push({
          index,
          name: data.name,
          phone: data.phone,
          error: err instanceof Error ? err.message : 'Failed to save contact',
        });
      }
    }

    const successCount = created + updated;
    const status =
      failed === 0 ? 'Synced' : successCount > 0 ? 'Partial Failed' : 'Failed';

    let syncLogId: string | null = null;
    try {
      const log = await prisma.externalSyncLog.create({
        data: {
          customerId: context.customerId,
          integrationId: context.integrationId,
          action: 'external_contacts_push',
          recordsProcessed: totalReceived,
          successRecords: successCount,
          failedRecords: failed,
          status,
          message: `External contacts push: ${created} created, ${updated} updated, ${failed} failed (appointments=${appointmentsUpserted}, memberships=${membershipsUpserted}, payments=${paymentsUpserted}).`,
        },
        select: { id: true },
      });
      syncLogId = log.id;
    } catch {
      // Do not fail contact sync if audit log write encounters a transient error
    }

    return {
      success: successCount > 0 || failed === 0,
      syncLogId,
      totalReceived,
      created,
      updated,
      failed,
      nestedSummary: {
        appointmentsUpserted,
        membershipsUpserted,
        paymentsUpserted,
      },
      errors,
    };
  }
}
