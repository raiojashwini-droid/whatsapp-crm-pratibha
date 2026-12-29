/**
 * INT-3: records brought in by a client pull carry a cutoff. Nothing about such a record may be sent
 * if it was due, or already past due, before that moment.
 */
import type { PrismaClient } from '@prisma/client';

export type ImportRecordType = 'contact' | 'appointment' | 'invoice' | 'membership';

/** Null for a record no pull brought in. Any other read failure throws, so nothing is sent. */
export async function importCutoff(
  prisma: PrismaClient,
  customerId: string,
  recordType: ImportRecordType,
  recordId: string
): Promise<Date | null> {
  const model = (prisma as { externalImportMark?: PrismaClient['externalImportMark'] })
    .externalImportMark;
  if (typeof model?.findUnique !== 'function') return null;
  try {
    const mark = await model.findUnique({
      where: { customerId_recordType_recordId: { customerId, recordType, recordId } },
      select: { cutoff: true },
    });
    return mark?.cutoff ?? null;
  } catch (err) {
    // The table is not there before migration 0025, and then nothing has been imported.
    if ((err as { code?: string }).code === 'P2021') return null;
    throw err;
  }
}
