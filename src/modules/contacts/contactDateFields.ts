import type { PrismaClient } from '@prisma/client';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { BadRequestError, NotFoundError, UnauthorizedError } from '../../common/errors/AppError';
import { sendSuccess } from '../../common/responses/apiResponse';
import type { ContactsService } from './contacts.service';

/** A workspace's own date fields on a contact. */

const isRealDate = (value: string) =>
  !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().startsWith(value);

export const saveDateFieldSchema = z
  .object({
    label: z.string().trim().min(1).max(64),
    date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2027-03-31')
      .refine(isRealDate, 'This date does not exist'),
  })
  .strict();

const idSchema = z.string().uuid();

export function createContactDateFieldHandlers(
  contacts: ContactsService,
  getPrisma: () => PrismaClient
) {
  /** Uses the contact screen's own access rules, so agents see only what they already can. */
  const contactFor = async (req: Request) => {
    if (!req.user) throw new UnauthorizedError('Authentication required');
    return contacts.getById(idSchema.parse(req.params.id), {
      userId: req.user.userId,
      role: req.user.role,
      dashboardTier: req.user.dashboardTier,
      tenantCustomerId: req.tenantCustomerId ?? null,
    });
  };
  const view = (row: { id: string; label: string; value: Date }) => ({
    id: row.id,
    label: row.label,
    date: row.value.toISOString().slice(0, 10),
  });

  return {
    labels: async (req: Request, res: Response): Promise<void> => {
      const customerId =
        req.tenantCustomerId ?? (req.query.customerId ? idSchema.parse(req.query.customerId) : null);
      if (!customerId) throw new BadRequestError('customerId is required');
      const rows = await getPrisma().contactDateField.findMany({
        where: { customerId },
        select: { label: true },
        distinct: ['label'],
        orderBy: { label: 'asc' },
      });
      sendSuccess(res, rows.map((row) => row.label));
    },

    list: async (req: Request, res: Response): Promise<void> => {
      const contact = await contactFor(req);
      const rows = await getPrisma().contactDateField.findMany({
        where: { contactId: contact.id, customerId: contact.customerId },
        orderBy: { label: 'asc' },
      });
      sendSuccess(res, rows.map(view));
    },

    save: async (req: Request, res: Response): Promise<void> => {
      const contact = await contactFor(req);
      const { label, date } = saveDateFieldSchema.parse(req.body);
      const prisma = getPrisma();
      const value = new Date(`${date}T00:00:00Z`);
      // "Insurance Date" and "insurance date" are the same field.
      const fields = await prisma.contactDateField.findMany({ where: { contactId: contact.id } });
      const existing = fields.find((field) => field.label.toLowerCase() === label.toLowerCase());
      const row = existing
        ? await prisma.contactDateField.update({ where: { id: existing.id }, data: { value } })
        : await prisma.contactDateField.create({
            data: { customerId: contact.customerId, contactId: contact.id, label, value },
          });
      sendSuccess(res, view(row));
    },

    remove: async (req: Request, res: Response): Promise<void> => {
      const contact = await contactFor(req);
      const { count } = await getPrisma().contactDateField.deleteMany({
        where: { id: idSchema.parse(req.params.fieldId), contactId: contact.id },
      });
      if (count === 0) throw new NotFoundError('Date field not found');
      sendSuccess(res, { removed: true });
    },
  };
}
