/**
 * INT-3: pulls contacts, appointments, plans and payments from the client's own software.
 * A pull never sends a message and never deletes a record. Every record it brings in gets a cutoff,
 * so nothing due before the pull can be sent for it later.
 */
import crypto from 'node:crypto';
import type { ExternalIntegration, ExternalPullState, Prisma, PrismaClient } from '@prisma/client';
import { ACTIVE_ROLES } from '../../common/constants/roles';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '../../common/errors/AppError';
import { decryptSecret } from '../../common/utils/crypto';
import { DEFAULT_QUIET_TIMEZONE } from '../../common/utils/quietDefaults';
import type { AppEnv } from '../../config/env';
import { AutomationsService, getLocalPartsInTimeZone } from '../automations/automations.service';
import type { ImportRecordType } from '../automations/importMarks';
import { pulledContactItemSchema } from '../external-contacts/externalContacts.dto';
import {
  ExternalContactsService,
  findExistingContact,
  normalizeAndValidatePhone,
  type SavedContact,
} from '../external-contacts/externalContacts.service';
import { licenseBlockReason } from '../ingest/apiKeyAccess';
import {
  authScheme,
  checkClientUrl,
  ClientApiError,
  clientPages,
  fetchClientPage,
  type ClientApiDeps,
  type ClientConnection,
} from './clientApi';
import { WRITE_BACK_CATEGORY } from './writeBack';

export type PullMode = 'dry_run' | 'backfill' | 'sync';

export interface PullActor {
  role: string;
  tenantCustomerId?: string | null;
}

export interface PullCounts {
  contacts: { new: number; existing: number };
  appointments: { new: number; existing: number };
  memberships: { new: number; existing: number };
  payments: { new: number; existing: number };
  badRows: number;
}

export interface PullRun {
  mode: PullMode;
  status: 'Running' | 'Synced' | 'Partial Failed' | 'Failed';
  startedAt: string;
  finishedAt?: string;
  counts: PullCounts;
  /** The first bad rows only; `counts.badRows` has the total. */
  errors: Array<{ row: number; name?: string; phone?: string; error: string }>;
  /** Why the whole run stopped. */
  message?: string;
}

const MAX_SHOWN_ERRORS = 50;
/** A run silent for this long died with its process. Each page renews it. */
const STALE_RUN_MS = 30 * 60 * 1000;
/** Changed records are asked for again this far back, in case the two clocks differ. */
const OVERLAP_MS = 5 * 60 * 1000;
const NIGHTLY_FROM_HOUR = 2;
const NIGHTLY_UNTIL_HOUR = 6;
const NIGHTLY_ATTEMPTS = 3;

/** The connection's own "nightly" switch; on unless it was turned off. */
const nightlyWanted = (row: ExternalIntegration) =>
  (row.syncPreferences as { nightlyReconciliation?: boolean } | null)?.nightlyReconciliation !== false;

const emptyCounts = (): PullCounts => ({
  contacts: { new: 0, existing: 0 },
  appointments: { new: 0, existing: 0 },
  memberships: { new: 0, existing: 0 },
  payments: { new: 0, existing: 0 },
  badRows: 0,
});

const tally = (bucket: { new: number; existing: number }, isNew: boolean) => {
  if (isNew) bucket.new += 1;
  else bucket.existing += 1;
};

export class ClientPullService {
  private nightlyRunning = false;
  private readonly automations: AutomationsService;

  constructor(
    private readonly getPrisma: () => PrismaClient,
    private readonly env: AppEnv,
    private readonly options: ClientApiDeps & {
      automations?: AutomationsService;
      now?: () => Date;
    } = {}
  ) {
    this.automations = options.automations ?? new AutomationsService(getPrisma);
  }

  private now() {
    return this.options.now?.() ?? new Date();
  }

  private async findIntegration(id: string, actor: PullActor): Promise<ExternalIntegration> {
    const row = await this.getPrisma().externalIntegration.findFirst({
      where: {
        id,
        deletedAt: null,
        ...(actor.role !== ACTIVE_ROLES.SUPER_ADMIN && actor.tenantCustomerId
          ? { customerId: actor.tenantCustomerId }
          : {}),
      },
    });
    if (!row || row.category === WRITE_BACK_CATEGORY) {
      throw new NotFoundError('External integration not found');
    }
    return row;
  }

