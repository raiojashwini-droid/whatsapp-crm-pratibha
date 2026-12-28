import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { ACTIVE_ROLES } from '../../src/common/constants/roles';
import { buildSignatureHeaders } from '../../src/common/utils/requestSignature';
import { safePublicRequest, type TransportRequest } from '../../src/common/utils/safePublicFetch';
import { parseEnv } from '../../src/config/env';
import { AutomationsService } from '../../src/modules/automations/automations.service';

const env = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
});
const actor = { userId: 'u1', role: ACTIVE_ROLES.CUSTOMER_ADMIN, tenantCustomerId: 'cust-1' };
const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
const URL_WITH_TOKEN = 'https://hooks.example.com/private/path?token=abc123';

type Row = Record<string, unknown> & { conditions: any };

function setup(reply: number | Error = 200) {
  const rows: Row[] = [];
  const prisma = {
    automation: {
      create: async ({ data }: { data: Row }) => {
        const row = { ...data, id: `a${rows.length + 1}`, deletedAt: null };
        rows.push(row);
        return row;
      },
      findFirst: async ({ where }: { where: { id: string } }) => rows.find((r) => r.id === where.id) ?? null,
      findMany: async () => rows,
      count: async () => rows.length,
      update: async ({ where, data }: { where: { id: string }; data: Partial<Row> }) =>
        Object.assign(rows.find((r) => r.id === where.id)!, data),
    },
    automationExecution: { create: async ({ data }: { data: object }) => ({ id: 'x1', ...data }) },
  };
  const transport = vi.fn(async (_req: TransportRequest) => {
    if (reply instanceof Error) throw reply;
    return { status: reply, headers: {}, body: Buffer.from('response-body'), truncated: false };
  });
  const lookup = vi.fn(publicLookup);
  const service = new AutomationsService(() => prisma as unknown as PrismaClient, undefined, {
    env,
    transport,
    lookup,
  });
  return { rows, transport, lookup, service };
}

const graph = (config: Record<string, unknown>, id = 'h1') => ({
  workflowGraph: {
    version: 1,
    nodes: [
      { id: 't1', type: 'trigger', label: 'Start', config: {} },
      { id, type: 'webhook', label: 'Hook', config },
    ],
    edges: [{ id: 'e1', source: 't1', target: id, condition: 'default' }],
  },
});
const config = {
  url: URL_WITH_TOKEN,
  secret: 'signing-secret',
  authHeaderName: 'Authorization',
  authHeaderValue: 'Bearer top-secret',
  bodyTemplate: '{"name":"{{name}}"}',
};
const create = (service: AutomationsService, conditions: object) =>
  service.create(
    { name: 'Flow', type: 'visual_workflow', triggerType: 'EXTERNAL_EVENT', status: 'Active', conditions } as never,
    actor
  );
const run = (service: AutomationsService, isTest: boolean) =>
  service.executeWorkflow('a1', { recipientName: 'Asha', recipientPhone: '+919876500001', isTest }, actor);
const hookConfig = (value: { conditions?: unknown }) =>
  (value.conditions as ReturnType<typeof graph>).workflowGraph.nodes[1]!.config;

