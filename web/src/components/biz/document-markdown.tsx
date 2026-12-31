"use client";

import { LpToolIcon } from "@/lib/lp-tool-icons";

import { Button, Image, Skeleton, Typography } from "antd";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import rehypeSlug from "rehype-slug";
import { useMemo, useState } from "react";

import { useI18n } from "@/lib/i18n";
import { renderWikiLinksAsMarkdown, type WikiDocRef } from "@/lib/wiki-links";

const { Paragraph, Title } = Typography;

export interface DocumentMarkdownProps {
  /** 原始 Markdown 正文，可含 [[双链]] */
  content: string;
  /** 双链解析索引（用于把 [[标题]] 渲染成可跳转链接） */
  wikiDocIndex: WikiDocRef[];
  /** 点击已解析双链跳转到目标文档 */
  onNavigateDoc?: (docId: number) => void;
  /** 点击待创建双链，携带目标标题新建文档 */
  onCreateDoc?: (title: string) => void;
}

/**
 * LP-351: 文档 Markdown 渲染公共管线（documents 阅读视图与 docs-view 共用）。
 * 封装 ReactMarkdown + rehype（slug/highlight）+ [[wiki 双链]] 渲染、
 * 标题锚点、代码块复制、图片预览等，两页行为保持一致。
 */
export function DocumentMarkdown({
  content,
  wikiDocIndex,
  onNavigateDoc,
  onCreateDoc,
}: DocumentMarkdownProps) {
  const { t } = useI18n();
  const [copiedCodeBlockId, setCopiedCodeBlockId] = useState<string | null>(null);

  const wikiMarkdown = useMemo(
    () => renderWikiLinksAsMarkdown(content, wikiDocIndex),
    [content, wikiDocIndex],
  );

  const handleCopyCode = async (code: string, blockId: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopiedCodeBlockId(blockId);
      setTimeout(() => setCopiedCodeBlockId(null), 2000);
    } catch {
      // silent
    }
  };

  return (
    <ReactMarkdown
      rehypePlugins={[rehypeSlug, rehypeHighlight]}
      urlTransform={(url) => (url.startsWith("wiki:") ? url : defaultUrlTransform(url))}
      components={{
        h1: ({ children, id }) => (
          <Title level={2} className="admin-docs-view-heading-anchor" id={id}>
            <a href={`#${id}`} className="admin-docs-view-heading-link" aria-label="Heading anchor">
              <LpToolIcon name="link" size={14} />
            </a>
            {children}
          </Title>
        ),
        h2: ({ children, id }) => (
          <Title level={3} className="admin-docs-view-heading-anchor" id={id}>
            <a href={`#${id}`} className="admin-docs-view-heading-link" aria-label="Heading anchor">
              <LpToolIcon name="link" size={14} />
            </a>
            {children}
          </Title>
        ),
        h3: ({ children, id }) => (
          <Title level={4} className="admin-docs-view-heading-anchor" id={id}>
            <a href={`#${id}`} className="admin-docs-view-heading-link" aria-label="Heading anchor">
              <LpToolIcon name="link" size={14} />
            </a>
            {children}
          </Title>
        ),
        h4: ({ children, id }) => (
          <Title level={5} className="admin-docs-view-heading-anchor" id={id}>
            <a href={`#${id}`} className="admin-docs-view-heading-link" aria-label="Heading anchor">
              <LpToolIcon name="link" size={14} />
            </a>
            {children}
          </Title>
        ),
        p: ({ children }) => (
          <Paragraph style={{ marginBottom: 16, lineHeight: 1.8 }}>{children}</Paragraph>
        ),
        ul: ({ children }) => (
          <ul style={{ marginBottom: 16, paddingLeft: 24, lineHeight: 1.8 }}>{children}</ul>
        ),
        ol: ({ children }) => (
          <ol style={{ marginBottom: 16, paddingLeft: 24, lineHeight: 1.8 }}>{children}</ol>
        ),
        li: ({ children }) => <li style={{ marginBottom: 8 }}>{children}</li>,
        blockquote: ({ children }) => (
          <blockquote className="admin-docs-view-blockquote">{children}</blockquote>
        ),
        code: ({ children, className }) => {
          const isBlock = className?.includes("language-");
          const codeText = String(children).replace(/\n$/, "");
          const blockId = `code-${Math.random().toString(36).slice(2, 8)}`;
          return isBlock ? (
            <div className="admin-docs-view-code-block-wrapper">
              <div className="admin-docs-view-code-block-header">
                <span className="admin-docs-view-code-lang">
                  {className?.replace("language-", "") || "code"}
                </span>
                <Button
                  type="text"
                  size="small"
                  className="admin-docs-view-copy-btn"
                  icon={<LpToolIcon name="copy" size={14} />}
                  onClick={() => handleCopyCode(codeText, blockId)}
                >
                  {copiedCodeBlockId === blockId ? t("已复制") : t("复制")}
                </Button>
              </div>
              <pre className="admin-docs-view-code-block">
                <code className={className}>{children}</code>
              </pre>
            </div>
          ) : (
            <code className="admin-docs-view-inline-code">{children}</code>
          );
        },
        table: ({ children }) => (
          <div className="admin-docs-view-table-wrapper">
            <table className="admin-docs-view-table">{children}</table>
          </div>
        ),
        a: ({ href, children }) => {
          if (href?.startsWith("wiki:doc/")) {
            const targetId = Number(href.slice("wiki:doc/".length));
            return (
              <a
                href={`#doc-${targetId}`}
                className="admin-docs-view-wiki-link"
                onClick={(event) => {
                  event.preventDefault();
                  onNavigateDoc?.(targetId);
                }}
              >
                {children}
              </a>
            );
          }
          if (href?.startsWith("wiki:new/")) {
            const targetTitle = decodeURIComponent(href.slice("wiki:new/".length));
            return (
              <a
                href="#"
                className="admin-docs-view-wiki-link admin-docs-view-wiki-link-broken"
                onClick={(event) => {
                  event.preventDefault();
                  onCreateDoc?.(targetTitle);
                }}
              >
                {children}
                <sup> {t("待创建")}</sup>
              </a>
            );
          }
          return (
            <a href={href} target="_blank" rel="noreferrer">
              {children}
            </a>
          );
        },
        img: ({ src, alt }) => (
          <div className="admin-docs-view-image-wrapper">
            <Image
              src={src as string}
              alt={alt || ""}
              className="admin-docs-view-content-image"
              placeholder={
                <div className="admin-docs-view-image-placeholder">
                  <Skeleton.Image active />
                </div>
              }
              preview={{
                mask: <div className="admin-docs-view-image-preview-mask">{t("点击预览")}</div>,
              }}
            />
            {alt && (
              <Typography.Text type="secondary" className="admin-docs-view-image-caption">
                {alt}
              </Typography.Text>
            )}
          </div>
        ),
      }}
    >
      {wikiMarkdown}
    </ReactMarkdown>
  );
}