  /** The address and token to use, or what is missing. */
  private connection(row: ExternalIntegration): ClientConnection | { problem: string } {
    const scheme = authScheme(row.authType);
    if (!scheme) return { problem: 'Not set up: choose Bearer or X-API-Key as the authentication type' };
    if (!row.apiKeyEncrypted) return { problem: 'Not set up: no API token is saved' };
    try {
      checkClientUrl(row.apiEndpoint);
    } catch (err) {
      return { problem: `Not set up: ${(err as Error).message}` };
    }
    return { url: row.apiEndpoint, scheme, token: decryptSecret(row.apiKeyEncrypted, this.env) };
  }

  private requireConnection(row: ExternalIntegration): ClientConnection {
    const result = this.connection(row);
    if ('problem' in result) throw new BadRequestError(result.problem);
    return result;
  }

  private async blockReason(customerId: string): Promise<string | null> {
    const prisma = this.getPrisma();
    const customer = await prisma.customer.findFirst({
      where: { id: customerId, deletedAt: null },
      select: { status: true },
    });
    if (!customer || customer.status !== 'Active') return 'Workspace is inactive or suspended';
    const license = await prisma.integrationLicense?.findUnique({
      where: { customerId },
      select: { status: true, expiresAt: true },
    });
    return licenseBlockReason(license, this.now());
  }

  private isRunning(state: ExternalPullState | null): boolean {
    return Boolean(
      state?.runningSince && this.now().getTime() - state.runningSince.getTime() < STALE_RUN_MS
    );
  }

  /** State from another address says nothing about this one, so it counts as never backfilled. */
  private backfilled(row: ExternalIntegration, state: ExternalPullState | null): boolean {
    return Boolean(state?.backfilledAt && state.endpoint === row.apiEndpoint);
  }

  async status(id: string, actor: PullActor) {
    const row = await this.findIntegration(id, actor);
    const connection = this.connection(row);
    const state = await this.getPrisma().externalPullState.findUnique({ where: { integrationId: id } });
    const same = state?.endpoint === row.apiEndpoint;
    const lastRun = same ? ((state?.lastRun ?? null) as PullRun | null) : null;
    const running = this.isRunning(state);
    return {
      configured: !('problem' in connection),
      problem: 'problem' in connection ? connection.problem : null,
      running,
      backfilledAt: same ? state!.backfilledAt : null,
      lastSyncAt: same ? state!.lastSyncAt : null,
      nightly: row.enabled && nightlyWanted(row) && this.backfilled(row, state),
      lastRun:
        lastRun?.status === 'Running' && !running
          ? { ...lastRun, status: 'Failed' as const, message: 'The run was interrupted. Start it again.' }
          : lastRun,
    };
  }

  /** Reads one record: proves the address, the token and the format, and writes nothing. */
  async test(id: string, actor: PullActor): Promise<{ ok: boolean; message: string }> {
    const row = await this.findIntegration(id, actor);
    const connection = this.connection(row);
    if ('problem' in connection) return { ok: false, message: connection.problem };
    try {
      const page = await fetchClientPage(connection, { limit: 1 }, this.options);
      const first = page.contacts[0];
      const parsed = first === undefined ? null : pulledContactItemSchema.safeParse(first);
      if (parsed && !parsed.success) {
        const issue = parsed.error.issues[0]!;
        return {
          ok: false,
          message: `Wrong format in the first record: ${issue.path.join('.') || 'record'}: ${issue.message}`,
        };
      }
      return {
        ok: true,
        message: first === undefined
          ? 'Connected. The server returned no records.'
          : 'Connected. The token is accepted and the first record is valid.',
      };
    } catch (err) {
      if (err instanceof ClientApiError) return { ok: false, message: err.message };
      throw err;
    }
  }

  /** Starts a run and returns at once; the screen follows it through `status`. */
  async start(id: string, mode: PullMode, actor: PullActor) {
    const { done } = await this.begin(await this.findIntegration(id, actor), mode);
    done.catch(() => {});
    return { started: true, mode };
  }

  /** As `start`, but waits for the result. */
  async run(id: string, mode: PullMode, actor: PullActor): Promise<PullRun> {
    const { done } = await this.begin(await this.findIntegration(id, actor), mode);
    return done;
  }

