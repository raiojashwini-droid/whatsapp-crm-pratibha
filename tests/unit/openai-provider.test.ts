import { describe, expect, it, vi } from 'vitest';
import { OpenAiProvider } from '../../src/modules/ai-agent/providers/openAi.provider';

const baseRequest = {
  apiKey: 'sk-test-not-real',
  messages: [{ role: 'user' as const, content: 'Hello' }],
};

const okResponse = (reply = 'Fallback reply') =>
  new Response(
    JSON.stringify({
      choices: [{ message: { content: reply } }],
      usage: { prompt_tokens: 50, completion_tokens: 20 },
    }),
    { status: 200 }
  );

describe('OpenAiProvider reasoning_effort fallback', () => {
  it('falls back when primary model returns HTTP 400 with error.param = "reasoning_effort"', async () => {
    const modelsCalled: string[] = [];
    const fetchImpl = vi.fn(async (_url: unknown, init: { body: string }) => {
      const parsed = JSON.parse(init.body) as { model: string };
      modelsCalled.push(parsed.model);
      if (modelsCalled.length === 1) {
        return new Response(
          JSON.stringify({
            error: {
              message: "Unsupported parameter: 'reasoning_effort' is not supported with this model.",
              param: 'reasoning_effort',
            },
          }),
          { status: 400 }
        );
      }
      return okResponse('Reply from fallback model');
    });

    const provider = new OpenAiProvider('gpt-6-primary', fetchImpl as never, 'gpt-4o-mini');
    const res = await provider.generateCompletion(baseRequest);

    expect(res.reply).toBe('Reply from fallback model');
    expect(res.model).toBe('gpt-4o-mini');
    expect(modelsCalled).toEqual(['gpt-6-primary', 'gpt-4o-mini']);
  });

  it('falls back when primary model returns HTTP 400 with message containing "reasoning_effort"', async () => {
    const modelsCalled: string[] = [];
    const fetchImpl = vi.fn(async (_url: unknown, init: { body: string }) => {
      const parsed = JSON.parse(init.body) as { model: string };
      modelsCalled.push(parsed.model);
      if (modelsCalled.length === 1) {
        return new Response(
          JSON.stringify({
            error: {
              message: 'Invalid value for reasoning_effort for this model',
            },
          }),
          { status: 400 }
        );
      }
      return okResponse('Fallback worked');
    });

    const provider = new OpenAiProvider('gpt-6-primary', fetchImpl as never, 'gpt-4o-mini');
    const res = await provider.generateCompletion(baseRequest);

    expect(res.reply).toBe('Fallback worked');
    expect(res.model).toBe('gpt-4o-mini');
    expect(modelsCalled).toEqual(['gpt-6-primary', 'gpt-4o-mini']);
  });

  it('does not use the fallback for an invalid API key error', async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        JSON.stringify({
          error: {
            message: 'Incorrect API key provided',
            code: 'invalid_api_key',
          },
        }),
        { status: 401 }
      )
    );

    const provider = new OpenAiProvider('gpt-6-primary', fetchImpl as never, 'gpt-4o-mini');
    await expect(provider.generateCompletion(baseRequest)).rejects.toThrow(
      'Incorrect API key provided'
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
