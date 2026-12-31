"use client";

import { fetchWithAuth, readApiError } from "@/lib/api";
import type {
  AssistantPageContext,
  ChatAttachmentItem,
  ChatMessageItem,
  ChatSessionItem,
  ModelDebugResult,
  ModelItem,
  ModelProvider,
  QaStreamEvent,
} from "@/types/ai-chat";

export interface ApiEnvelope<T> {
  success: boolean;
  data: T;
  message?: string;
}

async function request<T>(path: string, init?: RequestInit): Promise<ApiEnvelope<T>> {
  const resp = await fetchWithAuth(path, init);
  if (!resp.ok) {
    throw new Error(await readApiError(resp));
  }
  return (await resp.json()) as ApiEnvelope<T>;
}

function jsonInit(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

// ---------------------------------------------------------------------------
// 会话
// ---------------------------------------------------------------------------

export function apiCreateSession(title?: string, lastRequestState?: Record<string, unknown> | null) {
  return request<ChatSessionItem>(
    "/api/v1/ai-chat/sessions",
    jsonInit("POST", { title: title || null, last_request_state: lastRequestState || null }),
  );
}

export function apiListSessions(page = 1, pageSize = 100) {
  return request<{ items: ChatSessionItem[]; total: number }>(
    `/api/v1/ai-chat/sessions?page=${page}&page_size=${pageSize}`,
  );
}

export function apiUpdateSession(
  sessionId: string,
  patch: {
    title?: string;
    pinned?: boolean;
    last_request_state?: Record<string, unknown> | null;
  },
) {
  return request<ChatSessionItem>(
    `/api/v1/ai-chat/sessions/${encodeURIComponent(sessionId)}`,
    jsonInit("PUT", patch),
  );
}

export function apiDeleteSession(sessionId: string) {
  return request<{ deleted: string }>(
    `/api/v1/ai-chat/sessions/${encodeURIComponent(sessionId)}`,
    { method: "DELETE" },
  );
}

export function apiBatchDeleteSessions(sessionIds: string[]) {
  return request<{ deleted: number }>(
    "/api/v1/ai-chat/sessions/batch-delete",
    jsonInit("POST", { session_ids: sessionIds }),
  );
}

export function apiClearSessionMessages(sessionId: string) {
  return request<{ cleared: string }>(
    `/api/v1/ai-chat/sessions/${encodeURIComponent(sessionId)}/messages`,
    { method: "DELETE" },
  );
}

export function apiGenerateTitle(sessionId: string) {
  return request<{ title: string }>(
    `/api/v1/ai-chat/sessions/${encodeURIComponent(sessionId)}/generate-title`,
    { method: "POST" },
  );
}

export function apiRecommendQuestions(count = 3) {
  return request<{ questions: string[] }>(
    "/api/v1/ai-chat/sessions/recommendations",
    jsonInit("POST", { count }),
  );
}

export function apiFollowUp(sessionId: string, lastAnswer: string, count = 3) {
  return request<{ questions: string[] }>(
    "/api/v1/ai-chat/sessions/follow-up",
    jsonInit("POST", { session_id: sessionId, last_answer: lastAnswer, count }),
  );
}

export function apiLoadSessionMessages(sessionId: string) {
  return request<{ items: ChatMessageItem[] }>(
    `/api/v1/ai-chat/sessions/${encodeURIComponent(sessionId)}/messages`,
  );
}

export function apiDeleteSessionMessage(sessionId: string, messageId: string) {
  return request<{ deleted: string }>(
    `/api/v1/ai-chat/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}`,
    { method: "DELETE" },
  );
}

export function apiSubmitMessageFeedback(
  sessionId: string,
  messageId: string,
  feedbackType: "like" | "dislike" | null,
) {
  return request<ChatMessageItem>(
    `/api/v1/ai-chat/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/feedback`,
    jsonInit("POST", { feedback_type: feedbackType }),
  );
}

export function apiSearchMessages(keyword: string, limit = 20) {
  return request<{ items: Array<ChatMessageItem & { session_id: string; session_title: string }> }>(
    "/api/v1/ai-chat/sessions/search",
    jsonInit("POST", { keyword, limit }),
  );
}

export function apiForkSession(sessionId: string, messageId?: string, title?: string) {
  return request<{ id: string; title: string; message_count: number }>(
    `/api/v1/ai-chat/sessions/${encodeURIComponent(sessionId)}/fork`,
    jsonInit("POST", { message_id: messageId || null, title: title || null }),
  );
}

export function apiRewindSession(sessionId: string, messageId: string) {
  return request<{ session_id: string; removed: number; remaining: number }>(
    `/api/v1/ai-chat/sessions/${encodeURIComponent(sessionId)}/rewind`,
    jsonInit("POST", { message_id: messageId }),
  );
}

// ---------------------------------------------------------------------------
// 附件
// ---------------------------------------------------------------------------

export function apiListAttachments(sessionId: string) {
  return request<{ items: ChatAttachmentItem[] }>(
    `/api/v1/ai-chat/sessions/${encodeURIComponent(sessionId)}/attachments`,
  );
}

export async function apiUploadAttachment(
  sessionId: string,
  file: File,
): Promise<ApiEnvelope<ChatAttachmentItem>> {
  const form = new FormData();
  form.append("file", file);
  const resp = await fetchWithAuth(
    `/api/v1/ai-chat/sessions/${encodeURIComponent(sessionId)}/attachments`,
    { method: "POST", body: form },
  );
  if (!resp.ok) {
    throw new Error(await readApiError(resp));
  }
  return (await resp.json()) as ApiEnvelope<ChatAttachmentItem>;
}

export function apiDeleteAttachment(sessionId: string, attachmentId: string) {
  return request<{ deleted: string }>(
    `/api/v1/ai-chat/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attachmentId)}`,
    { method: "DELETE" },
  );
}

export function apiGetAttachmentContent(sessionId: string, attachmentId: string) {
  return request<ChatAttachmentItem & { content: string }>(
    `/api/v1/ai-chat/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attachmentId)}/content`,
  );
}

// ---------------------------------------------------------------------------
// 模型注册表
// ---------------------------------------------------------------------------

export function apiListModels(params?: { type?: string; scope?: string }) {
  const qs = new URLSearchParams();
  if (params?.type) qs.set("type", params.type);
  if (params?.scope) qs.set("scope", params.scope);
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return request<{ items: ModelItem[]; is_admin: boolean; resolved_default_id?: string | null }>(
    `/api/v1/ai-models${suffix}`,
  );
}

export function apiListModelProviders() {
  return request<{ items: ModelProvider[] }>("/api/v1/ai-models/providers");
}

export interface ModelPayload {
  scope: string;
  name: string;
  display_name?: string | null;
  type: string;
  source?: string;
  provider?: string | null;
  description?: string | null;
  base_url?: string | null;
  api_key?: string | null;
  interface_type?: string | null;
  dimension?: number | null;
  supports_vision?: boolean;
  custom_headers?: Record<string, string> | null;
  is_default?: boolean;
  max_concurrency?: number | null;
  min_interval_s?: number | null;
  thinking_control?: string | null;
  max_tokens?: number | null;
  context_window_tokens?: number | null;
}

export function apiCreateModel(payload: ModelPayload) {
  return request<{ item: ModelItem }>("/api/v1/ai-models", jsonInit("POST", payload));
}

export function apiUpdateModel(id: string, payload: Partial<ModelPayload>) {
  return request<{ item: ModelItem }>(
    `/api/v1/ai-models/${encodeURIComponent(id)}`,
    jsonInit("PUT", payload),
  );
}

export function apiDeleteModel(id: string) {
  return request<{ deleted: boolean }>(
    `/api/v1/ai-models/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}

export function apiSetModelDefault(id: string) {
  return request<{ item: ModelItem }>(
    `/api/v1/ai-models/${encodeURIComponent(id)}/default`,
    { method: "POST" },
  );
}

export function apiCopyModel(id: string) {
  return request<{ item: ModelItem }>(
    `/api/v1/ai-models/${encodeURIComponent(id)}/copy`,
    { method: "POST" },
  );
}

export function apiTestModel(payload: { base_url: string; api_key: string; model: string }) {
  return request<{ ok: boolean; kind?: string; models?: string[]; model_matches?: boolean; error?: string }>(
    "/api/v1/ai-models/test",
    jsonInit("POST", payload),
  );
}

export async function apiDebugModel(
  id: string,
  payload: {
    input?: string;
    options?: Record<string, unknown>;
    model_type?: string;
    base_url?: string;
    api_key?: string;
    model?: string;
    interface_type?: string;
    custom_headers?: string;
    dimension?: number;
  },
): Promise<ApiEnvelope<ModelDebugResult>> {
  const form = new FormData();
  form.append("input", payload.input || "");
  form.append("options", JSON.stringify(payload.options || {}));
  if (payload.model_type) form.append("model_type", payload.model_type);
  if (payload.base_url) form.append("base_url", payload.base_url);
  if (payload.api_key) form.append("api_key", payload.api_key);
  if (payload.model) form.append("model", payload.model);
  if (payload.interface_type) form.append("interface_type", payload.interface_type);
  if (payload.custom_headers) form.append("custom_headers", payload.custom_headers);
  if (payload.dimension != null) form.append("dimension", String(payload.dimension));
  const resp = await fetchWithAuth(
    `/api/v1/ai-models/${encodeURIComponent(id)}/debug`,
    { method: "POST", body: form },
  );
  if (!resp.ok) {
    throw new Error(await readApiError(resp));
  }
  return (await resp.json()) as ApiEnvelope<ModelDebugResult>;
}

// ---------------------------------------------------------------------------
// 流式问答
// ---------------------------------------------------------------------------

export interface QaStreamPayload {
  question: string;
  session_id?: string | null;
  history?: Array<{ role: string; content: string }> | null;
  model_id?: string | null;
  thinking?: boolean | null;
  image_attachment_ids?: string[] | null;
  attachment_ids?: string[] | null;
  page_context?: AssistantPageContext | null;
  source?: string | null;
}

export function apiGetAssistantConfig() {
  return request<{ enabled: boolean }>("/api/v1/ai-chat/assistant/config");
}

export function apiUpdateAssistantConfig(enabled: boolean) {
  return request<{ enabled: boolean }>(
    "/api/v1/ai-chat/assistant/config",
    jsonInit("PUT", { enabled }),
  );
}

/** 执行智能助手在前端确认后的动作（如修改系统参数）。 */
export function apiExecuteAssistantAction(tool: string, args: Record<string, unknown>) {
  return request<{ result: string }>(
    "/api/v1/ai-chat/actions/execute",
    jsonInit("POST", { tool, arguments: args }),
  );
}

async function consumeSse(
  resp: Response,
  onEvent: (ev: QaStreamEvent) => void,
): Promise<void> {
  if (!resp.body) return;
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split("\n\n");
    buffer = blocks.pop() || "";
    for (const block of blocks) {
      for (const line of block.split("\n")) {
        if (!line.startsWith("data:")) continue;
        const raw = line.slice(5).trim();
        if (!raw) continue;
        try {
          onEvent(JSON.parse(raw) as QaStreamEvent);
        } catch {
          // 忽略非 JSON 行
        }
      }
    }
  }
  const tail = buffer.trim();
  if (tail.startsWith("data:")) {
    try {
      onEvent(JSON.parse(tail.slice(5).trim()) as QaStreamEvent);
    } catch {
      // ignore
    }
  }
}

export async function streamQa(
  payload: QaStreamPayload,
  onEvent: (ev: QaStreamEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const resp = await fetchWithAuth("/api/v1/ai-chat/qa/stream", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal,
  });
  if (!resp.ok) {
    throw new Error(await readApiError(resp));
  }
  await consumeSse(resp, onEvent);
}

export async function resumeQaStream(
  streamId: string,
  after: number,
  onEvent: (ev: QaStreamEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const resp = await fetchWithAuth(
    `/api/v1/ai-chat/qa/stream/${encodeURIComponent(streamId)}?after=${after}`,
    { method: "GET", signal },
  );
  if (!resp.ok) {
    throw new Error(await readApiError(resp));
  }
  await consumeSse(resp, onEvent);
}
