"use client";

import { LpToolIcon } from "@/lib/lp-tool-icons";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  BulbOutlined,
  DatabaseOutlined,
  DownOutlined,
  RightOutlined,
  ToolOutlined,
} from "@ant-design/icons";
import type { ChatToolEvent, ToolCard } from "@/types/ai-chat";

const TOOL_TITLES: Record<string, string> = {
  query_tower_models: "查询杆塔型号",
  query_lines: "查询线路",
  query_users: "查询用户",
  query_system_params: "查询系统参数",
  query_atp_models: "查询 ATP 模型",
  search_knowledge_docs: "检索知识文档",
  get_related_docs: "查询关联文档",
  navigate_page: "跳转页面",
  update_system_param: "修改系统参数",
  thinking: "思考",
};

function toolTitle(ev: ChatToolEvent): string {
  return TOOL_TITLES[ev.name] || ev.name || "工具调用";
}

function prettyArgs(args?: string): string {
  if (!args) return "";
  try {
    return JSON.stringify(JSON.parse(args), null, 2);
  } catch {
    return args;
  }
}

function formatDuration(seconds?: number): string {
  if (seconds == null || seconds < 0) return "";
  if (seconds < 1) return `${Math.max(1, Math.round(seconds * 1000))}ms`;
  if (seconds < 60) return `${Math.round(seconds * 10) / 10}s`;
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds % 60);
  return `${m}m ${s}s`;
}

function ThinkPreview({ text }: { text: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [text]);
  return (
    <div className="ai-chat-think-preview" ref={ref}>
      {text}
    </div>
  );
}

