export type DshEvent =
  | { type: 'activity'; phase: 'approval' | 'waiting' }
  | { type: 'message-delta'; text: string; messageId?: string }
  | { type: 'thought-delta'; text: string; messageId?: string }
  | {
      type: 'tool-update';
      id: string;
      status: ToolStatus;
      title: string;
      kind?: string;
      detail?: string;
      output?: string;
      locations?: string[];
      preparing?: boolean;
    }
  | { type: 'plan'; entries: Array<{ content: string; status?: string }> }
  | ({ type: 'usage' } & UsageInfo)
  | { type: 'turn-end'; stopReason: string }
  | { type: 'error'; message: string; stage: DshStage };

export type ToolStatus = 'pending' | 'running' | 'done' | 'error';

export type DshStage = 'spawn' | 'initialize' | 'session' | 'prompt' | 'protocol';

export type ApprovalPolicy = 'ask' | 'auto-allow-read' | 'never';

export interface DshLaunchSpec {
  command: string;
  args: string[];
  cwd: string;
  /** Human readable origin, surfaced in settings/diagnostics. */
  source: string;
  env?: Record<string, string>;
}

export interface DshVersionInfo {
  dshVersion: string;
  protocolVersion: number;
}

export interface ApprovalRequest {
  sessionId: string;
  toolCallId: string;
  toolName: string;
  kind?: string;
  title: string;
  /** Paths the tool intends to touch, when the agent reported them. */
  locations: string[];
  /** Truncated, redacted raw input for display. */
  parameterSummary: string;
  options: Array<{ optionId: string; name: string; kind: string }>;
  /** Resolves with the selected option id, or null when denied/cancelled. */
  resolve: (optionId: string | null) => void;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  thought?: string;
  context?: import('../context/prompt-format').MessageContext;
  tools: ToolView[];
  parts?: MessagePart[];
  error?: string;
  streaming: boolean;
  createdAt: number;
}

export type MessagePart =
  | { type: 'text' | 'thought'; text: string; messageId?: string }
  | { type: 'tool'; toolId: string };

export interface ToolDiff {
  path: string;
  oldText?: string;
  newText: string;
}

export interface ToolView {
  id: string;
  title: string;
  kind?: string;
  status: ToolStatus;
  detail?: string;
  output?: string;
  locations?: string[];
  preparing?: boolean;
  /** Structured file changes reported by the agent (ACP `diff` content). */
  diffs?: ToolDiff[];
}

export interface UsageInfo {
  used?: number;
  size?: number;
  model?: string;
  provider?: string;
  cost?: { amount: number; currency: string };
  tokens?: { inputTokens: number; outputTokens: number; totalTokens?: number;
    cacheReadTokens?: number; cacheWriteTokens?: number; reasoningTokens?: number };
  measurement?: { baseline: string; baselineTokens: number; surfaceTokens: number; surfaceDeltaTokens: number };
}