describe('WA-6: graph HTTP and webhook steps', () => {
  it('test mode and test-run make no HTTP call and no DNS lookup', async () => {
    const { service, transport, lookup } = setup();
    await create(service, graph(config));
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const executed = (await run(service, true)) as any;
    const tested = (await service.testRun('a1', { recipientName: 'A', recipientPhone: '+919876500001' }, actor)) as any;

    for (const result of [executed, tested]) {
      expect(result.status).toBe('Success');
      expect(result.stepResults[1].detail).toBe('Test: POST hooks.example.com not called');
    }
    expect(transport).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('encrypts secrets, masks them in responses and keeps them when the mask is saved back', async () => {
    const { service, rows } = setup();
    const created = await create(service, graph(config));
    const stored = { ...hookConfig(rows[0]!) };

    expect(stored.secret).toMatch(/^enc:v1:/);
    expect(stored.authHeaderValue).toMatch(/^enc:v1:/);
    expect(JSON.stringify(rows[0])).not.toContain('top-secret');
    expect(hookConfig(created)).toMatchObject({ secret: '****', authHeaderValue: '****' });
    const listed = await service.list({ page: 1, limit: 10 } as never, actor);
    expect(hookConfig(listed.items[0]!)).toMatchObject({ secret: '****', authHeaderValue: '****' });

    const updated = await service.update('a1', { conditions: created.conditions as never }, actor);
    expect(hookConfig(rows[0]!)).toMatchObject({ secret: stored.secret, authHeaderValue: stored.authHeaderValue });
    expect(hookConfig(updated).secret).toBe('****');

    await service.update('a1', { conditions: graph({ ...config, secret: '', authHeaderValue: 'new' }) }, actor);
    expect(hookConfig(rows[0]!).secret).toBeUndefined();
    expect(hookConfig(rows[0]!).authHeaderValue).not.toBe(stored.authHeaderValue);
  });

  it('rejects a mask that has no saved secret behind it, and reserved header names', async () => {
    const { service } = setup();
    await expect(create(service, graph({ ...config, secret: '****' }))).rejects.toThrow(/secret again/);
    await expect(create(service, graph({ ...config, authHeaderName: 'Host' }))).rejects.toThrow(/not allowed/);
  });

  it('loads and runs a workflow saved before encryption, with its plain secret', async () => {
    const { service, rows, transport } = setup();
    rows.push({ id: 'a1', customerId: 'cust-1', name: 'Old', deletedAt: null, conditions: graph(config) });

    expect((await run(service, false)).status).toBe('Success');
    const sent = transport.mock.calls[0]![0];
    expect(sent).toMatchObject({ method: 'POST', address: '93.184.216.34', body: '{"name":"Asha"}' });
    expect(sent.headers.Authorization).toBe('Bearer top-secret');
    expect(sent.headers['X-WCRM-Signature-V1']).toBe(
      buildSignatureHeaders('signing-secret', sent.body!, Number(sent.headers['X-WCRM-Timestamp']) * 1000).signature
    );
  });

  it('decrypts saved secrets when sending', async () => {
    const { service, transport } = setup();
    await create(service, graph(config));
    await run(service, false);
    expect(transport.mock.calls[0]![0].headers.Authorization).toBe('Bearer top-secret');
  });

  it.each([
    [500, 'POST hooks.example.com -> 500'],
    [302, 'Unsafe HTTP redirect (302) blocked: POST hooks.example.com'],
    [new Error('connect failed for /private/path?token=abc123'), 'POST hooks.example.com failed: no response'],
  ])('records only method, host and status (%s)', async (reply, expected) => {
    const { service } = setup(reply as number | Error);
    await create(service, graph(config));
    const result = (await run(service, false)) as any;

    expect(result.status).toBe('Failed');
    expect(result.reason).toBe(expected);
    expect(JSON.stringify(result)).not.toMatch(/private\/path|abc123|top-secret|response-body/);
  });

  it.each(['http://127.0.0.1/x', 'http://[::ffff:7f00:1]/', 'http://169.254.169.254/latest', 'http://localhost/', 'https://example.com:8443/'])(
    'blocks %s before any call',
    async (url) => {
      const { transport } = setup();
      await expect(safePublicRequest(url, { method: 'POST', transport, lookup: publicLookup })).rejects.toThrow();
      expect(transport).not.toHaveBeenCalled();
    }
  );

  it('blocks a host that resolves to any private address', async () => {
    const { transport } = setup();
    const lookup = async () => [...(await publicLookup()), { address: '10.0.0.5', family: 4 }];
    await expect(safePublicRequest('https://mixed.example.com/', { method: 'POST', transport, lookup })).rejects.toThrow();
    expect(transport).not.toHaveBeenCalled();
  });
});
