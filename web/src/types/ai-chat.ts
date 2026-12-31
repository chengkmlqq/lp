export interface ChatSessionItem {
  id: string;
  title: string;
  pinned: boolean;
  parent_session_id?: string | null;
  last_request_state?: {
    model_id?: string | null;
    thinking?: boolean | null;
  } | null;
  created_at: string;
  updated_at: string;
}

export interface ChatRefItem {
  chunk_id: string;
  score: number;
  content?: string;
  document_id?: string;
  kb_id?: string;
  meta?: Record<string, string>;
  document_title?: string;
}

export interface ChatImageItem {
  id: string;
  file_name?: string;
  file_size?: number;
  url?: string;
}

export interface ChatAttachmentItem {
  id: string;
  session_id: string;
  file_name: string;
  file_ext: string;
  media_type?: string;
  file_size: number;
  created_at: string;
}

export interface ChatToolEvent {
  id: string;
  name: string;
  arguments?: string;
  status: "running" | "done";
  result?: string;
  success?: boolean;
  error?: string;
  duration?: number;
  startMs?: number;
  card?: ToolCard | null;
}

export interface ChatMessageItem {
  id: string;
  role: "user" | "assistant";
  content: string;
  refs?: ChatRefItem[];
  thinking?: string | null;
  feedback?: string | null;
  feedback_at?: string | null;
  images?: ChatImageItem[];
  attachments?: ChatAttachmentItem[];
  tool_events?: ChatToolEvent[];
  agent?: boolean;
  agent_stats?: {
    total_duration_ms?: number;
    thinking_rounds?: number;
    tool_calls?: number;
  };
  created_at: string;
}

export interface AssistantPageContext {
  route?: string;
  page_title?: string;
  selected_text?: string;
  summary?: string;
  data?: Record<string, unknown> | null;
}

export interface QaStreamEvent {
  type: string;
  stream_id?: string;
  hits?: ChatRefItem[];
  text?: string;
  message?: string;
  message_id?: string;
  user_message_id?: string;
  stage?: string;
  status?: "running" | "done";
  title?: string;
  summary?: string;
  hits_count?: number;
  tool_calls?: Array<{ id?: string; name?: string; arguments?: string }>;
  results?: Array<{ id?: string; name?: string; result?: string; success?: boolean; error?: string }>;
  durations?: number[];
  cards?: Array<ToolCard | null>;
  total_duration_ms?: number;
  thinking_rounds?: number;
  tool_calls_count?: number;
  action?: string;
  payload?: Record<string, unknown>;
}

/** 智能助手下发的界面动作（跳转 / 待确认写操作）。 */
export interface AssistantUiAction {
  id: string;
  action: "navigate" | "confirm";
  payload: Record<string, unknown>;
  status?: "pending" | "running" | "done" | "error";
  result?: string;
}

export type ToolCard =
  | {
      kind: "diff";
      path: string;
      op: string;
      tool?: string;
      lines: Array<{ t: string; text: string }>;
      added: number;
      removed: number;
      truncated?: boolean;
    }
  | {
      kind: "command";
      command: string;
      output: string;
      exit_code?: number | null;
      truncated?: boolean;
    }
  | {
      kind: "table";
      columns: string[];
      rows: string[][];
      row_count: number;
      truncated?: boolean;
    }
  | {
      kind: "file";
      path: string;
      lines: string[];
      total_lines: number;
      truncated?: boolean;
    }
  | {
      kind: "list";
      pattern: string;
      entries: string[];
      total: number;
      truncated?: boolean;
    };

export type ModelScope = "personal" | "system";
export type ModelType = "chat" | "embedding" | "rerank" | "vllm" | "asr";

export interface ModelItem {
  id: string;
  scope: ModelScope;
  name: string;
  display_name: string;
  type: ModelType;
  source: string;
  provider: string;
  description: string;
  base_url: string;
  interface_type: string;
  dimension: number | null;
  supports_vision: boolean;
  custom_headers: Record<string, string>;
  owner_user_id: string;
  owner_team_name: string;
  is_default: boolean;
  max_concurrency: number | null;
  min_interval_s: number | null;
  thinking_control: string | null;
  max_tokens: number | null;
  context_window_tokens: number | null;
  status: string;
  api_key_masked: string;
  api_key_configured: boolean;
  created_at: string | null;
  updated_at: string | null;
}

export interface ModelProvider {
  value: string;
  label: string;
  modelTypes: string[];
  defaultUrls: Record<string, string>;
}

export interface ModelDebugResult {
  ok?: boolean;
  elapsed_ms?: number;
  request?: Record<string, unknown>;
  raw_response?: unknown;
  observations?: Record<string, unknown>;
  error?: string;
}
