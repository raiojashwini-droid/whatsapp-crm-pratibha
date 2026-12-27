import { describe, expect, it, vi } from 'vitest';
import { OpenAiProvider } from '../../src/modules/ai-agent/providers/openAi.provider';
import { aggregateUsage } from '../../src/modules/ai-agent/aiEvaluation';

const request = { apiKey: 'sk-test-not-real', messages: [{ role: 'user' as const, content: 'hi' }] };
const ok = () =>
  new Response(
    JSON.stringify({
      choices: [{ message: { content: 'Hello' } }],
      usage: { prompt_tokens: 10000, completion_tokens: 2000 },
    })
  );
const fail = (status: number, message: string, code?: string) =>
  new Response(JSON.stringify({ error: { message, code } }), { status });

function run(...replies: Array<() => Response>) {
  const bodies: Array<Record<string, unknown>> = [];
  const fetchImpl = vi.fn(async (_url: unknown, init: { body: string }) => {
    bodies.push(JSON.parse(init.body));
    return replies[bodies.length - 1]!();
  });
  const result = new OpenAiProvider('gpt-4o-mini', fetchImpl as never).generateCompletion(request);
  return { result, bodies };
}

const timeout = (): Response => {
  throw new DOMException('The operation timed out', 'TimeoutError');
};

describe('AI model fallback', () => {
  it('leaves the main model call unchanged when it works', async () => {
    const { result, bodies } = run(ok);
    await expect(result).resolves.toMatchObject({ model: 'gpt-4o-mini', estimatedCostUsd: 0.0027 });
    expect(bodies).toEqual([
      { model: 'gpt-4o-mini', messages: request.messages, max_completion_tokens: 400, temperature: 0.4 },
    ]);
  });

  it.each([
    ['a timeout', timeout],
    ['a server error', () => fail(503, 'overloaded')],
    ['a rate limit', () => fail(429, 'slow down')],
    ['a removed model', () => fail(404, 'no such model', 'model_not_found')],
  ])('tries the fallback model once after %s', async (_label, first) => {
    const { result, bodies } = run(first, ok);
    await expect(result).resolves.toMatchObject({ model: 'gpt-6-luna', estimatedCostUsd: 0.002 });
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toMatchObject({ model: 'gpt-6-luna', reasoning_effort: 'none' });
  });

  it('fails with the original error when the fallback is not accessible', async () => {
    const { result, bodies } = run(
      () => fail(503, 'main is down'),
      () => fail(403, 'no access to model', 'model_not_found')
    );
    await expect(result).rejects.toThrow('main is down');
    expect(bodies).toHaveLength(2);

    await expect(run(timeout, () => fail(404, 'no access')).result).rejects.toMatchObject({ name: 'TimeoutError' });
  });

  it('does not use the fallback for a bad key or bad request', async () => {
    const { result, bodies } = run(() => fail(401, 'Incorrect API key'));
    await expect(result).rejects.toThrow('Incorrect API key');
    expect(bodies).toHaveLength(1);
  });

  it('adds up cost per chat', () => {
    const row = (conversationId: string | null, details: string, cost: number) => ({
      conversationId, activityType: 'AutoReply', provider: 'chatgpt', details, status: 'Success',
      tokenCostUsd: cost, createdAt: new Date('2026-12-01T00:00:00Z'),
    });
    const usage = aggregateUsage([
      row('a', 'Model: gpt-4o-mini | Tokens: 100+20', 0.001),
      row('a', 'Delivery failed (gpt-6-luna) | Tokens: 50+10 | Model: x', 0.002),
      row('b', 'Telegram (gpt-4o-mini) | Tokens: 10+5', 0.0005),
      row(null, 'Model: gpt-4o-mini | Tokens: 1+1', 0.0001),
    ]);
    expect(usage.byConversation).toEqual([
      { conversationId: 'a', requests: 2, promptTokens: 150, completionTokens: 30, costUsd: 0.003 },
      { conversationId: 'b', requests: 1, promptTokens: 10, completionTokens: 5, costUsd: 0.0005 },
    ]);
  });
});