  private async begin(
    row: ExternalIntegration,
    requested: PullMode
  ): Promise<{ done: Promise<PullRun> }> {
    const connection = this.requireConnection(row);
    if (!row.enabled) throw new BadRequestError('This connection is switched off. Switch it on first.');
    const blocked = await this.blockReason(row.customerId);
    if (blocked) throw new ForbiddenError(blocked);

    const prisma = this.getPrisma();
    const startedAt = this.now();
    const state = await prisma.externalPullState.upsert({
      where: { integrationId: row.id },
      create: { customerId: row.customerId, integrationId: row.id, endpoint: row.apiEndpoint },
      update: {},
    });
    // The claim and the check are one statement, so two clicks cannot start two runs.
    const claimed = await prisma.externalPullState.updateMany({
      where: {
        integrationId: row.id,
        OR: [{ runningSince: null }, { runningSince: { lt: new Date(startedAt.getTime() - STALE_RUN_MS) } }],
      },
      data: { runningSince: startedAt },
    });
    if (claimed.count !== 1) throw new ConflictError('A run is already in progress for this connection');

    // The first real pull from an address is a backfill, whichever button started it.
    const backfilled = this.backfilled(row, state);
    const mode: PullMode = requested === 'sync' && !backfilled ? 'backfill' : requested;
    return { done: this.execute(row, connection, state, mode, startedAt) };
  }

  private async execute(
    row: ExternalIntegration,
    connection: ClientConnection,
    state: ExternalPullState,
    mode: PullMode,
    startedAt: Date
  ): Promise<PullRun> {
    const prisma = this.getPrisma();
    const run: PullRun = {
      mode,
      status: 'Running',
      startedAt: startedAt.toISOString(),
      counts: emptyCounts(),
      errors: [],
    };
    const sameAddress = state.endpoint === row.apiEndpoint;
    const updatedSince =
      mode === 'sync' && state.lastSyncAt ? new Date(state.lastSyncAt.getTime() - OVERLAP_MS) : null;
    const badRow = (entry: PullRun['errors'][number]) => {
      run.counts.badRows += 1;
      if (run.errors.length < MAX_SHOWN_ERRORS) run.errors.push(entry);
    };
    const save = (extra: Prisma.ExternalPullStateUpdateInput) =>
      prisma.externalPullState.update({
        where: { integrationId: row.id },
        data: { lastRun: run as unknown as Prisma.InputJsonValue, ...extra },
      });
    let goodRows = 0;

    try {
      await save(sameAddress ? {} : { endpoint: row.apiEndpoint, backfilledAt: null, lastSyncAt: null });
      let offset = 0;
      for await (const records of clientPages(connection, updatedSince, this.options)) {
        if (mode === 'dry_run') {
          goodRows += await this.countPage(row.customerId, records, offset, run.counts, badRow);
        } else if (records.length) {
          goodRows += await this.importPage(row, records, offset, mode, startedAt, run.counts, badRow);
        }
        offset += records.length;
        await save({ runningSince: this.now() });
      }
      run.status = run.counts.badRows === 0 ? 'Synced' : goodRows > 0 ? 'Partial Failed' : 'Failed';
      if (run.status === 'Failed') run.message = 'Every row was refused; see the reasons below.';
    } catch (err) {
      run.status = 'Failed';
      // Anything else is an internal fault, whose text is not for the screen.
      run.message =
        err instanceof ClientApiError ? err.message : 'The run stopped on an internal error. Try again.';
    }

    run.finishedAt = this.now().toISOString();
    const imported = mode !== 'dry_run' && run.status !== 'Failed';
    await save({
      runningSince: null,
      ...(imported
        ? {
            lastSyncAt: startedAt,
            ...(mode === 'backfill' ? { backfilledAt: startedAt } : {}),
          }
        : {}),
    });
    await this.log(row, run, goodRows);
    return run;
  }

