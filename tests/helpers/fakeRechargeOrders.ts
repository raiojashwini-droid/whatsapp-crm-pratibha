/** In-memory stand-in for the PaymentFollowUp table. */
export function fakeFollowUps() {
  const rows: Array<Record<string, unknown>> = [];
  const matches = (where: Record<string, unknown>) =>
    rows.find((r) => Object.entries(where).every(([k, v]) => r[k] === v)) ?? null;
  return {
    rows,
    findFirst: async ({ where }: { where: Record<string, unknown> }) => matches(where),
    upsert: async (args: {
      where: { eventReference_reason: Record<string, unknown> };
      create: Record<string, unknown>;
    }) => {
      const found = matches(args.where.eventReference_reason);
      if (found) return found;
      const row = { id: `followup-${rows.length + 1}`, status: 'Open', ...args.create };
      rows.push(row);
      return row;
    },
  };
}

/** In-memory stand-in for the RechargeOrder table. */
export function fakeRechargeOrders() {
  const rows: Array<Record<string, unknown>> = [];
  const byRef = (ref: unknown) => rows.find((r) => r.orderReference === ref) ?? null;
  const create = async ({ data }: { data: Record<string, unknown> }) => {
    if (byRef(data.orderReference)) throw new Error('Unique constraint failed: orderReference');
    const row = {
      id: `order-${rows.length + 1}`,
      status: 'Pending',
      failedAttempts: [],
      transactionId: null,
      ...data,
    };
    rows.push(row);
    return row;
  };
  return {
    rows,
    create,
    findUnique: async ({ where }: { where: { orderReference: string } }) =>
      byRef(where.orderReference),
    upsert: async (args: {
      where: { orderReference: string };
      create: Record<string, unknown>;
      update: Record<string, unknown>;
    }) => {
      const found = byRef(args.where.orderReference);
      return found ? Object.assign(found, args.update) : create({ data: args.create });
    },
  };
}
