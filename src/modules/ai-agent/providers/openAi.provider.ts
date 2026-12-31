import { BadRequestError } from '../../../common/errors/AppError';
import type {
  AiChatMessage,
  AiCompletionRequest,
  AiCompletionResponse,
  AiProvider,
} from './aiProvider.interface';

export const DEFAULT_FALLBACK_MODEL = 'gpt-6-luna';

// USD per 1M tokens [input, output]. Other models keep the gpt-4o-mini estimate.
const MODEL_RATES: Record<string, [number, number]> = { 'gpt-6-luna': [0.1, 0.5] };
const DEFAULT_RATES: [number, number] = [0.15, 0.6];

/** The main model is unreachable (timeout, network, overload, removed), as opposed to a bad request or key. */
class ModelUnavailableError extends BadRequestError {}

export class OpenAiProvider implements AiProvider {
  readonly id = 'chatgpt' as const;

  constructor(
    private readonly defaultModel: string = 'gpt-4o-mini',
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly fallbackModel: string = DEFAULT_FALLBACK_MODEL
  ) {}

  async generateCompletion(request: AiCompletionRequest): Promise<AiCompletionResponse> {
    const model = request.model || this.defaultModel;
    try {
      return await this.complete(request, model);
    } catch (err) {
      // fetch() itself throws on timeout or network failure; those are not AppErrors.
      const unavailable = err instanceof ModelUnavailableError || !(err instanceof BadRequestError);
      if (!unavailable || model === this.fallbackModel) throw err;
      try {
        return await this.complete(request, this.fallbackModel);
      } catch {
        throw err; // same failure as without a fallback
      }
    }
  }

  private async complete(request: AiCompletionRequest, model: string): Promise<AiCompletionResponse> {
    const maxCompletionTokens = request.maxTokens ?? 400;

    const sendChatRequest = async (opts: {
      useLegacyMaxTokens?: boolean;
      omitTemperature?: boolean;
    }) => {
      const bodyPayload: Record<string, unknown> = {
        model,
        messages: request.messages.map(toOpenAiMessage),
        ...(request.tools?.length
          ? { tools: request.tools.map((tool) => ({ type: 'function', function: tool })) }
          : {}),
        // GPT-6 models reason by default, which can use up the whole reply budget.
        ...(model.startsWith('gpt-6') ? { reasoning_effort: 'none' } : {}),
        ...(opts.useLegacyMaxTokens
          ? { max_tokens: maxCompletionTokens }
          : { max_completion_tokens: maxCompletionTokens }),
      };
      if (!opts.omitTemperature) {
        bodyPayload.temperature = request.temperature ?? 0.4;
      }

      const res = await this.fetchImpl('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        signal: AbortSignal.timeout(25000),
        headers: {
          Authorization: `Bearer ${request.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(bodyPayload),
      });

      const data = (await res.json().catch(() => ({}))) as {
        choices?: Array<{
          message?: {
            content?: string;
            tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
          };
        }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
        error?: { message?: string; param?: string; code?: string };
      };
      return { res, data };
    };

    let { res: response, data: payload } = await sendChatRequest({});

    if (!response.ok && response.status === 400) {
      const errMsg = String(payload?.error?.message || '').toLowerCase();
      const errParam = String(payload?.error?.param || '').toLowerCase();
      if (errParam === 'max_completion_tokens' || errMsg.includes('max_completion_tokens')) {
        ({ res: response, data: payload } = await sendChatRequest({
          useLegacyMaxTokens: true,
        }));
      } else if (errParam === 'temperature' || errMsg.includes('temperature')) {
        ({ res: response, data: payload } = await sendChatRequest({
          omitTemperature: true,
        }));
      }
    }

    if (!response.ok) {
      const errMsg = String(payload?.error?.message || '').toLowerCase();
      const errParam = String(payload?.error?.param || '').toLowerCase();
      const reasoningEffortRejected =
        response.status === 400 &&
        (errParam === 'reasoning_effort' || errMsg.includes('reasoning_effort'));
      const unavailable =
        response.status === 429 ||
        response.status === 404 ||
        response.status >= 500 ||
        payload?.error?.code === 'model_not_found' ||
        reasoningEffortRejected;
      const ErrorType = unavailable ? ModelUnavailableError : BadRequestError;
      throw new ErrorType(
        payload?.error?.message || `OpenAI API request failed (${response.status})`
      );
    }

    const reply = payload.choices?.[0]?.message?.content?.trim() ?? '';
    const toolCalls = request.tools?.length
      ? (payload.choices?.[0]?.message?.tool_calls ?? []).flatMap((call) =>
          call.id && call.function?.name
            ? [{ id: call.id, name: call.function.name, arguments: call.function.arguments ?? '' }]
            : []
        )
      : [];
    if (!reply && toolCalls.length === 0) {
      throw new BadRequestError('OpenAI returned an empty completion');
    }

    const promptTokens = payload.usage?.prompt_tokens ?? 0;
    const completionTokens = payload.usage?.completion_tokens ?? 0;
    const [inputRate, outputRate] = MODEL_RATES[model] ?? DEFAULT_RATES;
    const estimatedCostUsd = Number(
      ((promptTokens * inputRate + completionTokens * outputRate) / 1_000_000).toFixed(4)
    );

    return {
      reply,
      model,
      provider: this.id,
      promptTokens,
      completionTokens,
      estimatedCostUsd,
      ...(toolCalls.length ? { toolCalls } : {}),
    };
  }
}

function toOpenAiMessage(message: AiChatMessage): Record<string, unknown> {
  if (message.toolCallId) {
    return { role: 'tool', tool_call_id: message.toolCallId, content: message.content };
  }
  if (message.toolCalls) {
    return {
      role: message.role,
      content: message.content || null,
      tool_calls: message.toolCalls.map((call) => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: call.arguments },
      })),
    };
  }
  return { role: message.role, content: message.content };
}

