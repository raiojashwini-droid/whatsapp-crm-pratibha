/** A small in-memory stand-in for the Prisma calls a test makes. No database is used. */
import type { PrismaClient } from '@prisma/client';

export type Row = Record<string, any>;

const plain = (value: unknown) => (value instanceof Date ? value.getTime() : value);

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, want]) => {
    if (want === undefined) return true;
    if (key === 'OR') return (want as Row[]).some((part) => matches(row, part));
    if (key === 'AND') return ([] as Row[]).concat(want as Row).every((part) => matches(row, part));
    if (key === 'NOT') return !matches(row, want as Row);
    const have = row[key];
    if (want === null) return have === null || have === undefined;
    if (typeof want !== 'object' || want instanceof Date) return plain(have) === plain(want);
    // A compound unique key, such as customerId_externalAppointmentId.
    if (key.includes('_') && !(key in row)) return matches(row, want as Row);
    return Object.entries(want as Row).every(([op, arg]) => {
      if (op === 'mode') return true;
      if (op === 'equals') return plain(have) === plain(arg);
      if (op === 'in') return (arg as unknown[]).includes(have);
      if (op === 'notIn') return !(arg as unknown[]).includes(have);
      if (op === 'not') return arg === null ? have !== null && have !== undefined : plain(have) !== plain(arg);
      if (op === 'contains') return String(have ?? '').includes(String(arg));
      if (op === 'startsWith') return String(have ?? '').startsWith(String(arg));
      if (have === null || have === undefined) return false;
      if (op === 'gt') return (plain(have) as number) > (plain(arg) as number);
      if (op === 'gte') return (plain(have) as number) >= (plain(arg) as number);
      if (op === 'lt') return (plain(have) as number) < (plain(arg) as number);
      if (op === 'lte') return (plain(have) as number) <= (plain(arg) as number);
      throw new Error(`memoryPrisma: unknown filter ${op}`);
    });
  });
}

export function memoryPrisma(seed: Record<string, Row[]> = {}, now: () => Date = () => new Date()) {
  const tables: Record<string, Row[]> = {};
  let ids = 0;
  const nextId = () => `00000000-0000-4000-8000-${String((ids += 1)).padStart(12, '0')}`;
  const rows = (name: string) => (tables[name] ??= []);
  // The unique indexes the workflow tables rely on, enforced as the database would.
  const uniques: Record<string, string[][]> = {
    workflowRun: [['activeKey'], ['dedupeKey']],
    workflowStepSend: [['runId', 'nodeId']],
  };
  const insert = (name: string, data: Row) => {
    for (const fields of uniques[name] ?? []) {
      const taken = rows(name).some((r) => fields.every((f) => data[f] != null && r[f] === data[f]));
      if (taken) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
    }
    const row = { id: nextId(), createdAt: now(), updatedAt: now(), deletedAt: null, ...data };
    rows(name).push(row);
    return row;
  };
  for (const [name, list] of Object.entries(seed)) for (const data of list) insert(name, data);

  const model = (name: string) => {
    const find = (args: Row = {}) => {
      let found = rows(name).filter((row) => matches(row, args.where));
      const order = ([] as Row[]).concat(args.orderBy ?? [])[0];
      if (order) {
        const [key, direction] = Object.entries(order)[0]!;
        found = [...found].sort((a, b) =>
          (plain(a[key]) as any) > (plain(b[key]) as any) === (direction === 'asc') ? 1 : -1
        );
      }
      if (args.cursor) found = found.slice(found.findIndex((r) => r.id === args.cursor.id) + (args.skip ?? 0));
      return args.take ? found.slice(0, args.take) : found;
    };
    return {
      // Reads return copies, as a database would: a later write must not change them.
      findFirst: async (args?: Row) => (find(args)[0] ? { ...find(args)[0]! } : null),
      findUnique: async (args?: Row) => (find(args)[0] ? { ...find(args)[0]! } : null),
      findMany: async (args?: Row) => find(args).map((row) => ({ ...row })),
      count: async (args?: Row) => find(args).length,
      create: async ({ data }: { data: Row }) => insert(name, data),
      createMany: async ({ data, skipDuplicates }: { data: Row[]; skipDuplicates?: boolean }) => {
        for (const item of data) {
          const same = rows(name).some(
            (r) => r.recordId === item.recordId && r.recordType === item.recordType && r.customerId === item.customerId
          );
          if (!(skipDuplicates && same)) insert(name, item);
        }
        return { count: data.length };
      },
      update: async ({ where, data }: { where: Row; data: Row }) => {
        const row = find({ where })[0];
        if (!row) throw new Error(`memoryPrisma: no ${name} to update`);
        return Object.assign(row, data, { updatedAt: now() });
      },
      updateMany: async ({ where, data }: { where: Row; data: Row }) => {
        const found = find({ where });
        found.forEach((row) => Object.assign(row, data, { updatedAt: now() }));
        return { count: found.length };
      },
      upsert: async ({ where, create, update }: { where: Row; create: Row; update: Row }) => {
        const row = find({ where })[0];
        return row ? Object.assign(row, update, { updatedAt: now() }) : insert(name, create);
      },
    };
  };

  const client: Row = new Proxy(
    {},
    {
      get(cache: Row, name: string) {
        if (name === 'then') return undefined;
        if (name === '$transaction') {
          return async (work: unknown) =>
            typeof work === 'function' ? work(client) : Promise.all(work as Promise<unknown>[]);
        }
        if (name.startsWith('$')) return undefined;
        return (cache[name] ??= model(name));
      },
    }
  );
  return { prisma: client as unknown as PrismaClient, tables: tables as Record<string, Row[]>, rows };
}
