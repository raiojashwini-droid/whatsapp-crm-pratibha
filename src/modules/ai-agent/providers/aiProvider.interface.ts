export type AiProviderId = 'chatgpt' | 'gemini' | 'claude';

export interface AiToolCall {
  id: string;
  name: string;
  /** JSON text exactly as the model wrote it: untrusted. */
  arguments: string;
}

export interface AiToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface AiChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  /** On an assistant turn that asked for tools. */
  toolCalls?: AiToolCall[];
  /** On a tool result. */
  toolCallId?: string;
}

export interface AiCompletionRequest {
  messages: AiChatMessage[];
  apiKey: string;
  model?: string;
  maxTokens?: number;
  temperature?: number;
  tools?: AiToolDefinition[];
}

export interface AiCompletionResponse {
  reply: string;
  model: string;
  provider: AiProviderId;
  promptTokens: number;
  completionTokens: number;
  estimatedCostUsd: number;
  /** Set when the model wants tools run before it answers; `reply` may then be empty. */
  toolCalls?: AiToolCall[];
}

export interface AiProvider {
  readonly id: AiProviderId;
  generateCompletion(request: AiCompletionRequest): Promise<AiCompletionResponse>;
}

