"use client";

import { LpToolIcon } from "@/lib/lp-tool-icons";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { CheckOutlined } from "@ant-design/icons";
import { splitCitedDocumentTitles, type WikiDocRef } from "@/lib/wiki-links";

interface Props {
  text: string;
  streaming?: boolean;
  docRefs?: WikiDocRef[];
}

function looksLikeEChartsOption(code: string): boolean {
  const s = code.slice(0, 2000);
  return (
    /["']series["']\s*:/.test(s) && /["'](xAxis|yAxis|radar|polar|angleAxis|radiusAxis)["']\s*:/.test(s)
  );
}

// 图表卡片标题：优先取围栏 meta 的 title 参数，其次取 option.title.text，兜底「图表」
function extractChartTitle(code: string, meta?: string): string {
  const metaMatch = /(?:^|\s)title\s*[=:]\s*(?:"([^"]*)"|'([^']*)'|(\S+))/i.exec(meta || "");
  const metaTitle = (metaMatch?.[1] ?? metaMatch?.[2] ?? metaMatch?.[3] ?? "").trim();
  if (metaTitle) return metaTitle;
  try {
    const option = JSON.parse(code) as { title?: unknown };
    const t = option?.title;
    const first = Array.isArray(t) ? t[0] : t;
    const text = (first as { text?: unknown } | undefined)?.text;
    if (typeof text === "string" && text.trim()) return text.trim();
  } catch {
    // 非法 JSON 时走兜底标题
  }
  return "图表";
}

function EChartsBlock({ code }: { code: string }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let disposed = false;
    let chart: { setOption: (o: unknown) => void; resize: () => void; dispose: () => void } | null = null;
    let observer: ResizeObserver | null = null;
    (async () => {
      try {
        const option = JSON.parse(code);
        const echarts = await import("echarts");
        if (disposed || !ref.current) return;
        const instance = echarts.init(ref.current);
        chart = instance as unknown as {
          setOption: (o: unknown) => void;
          resize: () => void;
          dispose: () => void;
        };
        chart.setOption(option);
        observer = new ResizeObserver(() => chart?.resize());
        observer.observe(ref.current);
        setError("");
      } catch (e) {
        if (!disposed) setError((e as Error)?.message || "图表配置解析失败");
      }
    })();
    return () => {
      disposed = true;
      observer?.disconnect();
      chart?.dispose();
    };
  }, [code]);

  if (error) {
    return (
      <div className="ai-chat-chart-error">
        图表渲染失败：{error}
        <pre className="ai-chat-code-pre">{code}</pre>
      </div>
    );
  }
  return <div ref={ref} className="ai-chat-chart" style={{ width: "100%", height: 320 }} />;
}

function CodeBlock({ code, lang, meta }: { code: string; lang: string; meta?: string }) {
  const [copied, setCopied] = useState(false);
  const isChart =
    lang === "echarts" ||
    lang.startsWith("echarts-") ||
    ((lang === "json" || lang === "json5" || lang === "javascript" || lang === "js") &&
      looksLikeEChartsOption(code));
  const chartTitle = useMemo(
    () => (isChart ? extractChartTitle(code, meta) : ""),
    [isChart, code, meta],
  );
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore
    }
  };
  return (
    <div className={isChart ? "ai-chat-chart-block" : "ai-chat-code-block"}>
      <div className="ai-chat-code-bar">
        <span className="ai-chat-code-lang">{isChart ? chartTitle : lang || "text"}</span>
        <button type="button" className="ai-chat-code-copy" onClick={copy} title="复制代码">
          {copied ? <CheckOutlined /> : <LpToolIcon name="copy" size={14} />}
          <span>{copied ? "已复制" : "复制"}</span>
        </button>
      </div>
      {isChart ? (
        <EChartsBlock code={code} />
      ) : (
        <pre className="ai-chat-code-pre">
          <code>{code}</code>
        </pre>
      )}
    </div>
  );
}

export default function MarkdownViewer({ text, streaming, docRefs }: Props) {
  const content = useMemo(() => {
    if (!streaming) return text || "";
    // 流式生成中：未闭合的代码围栏补一个闭合，避免整段代码块不渲染
    const fences = (text.match(/```/g) || []).length;
    return fences % 2 === 1 ? `${text}\n\`\`\`` : text;
  }, [text, streaming]);

  // LP-290：把回答中引用的《文档标题》转成可跳转文档链接（跳过代码块）
  const citedContent = useMemo(() => {
    if (!docRefs?.length) return content;
    return content
      .split(/(```[\s\S]*?```)/g)
      .map((part, index) => {
        if (index % 2 === 1) return part;
        return splitCitedDocumentTitles(part, docRefs)
          .map((segment) =>
            segment.type === "citation"
              ? segment.docId !== null
                ? `[《${segment.title}》](/admin/docs-view?doc=${segment.docId})`
                : `《${segment.title}》`
              : segment.value,
          )
          .join("");
      })
      .join("");
  }, [content, docRefs]);

  return (
    <div className="ai-chat-md">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ children, href }) => (
            <a href={href} target={href?.startsWith("/") ? undefined : "_blank"} rel="noreferrer">
              {children}
            </a>
          ),
          code: ({ className, children, node }) => {
            const match = /language-([\w-]+)/.exec(className || "");
            const raw = String(children ?? "");
            if (match || raw.includes("\n")) {
              const lang = match?.[1] || "";
              const metaRaw = node?.data?.meta;
              const meta = typeof metaRaw === "string" ? metaRaw : "";
              return <CodeBlock code={raw.replace(/\n$/, "")} lang={lang} meta={meta} />;
            }
            return <code className="ai-chat-inline-code">{children}</code>;
          },
          pre: ({ children }) => <>{children}</>,
          table: ({ children }) => (
            <div className="ai-chat-table-wrap">
              <table>{children}</table>
            </div>
          ),
        }}
      >
        {citedContent}
      </ReactMarkdown>
    </div>
  );
}

export type { ReactNode };