  private async log(row: ExternalIntegration, run: PullRun, goodRows: number): Promise<void> {
    const prisma = this.getPrisma();
    const c = run.counts;
    const line = (name: string, value: { new: number; existing: number }) =>
      `${name} ${value.new} new, ${value.existing} existing`;
    try {
      await prisma.externalSyncLog.create({
        data: {
          customerId: row.customerId,
          integrationId: row.id,
          action: { dry_run: 'PULL_DRY_RUN', backfill: 'PULL_BACKFILL', sync: 'PULL_SYNC' }[run.mode],
          recordsProcessed: goodRows + c.badRows,
          successRecords: goodRows,
          failedRecords: c.badRows,
          status: run.status === 'Synced' ? 'Success' : run.status === 'Failed' ? 'Failed' : 'Partial',
          // Counts only: the rows themselves, with names and numbers, stay in the run result.
          message:
            run.message ??
            [
              line('contacts', c.contacts),
              line('appointments', c.appointments),
              line('plans', c.memberships),
              line('payments', c.payments),
              `bad rows ${c.badRows}`,
            ].join('; '),
        },
      });
      if (run.mode !== 'dry_run') {
        await prisma.externalIntegration.update({
          where: { id: row.id },
          data: { lastSyncAt: new Date(run.finishedAt!), lastSyncStatus: run.status, connected: run.status !== 'Failed' },
        });
      }
    } catch {
      // the run itself is already saved
    }
  }

  private async importPage(
    row: ExternalIntegration,
    records: unknown[],
    offset: number,
    mode: PullMode,
    startedAt: Date,
    counts: PullCounts,
    badRow: (entry: PullRun['errors'][number]) => void
  ): Promise<number> {
    const { customerId } = row;
    const result = await new ExternalContactsService(this.getPrisma).pushContacts(records, {
      customerId,
      integrationId: row.id,
      pull: {
        recordInTransaction: async (tx, saved) => {
          // Backfill covers everything it touches; a later sync only what it adds.
          const marked = (
            type: ImportRecordType,
            items: Array<{ id: string; isNew: boolean }>
          ) =>
            items
              .filter((item) => mode === 'backfill' || item.isNew)
              .map((item) => ({
                id: crypto.randomUUID(),
                customerId,
                recordType: type,
                recordId: item.id,
                cutoff: startedAt,
              }));
          const data = [
            ...marked('contact', [saved.contact]),
            ...marked('appointment', saved.appointments),
            ...marked('invoice', saved.invoices),
            ...marked('membership', saved.memberships),
          ];
          if (!data.length) return;
          await tx.externalImportMark.createMany({ data, skipDuplicates: true });
          // A repeated backfill moves the cutoff forward for records an earlier pull had marked.
          if (mode === 'backfill') {
            await tx.externalImportMark.updateMany({
              where: { customerId, recordId: { in: data.map((mark) => mark.recordId) } },
              data: { cutoff: startedAt },
            });
          }
        },
        afterSave: async (saved: SavedContact) => {
          tally(counts.contacts, saved.contact.isNew);
          for (const item of saved.memberships) tally(counts.memberships, item.isNew);
          for (const item of saved.invoices) {
            tally(counts.payments, item.isNew);
            // Paid ones are already stopped by the save; a part payment changes the amount quoted.
            if (!item.isNew && item.outstanding > 0) {
              await this.automations.syncQueuedPaymentJobs({
                customerId,
                invoiceId: item.id,
                currency: item.currency,
                outstanding: item.outstanding,
              });
            }
          }
          for (const item of saved.appointments) {
            tally(counts.appointments, item.isNew);
            const appointment = await this.getPrisma().appointment.findFirst({
              where: { id: item.id, customerId },
            });
            if (appointment) {
              await this.automations.syncImportedAppointment(appointment, item.moved, startedAt);
            }
          }
        },
      },
    });
    for (const error of result.errors) {
      badRow({ row: offset + error.index + 1, name: error.name, phone: error.phone, error: error.error });
    }
    return result.created + result.updated;
  }

