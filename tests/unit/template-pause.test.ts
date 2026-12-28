import { describe, expect, it } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { pauseAutomationsUsingTemplate, usesTemplate } from '../../src/modules/automations/templatePause';

const TPL = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const birthday = { conditions: { recipe: { kind: 'birthday', templateId: TPL } } };
const lateReminder = {
  conditions: { recipe: { kind: 'appointment', late: { enabled: true, hoursBefore: 2, templateId: TPL } } },
};
const fee = { conditions: { recipe: { kind: 'fee', reminders: [{ offsetDays: 0, templateId: TPL }] } } };
const workflow = { conditions: { workflowGraph: { nodes: [{ type: 'action', config: { templateId: TPL } }] } } };

describe('WA-2 template pause', () => {
  it('finds the template in rules, recipes and visual workflows', () => {
    for (const rule of [{ templateId: TPL }, birthday, lateReminder, fee, workflow]) {
      expect(usesTemplate(rule, TPL)).toBe(true);
      expect(usesTemplate(rule, OTHER)).toBe(false);
    }
  });

  it('ignores switched-off messages and Telegram rules', () => {
    const off = { conditions: { recipe: { kind: 'fee', reminders: [{ offsetDays: 0, enabled: false, templateId: TPL }] } } };
    expect(usesTemplate(off, TPL)).toBe(false);
    expect(usesTemplate({ templateId: TPL, conditions: { channel: 'Telegram' } }, TPL)).toBe(false);
  });

  it('pauses each user of the template and keeps why, leaving the rest alone', async () => {
    const rows = [
      { id: 'a', status: 'Active', stats: { success: 3 }, ...birthday },
      { id: 'b', status: 'Active', stats: null, templateId: OTHER },
    ];
    const prisma = {
      automation: {
        findMany: async () => rows,
        updateMany: async ({ where, data }: { where: { id: string }; data: object }) => {
          Object.assign(rows.find((r) => r.id === where.id)!, data);
          return { count: 1 };
        },
      },
    } as unknown as PrismaClient;

    const count = await pauseAutomationsUsingTemplate(
      prisma,
      'c1',
      { id: TPL, name: 'wish', language: 'en' },
      'was rejected by Meta'
    );

    expect(count).toBe(1);
    expect(rows[0]!.status).toBe('Paused');
    expect(rows[0]!.stats).toMatchObject({ success: 3, pauseReason: expect.stringContaining('rejected') });
    expect(rows[1]!.status).toBe('Active');
  });
});