function ToolCardView({ card }: { card: ToolCard }) {
  if (card.kind === "table") {
    return (
      <div className="ai-chat-tool-card">
        <div className="ai-chat-tool-card-head">
          {card.row_count} 行 × {card.columns.length} 列
        </div>
        <div className="ai-chat-tool-table-wrap">
          <table>
            <thead>
              <tr>
                {card.columns.map((c, i) => (
                  <th key={i}>{c}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {card.rows.map((row, ri) => (
                <tr key={ri}>
                  {card.columns.map((_, ci) => (
                    <td key={ci}>{row[ci] ?? ""}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    );
  }
  if (card.kind === "list") {
    return (
      <div className="ai-chat-tool-card">
        <div className="ai-chat-tool-card-head">{card.total} 项</div>
        <div className="ai-chat-tool-list">
          {card.entries.map((entry, i) => (
            <div key={i} className="ai-chat-tool-list-item">
              {entry}
            </div>
          ))}
        </div>
      </div>
    );
  }
  if (card.kind === "command") {
    return (
      <div className="ai-chat-tool-card">
        <div className="ai-chat-tool-card-head">$ {card.command}</div>
        {card.output ? <pre className="ai-chat-tool-pre">{card.output}</pre> : null}
      </div>
    );
  }
  if (card.kind === "diff") {
    return (
      <div className="ai-chat-tool-card">
        <div className="ai-chat-tool-card-head">
          {card.path} (+{card.added} / -{card.removed})
        </div>
        <pre className="ai-chat-tool-pre">
          {card.lines.map((l) => `${l.t} ${l.text}`).join("\n")}
        </pre>
      </div>
    );
  }
  if (card.kind === "file") {
    return (
      <div className="ai-chat-tool-card">
        <div className="ai-chat-tool-card-head">
          {card.path} · {card.total_lines} 行
        </div>
        <pre className="ai-chat-tool-pre">{card.lines.join("\n")}</pre>
      </div>
    );
  }
  return null;
}

interface Props {
  events: ChatToolEvent[];
  stats?: { totalDurationMs?: number; thinkingRounds?: number; toolCalls?: number };
  answerStreaming?: boolean;
}

export default function ToolCalls({ events, stats, answerStreaming }: Props) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [treeOpen, setTreeOpen] = useState(false);

  const allDone = useMemo(() => events.every((ev) => ev.status === "done"), [events]);
  const showTree = allDone && !answerStreaming;
  const showTimeline = !showTree || treeOpen;

  const statsMerged = useMemo(() => {
    const fallbackThinking = events.filter((ev) => ev.name === "thinking").length;
    const fallbackTools = events.filter((ev) => ev.name !== "thinking").length;
    const fallbackTotalSec = events.reduce((acc, ev) => acc + (ev.duration || 0), 0);
    return {
      thinkingRounds: stats?.thinkingRounds ?? fallbackThinking,
      toolCalls: stats?.toolCalls ?? fallbackTools,
      totalDurationMs:
        stats?.totalDurationMs ?? (fallbackTotalSec > 0 ? fallbackTotalSec * 1000 : undefined),
    };
  }, [events, stats]);

  if (!events || events.length === 0) return null;

  const summaryParts: string[] = [];
  if (statsMerged.thinkingRounds > 0) summaryParts.push(`思考 ${statsMerged.thinkingRounds} 轮`);
  if (statsMerged.toolCalls > 0) summaryParts.push(`调用 ${statsMerged.toolCalls} 次工具`);
  if (statsMerged.toolCalls === 0 && statsMerged.thinkingRounds === 0) {
    summaryParts.push(`已完成 ${events.length} 个步骤`);
  }
  if (statsMerged.totalDurationMs != null && statsMerged.totalDurationMs > 0) {
    summaryParts.push(`耗时 ${formatDuration(statsMerged.totalDurationMs / 1000)}`);
  }

  return (
    <div className="ai-chat-tool-tree">
      {showTree && (
        <div
          className="ai-chat-tool-tree-root"
          onClick={() => setTreeOpen((v) => !v)}
          role="button"
          tabIndex={0}
        >
          <BulbOutlined />
          <span>{summaryParts.join(" · ")}</span>
          <span className="ai-chat-tool-tree-arrow">{treeOpen ? <DownOutlined /> : <RightOutlined />}</span>
        </div>
      )}
      {showTimeline && (
        <div className="ai-chat-tool-tree-children">
          {events.map((ev) => {
            const open = !!expanded[ev.id];
            const pending = ev.status === "running";
            const failed = ev.status === "done" && ev.success === false;
            const isThink = ev.name === "thinking";
            const thinkPreview = isThink && pending && !open ? ev.result || "" : "";
            const summary = open
              ? ""
              : isThink
                ? pending
                  ? ""
                  : (ev.result || "").slice(-60).replace(/\s+/g, " ").trim()
                : !pending && ev.success !== false
                  ? (ev.result || "").split("\n")[0].slice(0, 80)
                  : "";
            return (
              <div key={ev.id} className="ai-chat-tool-child">
                <div
                  className={`ai-chat-tool-item${pending ? " is-pending" : ""}${failed ? " is-failed" : ""}${isThink ? " is-thinking" : ""}`}
                >
                  <div
                    className="ai-chat-tool-item-head"
                    onClick={() => setExpanded((p) => ({ ...p, [ev.id]: !open }))}
                  >
                    <span className="ai-chat-tool-icon">
                      {isThink ? <BulbOutlined /> : ev.name.startsWith("query_") ? <LpToolIcon name="search" size={14} /> : <ToolOutlined />}
                    </span>
                    <span className="ai-chat-tool-name">
                      {isThink && pending && !thinkPreview ? "思考中…" : toolTitle(ev)}
                    </span>
                    <span className="ai-chat-tool-status">
                      {pending ? "执行中" : failed ? "失败" : formatDuration(ev.duration) || "完成"}
                    </span>
                    {summary && <span className="ai-chat-tool-summary">{summary}</span>}
                    <span className="ai-chat-tool-arrow">{open ? <DownOutlined /> : <RightOutlined />}</span>
                  </div>
                  {thinkPreview && <ThinkPreview text={thinkPreview} />}
                  {open && (
                    <div className="ai-chat-tool-details">
                      {failed && ev.error ? (
                        <>
                          <div className="ai-chat-tool-section-title">失败原因</div>
                          <pre className="ai-chat-tool-pre is-error">{ev.error}</pre>
                        </>
                      ) : null}
                      {ev.card ? (
                        <ToolCardView card={ev.card} />
                      ) : (
                        <>
                          {ev.arguments ? (
                            <>
                              <div className="ai-chat-tool-section-title">参数</div>
                              <pre className="ai-chat-tool-pre">{prettyArgs(ev.arguments)}</pre>
                            </>
                          ) : null}
                          {ev.result ? (
                            <>
                              <div className="ai-chat-tool-section-title">结果</div>
                              <pre className="ai-chat-tool-pre">
                                {ev.result.length > 2000 ? `${ev.result.slice(0, 2000)}…` : ev.result}
                              </pre>
                            </>
                          ) : null}
                        </>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export { DatabaseOutlined };