  /** Dry run: the same checks as an import, reading only. */
  private async countPage(
    customerId: string,
    records: unknown[],
    offset: number,
    counts: PullCounts,
    badRow: (entry: PullRun['errors'][number]) => void
  ): Promise<number> {
    const prisma = this.getPrisma();
    let good = 0;
    for (const [index, raw] of records.entries()) {
      const text = (key: string) => {
        const value = (raw as Record<string, unknown> | null)?.[key];
        return typeof value === 'string' ? value : undefined;
      };
      const reject = (error: string) =>
        badRow({ row: offset + index + 1, name: text('name'), phone: text('phone'), error });

      const parsed = pulledContactItemSchema.safeParse(raw);
      if (!parsed.success) {
        reject(parsed.error.issues.map((i) => `${i.path.join('.') || 'record'}: ${i.message}`).join('; '));
        continue;
      }
      const data = parsed.data;
      const phone = normalizeAndValidatePhone(data.phone);
      if (!phone) {
        reject('Invalid phone number format; expected 7 to 15 digits (e.g. +919876543210)');
        continue;
      }
      let contact: { id: string } | null;
      try {
        contact = await findExistingContact(prisma, customerId, data.externalId, phone);
      } catch (err) {
        reject((err as Error).message);
        continue;
      }
      good += 1;
      tally(counts.contacts, !contact);
      for (const item of data.appointments ?? []) {
        const found = await prisma.appointment.findFirst({
          where: { customerId, externalAppointmentId: item.externalId },
          select: { id: true },
        });
        tally(counts.appointments, !found);
      }
      for (const item of data.memberships ?? []) {
        const found = await prisma.contactMembership.findFirst({
          where: { customerId, externalId: item.externalId },
          select: { id: true },
        });
        tally(counts.memberships, !found);
      }
      for (const item of data.payments ?? []) {
        const found = await prisma.paymentInvoice.findFirst({
          where: {
            customerId,
            OR: [{ externalId: item.externalId }, { invoiceNumber: item.invoiceNo || item.externalId }],
          },
          select: { id: true },
        });
        tally(counts.payments, !found);
      }
    }
    return good;
  }

  /** The workspace's time zone, or the one reminders assume when none is set. */
  private async workspaceZone(customerId: string): Promise<string> {
    const customer = await this.getPrisma().customer.findFirst({
      where: { id: customerId },
      select: { brandingConfig: true },
    });
    const zone = (customer?.brandingConfig as { timezone?: string } | null)?.timezone;
    return this.automations.resolveTenantTimeZone(
      this.getPrisma(),
      customerId,
      zone || DEFAULT_QUIET_TIMEZONE
    );
  }

  /**
   * Called every minute. Between 02:00 and 06:00 workspace time each backfilled, switched-on
   * connection is pulled once, with up to three tries an hour apart if it fails.
   */
  async runNightly(): Promise<number> {
    if (this.nightlyRunning) return 0;
    this.nightlyRunning = true;
    let ran = 0;
    try {
      const prisma = this.getPrisma();
      const states = await prisma.externalPullState
        .findMany({ where: { backfilledAt: { not: null } } })
        .catch((err: { code?: string }) => {
          // No table before migration 0025, so there is nothing to pull yet.
          if (err.code === 'P2021') return [];
          throw err;
        });
      for (const state of states) {
        try {
          const row = await prisma.externalIntegration.findFirst({
            where: { id: state.integrationId, deletedAt: null, enabled: true },
          });
          if (!row || !nightlyWanted(row) || !this.backfilled(row, state) || this.isRunning(state)) continue;
          const now = this.now();
          const zone = await this.workspaceZone(row.customerId);
          const local = getLocalPartsInTimeZone(now, zone);
          if (local.hour < NIGHTLY_FROM_HOUR || local.hour >= NIGHTLY_UNTIL_HOUR) continue;
          const day = `${local.year}-${String(local.month).padStart(2, '0')}-${String(local.day).padStart(2, '0')}`;
          const today = state.nightlyDay === day;
          if (today) {
            const failed = (state.lastRun as PullRun | null)?.status === 'Failed';
            const waited = now.getTime() - (state.nightlyTriedAt?.getTime() ?? 0) >= 60 * 60 * 1000;
            if (!failed || !waited || state.nightlyAttempts >= NIGHTLY_ATTEMPTS) continue;
          }
          const { done } = await this.begin(row, 'sync');
          await prisma.externalPullState.update({
            where: { integrationId: row.id },
            data: {
              nightlyDay: day,
              nightlyAttempts: today ? state.nightlyAttempts + 1 : 1,
              nightlyTriedAt: now,
            },
          });
          await done;
          ran += 1;
        } catch {
          // one workspace's fault must not stop the others
        }
      }
    } finally {
      this.nightlyRunning = false;
    }
    return ran;
  }
}
