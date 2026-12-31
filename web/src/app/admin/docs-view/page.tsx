"use client";

import { LpToolIcon } from "@/lib/lp-tool-icons";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Card,
  Drawer,
  Empty,
  Form,
  Input,
  Menu,
  Modal,
  Select,
  Skeleton,
  Tag,
  Typography,
  Button,
  Image,
  Tooltip,
  type CardProps,
} from "antd";
import {
  FolderOutlined,
  MenuOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
} from "@ant-design/icons";
import {
  useCallback,
  useEffect,
  useState,
  useRef,
  useMemo,
  type ComponentType,
  type RefAttributes,
} from "react";
import type { MenuProps } from "antd";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import rehypeSlug from "rehype-slug";

import { useI18n } from "@/lib/i18n";
import { useAuth } from "@/components/auth-provider";
import { useAssistantPageContext } from "@/components/assistant/assistant-context";
import { useMobileDetection } from "@/hooks/use-mobile-detection";
import { ApiError, readApiError } from "@/lib/api";
import {
  parseWikiLinkTokens,
  renderWikiLinksAsMarkdown,
  resolveWikiTarget,
} from "@/lib/wiki-links";
import type {
  Document,
  DocumentChapterTreeItem,
  DocumentGraphResponse,
  DocumentTitleListResponse,
} from "@/types/document";

const { Title, Paragraph, Text } = Typography;
const AntCard = Card as unknown as ComponentType<CardProps & RefAttributes<HTMLDivElement>>;

type MenuItem = Required<MenuProps>["items"][number];

function flattenDocuments(chapters: DocumentChapterTreeItem[]): { id: number; title: string; chapterPath: string }[] {
  const result: { id: number; title: string; chapterPath: string }[] = [];
  const walk = (items: DocumentChapterTreeItem[], path: string) => {
    for (const chapter of items) {
      const currentPath = path ? `${path} / ${chapter.name}` : chapter.name;
      for (const doc of chapter.documents?.filter((d) => d.status === "published") ?? []) {
        result.push({ id: doc.id, title: doc.title, chapterPath: currentPath });
      }
      if (chapter.children) walk(chapter.children, currentPath);
    }
  };
  walk(chapters, "");
  return result;
}

export default function DocsViewPage() {
  const { t } = useI18n();
  const { user, fetchWithAuth, hasPermission } = useAuth();
  const isMobile = useMobileDetection();
  const [selectedDocumentId, setSelectedDocumentId] = useState<number | null>(null);
  const [siderCollapsed, setSiderCollapsed] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [copiedCodeBlockId, setCopiedCodeBlockId] = useState<string | null>(null);
  const [createLinkTitle, setCreateLinkTitle] = useState<string | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const queryClient = useQueryClient();
  const [createDocForm] = Form.useForm<{ title: string; content: string; status: "draft" | "published" }>();

  // 后端 admin_files.py 的权限码是 file.read / file.manage（document.* 是无效码）
  const canRead = hasPermission("file.read") || hasPermission("file.manage");

  const { data: treeData, isLoading: treeLoading } = useQuery({
    queryKey: ["/api/v1/documents/chapters/tree"],
    queryFn: async () => {
      const response = await fetchWithAuth("/api/v1/documents/chapters/tree");
      if (!response.ok) throw new Error(await readApiError(response));
      return response.json() as Promise<DocumentChapterTreeItem[]>;
    },
    enabled: !!user && canRead,
  });

  const { data: selectedDocument, isLoading: documentLoading } = useQuery({
    queryKey: ["/api/v1/documents", selectedDocumentId],
    queryFn: async () => {
      if (!selectedDocumentId) return null;
      const response = await fetchWithAuth(`/api/v1/documents/${selectedDocumentId}`);
      if (!response.ok) throw new Error(await readApiError(response));
      return response.json() as Promise<Document>;
    },
    enabled: !!selectedDocumentId && !!user && canRead,
  });

  // 全局智能助手页面上下文：文档查看
  useAssistantPageContext({
    page_title: "文档查看",
    summary: selectedDocument
      ? `正在查看文档《${selectedDocument.title}》（状态：${selectedDocument.status === "published" ? "已发布" : "草稿"}）`
      : "文档查看页面，可浏览已发布文档并通过双链跳转",
    data: selectedDocument
      ? {
          document_id: selectedDocument.id,
          title: selectedDocument.title,
          status: selectedDocument.status,
        }
      : null,
  });

  const { data: titleIndexData } = useQuery({
    queryKey: ["/api/v1/documents/titles"],
    queryFn: async () => {
      const response = await fetchWithAuth("/api/v1/documents/titles");
      if (!response.ok) throw new Error(await readApiError(response));
      return response.json() as Promise<DocumentTitleListResponse>;
    },
    enabled: !!user && canRead,
  });

  const { data: graphData } = useQuery({
    queryKey: ["/api/v1/documents", selectedDocumentId, "graph", 1],
    queryFn: async () => {
      const response = await fetchWithAuth(`/api/v1/documents/${selectedDocumentId}/graph?hops=1`);
      if (!response.ok) throw new Error(await readApiError(response));
      return response.json() as Promise<DocumentGraphResponse>;
    },
    enabled: !!selectedDocumentId && !!user && canRead,
  });

  const createMissingDocMutation = useMutation({
    mutationFn: async (payload: { title: string; content: string; status: "draft" | "published" }) => {
      const response = await fetchWithAuth("/api/v1/documents", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!response.ok) throw new ApiError(await readApiError(response));
      return response.json() as Promise<Document>;
    },
    onSuccess: (created) => {
      void queryClient.invalidateQueries({
        predicate: (query) =>
          Array.isArray(query.queryKey) &&
          typeof query.queryKey[0] === "string" &&
          query.queryKey[0].startsWith("/api/v1/documents"),
      });
      setCreateLinkTitle(null);
      createDocForm.resetFields();
      setSelectedDocumentId(created.id);
    },
  });

  const documentIndex = useMemo(() => (treeData ? flattenDocuments(treeData) : []), [treeData]);
  const allDocTitles = useMemo(
    () => [
      ...documentIndex.map((doc) => ({ id: doc.id, title: doc.title, status: "published" })),
      ...(titleIndexData?.items ?? []).map((item) => ({
        id: item.id,
        title: item.title,
        status: item.status,
      })),
    ],
    [documentIndex, titleIndexData?.items],
  );
  const publishedDocRefs = useMemo(
    () => documentIndex.map((doc) => ({ id: doc.id, title: doc.title, status: "published" })),
    [documentIndex],
  );

  const wikiMarkdown = useMemo(
    () => (selectedDocument ? renderWikiLinksAsMarkdown(selectedDocument.content, publishedDocRefs) : ""),
    [selectedDocument, publishedDocRefs],
  );

  const brokenWikiLinks = useMemo(() => {
    if (!selectedDocument) return [];
    const seen = new Set<string>();
    return parseWikiLinkTokens(selectedDocument.content)
      .filter((token) => {
        if (seen.has(token.target)) return false;
        seen.add(token.target);
        return !resolveWikiTarget(token.target, allDocTitles);
      })
      .map((token) => token.target);
  }, [selectedDocument, allDocTitles]);

  const openCreateLinkDoc = useCallback((title: string) => {
    setCreateLinkTitle(title);
    createDocForm.setFieldsValue({ title, content: `# ${title}\n\n`, status: "published" });
  }, [createDocForm]);

  const filteredMenuItems = useMemo(() => {
    if (!treeData) return [];

    const filterTree = (chapters: DocumentChapterTreeItem[]): MenuItem[] => {
      return chapters
        .filter((chapter) => {
          const hasPublishedDocs = chapter.documents?.some((doc) => doc.status === "published");
          const hasPublishedChildren = chapter.children?.some((child) =>
            child.documents?.some((doc) => doc.status === "published"),
          );
          return hasPublishedDocs || hasPublishedChildren;
        })
        .map((chapter) => {
          const publishedDocs = chapter.documents?.filter((doc) => doc.status === "published") || [];

          const matchedDocs = searchQuery
            ? publishedDocs.filter(
                (doc) =>
                  doc.title.toLowerCase().includes(searchQuery.toLowerCase()) ||
                  chapter.name.toLowerCase().includes(searchQuery.toLowerCase()),
              )
            : publishedDocs;

          const childItems = chapter.children ? filterTree(chapter.children) : [];

          if (searchQuery && matchedDocs.length === 0 && childItems.length === 0) {
            return null;
          }

          const docItems: MenuItem[] = matchedDocs.map((doc) => ({
            key: `doc-${doc.id}`,
            icon: <LpToolIcon name="documents" size={14} />,
            label: (
              <span className="admin-docs-view-menu-doc-title" data-searching={!!searchQuery}>
                {searchQuery ? highlightMatch(doc.title, searchQuery) : doc.title}
              </span>
            ),
          }));

          return {
            key: `chapter-${chapter.id}`,
            icon: <FolderOutlined />,
            label: (
              <span className="admin-docs-view-menu-chapter-name" data-searching={!!searchQuery}>
                {searchQuery ? highlightMatch(chapter.name, searchQuery) : chapter.name}
              </span>
            ),
            children: [...docItems, ...childItems],
          };
        })
        .filter(Boolean) as MenuItem[];
    };

    return filterTree(treeData);
  }, [treeData, searchQuery]);

  function highlightMatch(text: string, query: string): React.ReactNode {
    const lower = text.toLowerCase();
    const q = query.toLowerCase();
    const idx = lower.indexOf(q);
    if (idx === -1) return text;
    return (
      <>
        {text.slice(0, idx)}
        <mark className="admin-docs-view-search-highlight">{text.slice(idx, idx + q.length)}</mark>
        {text.slice(idx + q.length)}
      </>
    );
  }

  const handleMenuClick: MenuProps["onClick"] = useCallback(
    (e) => {
      if (e.key.startsWith("doc-")) {
        const docId = parseInt(e.key.replace("doc-", ""), 10);
        setSelectedDocumentId(docId);
        setMobileMenuOpen(false);
        contentRef.current?.scrollTo({ top: 0, behavior: "smooth" });
      }
    },
    [],
  );

  const selectFirstDocument = useCallback(() => {
    if (!treeData || treeData.length === 0 || selectedDocumentId) return;

    const findFirstPublishedDoc = (chapters: DocumentChapterTreeItem[]): Document | null => {
      for (const chapter of chapters) {
        const publishedDoc = chapter.documents?.find((doc) => doc.status === "published");
        if (publishedDoc) return publishedDoc;

        if (chapter.children) {
          const childDoc = findFirstPublishedDoc(chapter.children);
          if (childDoc) return childDoc;
        }
      }
      return null;
    };

    const firstDoc = findFirstPublishedDoc(treeData);
    if (firstDoc) {
      setSelectedDocumentId(firstDoc.id);
    }
  }, [treeData, selectedDocumentId]);

  useEffect(() => {
    selectFirstDocument();
  }, [selectFirstDocument]);

  // 支持从 AI 助手引用或双链外部跳转 ?doc=<id>
  useEffect(() => {
    if (typeof window === "undefined") return;
    const docParam = new URLSearchParams(window.location.search).get("doc");
    if (docParam && /^\d+$/.test(docParam)) {
      const targetId = Number(docParam);
      queueMicrotask(() => setSelectedDocumentId(targetId));
    }
  }, []);

  const handleCopyCode = async (code: string, blockId: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopiedCodeBlockId(blockId);
      setTimeout(() => setCopiedCodeBlockId(null), 2000);
    } catch {
      // silent
    }
  };

  if (!user || !canRead) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <AntCard className="admin-docs-view-page-card modo-page-card" title={t("操作文档")}>
          <div className="flex items-center justify-center" style={{ minHeight: 300 }}>
            <Empty description={t("暂无权限访问")} />
          </div>
        </AntCard>
      </div>
    );
  }

  const skeletonMenu = (
    <div className="admin-docs-view-skeleton-menu">
      {[0, 1, 2, 3, 4, 5].map((i) => (
        <div
          key={i}
          className="admin-docs-view-skeleton-item"
          style={i % 3 === 0 ? {} : { paddingLeft: 20 }}
        >
          <Skeleton.Input active size="small" block style={{ width: `${50 + (i % 3) * 15}%` }} />
        </div>
      ))}
    </div>
  );

  const menuContent = (
    <>
      <div className="admin-docs-view-sider-header">
        {!siderCollapsed && (
          <>
            <Title level={4} style={{ margin: 0, fontSize: "16px", fontWeight: 600 }}>
              {t("操作文档")}
            </Title>
            {!treeLoading && treeData && treeData.length > 0 && (
              <div className="admin-docs-view-search-wrapper">
                <Input
                  className="admin-docs-view-search-input"
                  placeholder={t("搜索文档...")}
                  prefix={<LpToolIcon name="search" size={14} />}
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  allowClear
                  size="small"
                />
              </div>
            )}
          </>
        )}
      </div>
      {treeLoading ? (
        skeletonMenu
      ) : treeData && treeData.length > 0 ? (
        <>
          {searchQuery && (
            <div className="admin-docs-view-search-results-count">
              {`${t("找到")} ${documentIndex.filter((d) => d.title.toLowerCase().includes(searchQuery.toLowerCase())).length} ${t("个结果")}`}
            </div>
          )}
          <div className="admin-docs-view-sider-menu">
            <Menu
              mode="inline"
              items={filteredMenuItems}
              onClick={handleMenuClick}
              selectedKeys={selectedDocumentId ? [`doc-${selectedDocumentId}`] : []}
              style={{ borderRight: 0, background: "transparent" }}
              inlineCollapsed={siderCollapsed && !isMobile}
            />
          </div>
        </>
      ) : (
        <div className="admin-docs-view-sider-empty">
          <Empty description={t("暂无文档")} image={Empty.PRESENTED_IMAGE_SIMPLE} />
        </div>
      )}
      {!isMobile && (
        <div className="admin-docs-view-sider-footer">
          <Tooltip title={siderCollapsed ? t("展开菜单") : t("收起菜单")}>
            <Button
              aria-label={siderCollapsed ? t("展开菜单") : t("收起菜单")}
              icon={siderCollapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
              type="text"
              onClick={() => setSiderCollapsed((prev) => !prev)}
            />
          </Tooltip>
        </div>
      )}
    </>
  );

  const skeletonContent = (
    <div className="admin-docs-view-skeleton-content">
      <Skeleton active paragraph={{ rows: 1 }} title={{ width: "60%" }} />
      <div style={{ marginTop: 24 }}>
        <Skeleton active paragraph={{ rows: 3 }} />
      </div>
      <div style={{ marginTop: 24 }}>
        <Skeleton active paragraph={{ rows: 5 }} />
      </div>
      <div style={{ marginTop: 24 }}>
        <Skeleton active paragraph={{ rows: 4 }} />
      </div>
    </div>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <AntCard
        className="admin-docs-view-page-card"
        extra={
          isMobile ? (
            <Button icon={<MenuOutlined />} onClick={() => setMobileMenuOpen(true)}>
              {t("目录")}
            </Button>
          ) : null
        }
      >
        <div className="admin-docs-view-layout">
          {!isMobile && (
            <div className={`admin-docs-view-sider${siderCollapsed ? " collapsed" : ""}`}>
              {menuContent}
            </div>
          )}

          <div className="admin-docs-view-content" ref={contentRef}>
            {documentLoading ? (
              skeletonContent
            ) : selectedDocument ? (
              <AntCard className="admin-docs-view-document-card" variant="borderless">
                <div className="admin-docs-view-document-header">
                  <Title level={2} style={{ marginBottom: 8 }}>
                    {selectedDocument.title}
                  </Title>
                </div>
                <div className="admin-docs-view-markdown-content">
                  <ReactMarkdown
                    rehypePlugins={[rehypeSlug, rehypeHighlight]}
                    urlTransform={(url) =>
                      url.startsWith("wiki:") ? url : defaultUrlTransform(url)
                    }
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
                              href={`/admin/docs-view?doc=${targetId}`}
                              className="admin-docs-view-wiki-link"
                              onClick={(event) => {
                                event.preventDefault();
                                setSelectedDocumentId(targetId);
                                contentRef.current?.scrollTo({ top: 0, behavior: "smooth" });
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
                                openCreateLinkDoc(targetTitle);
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
                            <Text type="secondary" className="admin-docs-view-image-caption">
                              {alt}
                            </Text>
                          )}
                        </div>
                      ),
                    }}
                  >
                    {wikiMarkdown}
                  </ReactMarkdown>
                </div>
                <div className="admin-docs-view-wiki-panels">
                  <div>
                    <div className="admin-docs-view-wiki-panel-title">{t("关联文档（出链）")}</div>
                    <div className="admin-docs-view-wiki-panel-tags">
                      {selectedDocument.outgoing_links?.length ? (
                        selectedDocument.outgoing_links.map((link) => (
                          <Tag
                            key={link.target_doc_id}
                            color="blue"
                            style={{ cursor: "pointer" }}
                            onClick={() => setSelectedDocumentId(link.target_doc_id)}
                          >
                            → {link.target_title || `[[${link.link_text}]]`}
                          </Tag>
                        ))
                      ) : (
                        <Typography.Text type="secondary">{t("暂无出链")}</Typography.Text>
                      )}
                    </div>
                  </div>
                  <div>
                    <div className="admin-docs-view-wiki-panel-title">{t("反向链接（被引用）")}</div>
                    <div className="admin-docs-view-wiki-panel-tags">
                      {selectedDocument.backlinks?.length ? (
                        selectedDocument.backlinks.map((link) => (
                          <Tag
                            key={link.source_doc_id}
                            color="purple"
                            style={{ cursor: "pointer" }}
                            onClick={() => setSelectedDocumentId(link.source_doc_id)}
                          >
                            ← {link.source_title || `#${link.source_doc_id}`}
                          </Tag>
                        ))
                      ) : (
                        <Typography.Text type="secondary">{t("暂无反向链接")}</Typography.Text>
                      )}
                    </div>
                  </div>
                </div>
                {graphData && graphData.nodes.length > 1 && (
                  <div className="admin-docs-view-wiki-graph">
                    <Typography.Text strong>{t("1 跳关系图")}</Typography.Text>
                    <div className="admin-docs-view-wiki-graph-row">
                      <Tag color="geekblue">{graphData.center.title}</Tag>
                    </div>
                    <div className="admin-docs-view-wiki-graph-row">
                      {graphData.nodes.slice(1).map((node) => (
                        <Tag
                          key={node.id}
                          color={node.relation === "outgoing" ? "cyan" : "purple"}
                          style={{ cursor: "pointer" }}
                          onClick={() => setSelectedDocumentId(node.id)}
                        >
                          {node.relation === "outgoing"
                            ? "→"
                            : node.relation === "backlink"
                              ? "←"
                              : "↔"}{" "}
                          {node.title}
                        </Tag>
                      ))}
                    </div>
                  </div>
                )}
                {brokenWikiLinks.length > 0 && (
                  <div className="admin-docs-view-wiki-graph">
                    <Typography.Text strong>{t("待创建链接")}</Typography.Text>
                    <div className="admin-docs-view-wiki-graph-row">
                      {brokenWikiLinks.map((target) => (
                        <Tag
                          key={target}
                          color="warning"
                          style={{ cursor: "pointer" }}
                          onClick={() => openCreateLinkDoc(target)}
                        >
                          [[{target}]] · {t("点击新建")}
                        </Tag>
                      ))}
                    </div>
                  </div>
                )}
              </AntCard>
            ) : (
              <div className="admin-docs-view-empty">
                <Empty
                  description={t("请从左侧目录选择要查看的文档")}
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                />
              </div>
            )}
          </div>
        </div>
      </AntCard>

      <Drawer
        title={t("文档目录")}
        placement="left"
        open={isMobile && mobileMenuOpen}
        width={300}
        onClose={() => setMobileMenuOpen(false)}
        styles={{ body: { padding: 0 } }}
      >
        <div className="admin-docs-view-mobile-drawer-content">
          {!treeLoading && treeData && treeData.length > 0 && (
            <div className="admin-docs-view-search-wrapper" style={{ padding: "12px 16px" }}>
              <Input
                placeholder={t("搜索文档...")}
                prefix={<LpToolIcon name="search" size={14} />}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                allowClear
              />
            </div>
          )}
          <Menu
            mode="inline"
            items={filteredMenuItems}
            onClick={handleMenuClick}
            selectedKeys={selectedDocumentId ? [`doc-${selectedDocumentId}`] : []}
            style={{ borderRight: 0 }}
          />
        </div>
      </Drawer>

      <Modal
        title={`${t("新建待创建文档")}：${createLinkTitle || ""}`}
        open={!!createLinkTitle}
        onCancel={() => {
          setCreateLinkTitle(null);
          createDocForm.resetFields();
        }}
        onOk={() => void createDocForm.validateFields().then((values) => createMissingDocMutation.mutate(values))}
        okText={t("创建")}
        cancelText={t("取消")}
        confirmLoading={createMissingDocMutation.isPending}
      >
        <Form form={createDocForm} layout="vertical" style={{ marginTop: 16 }}>
          <Form.Item name="title" label={t("文档标题")} rules={[{ required: true, message: t("请输入文档标题") }]}>
            <Input />
          </Form.Item>
          <Form.Item name="content" label={t("文档内容")} rules={[{ required: true, message: t("请输入文档内容") }]}>
            <Input.TextArea rows={8} />
          </Form.Item>
          <Form.Item name="status" label={t("状态")}>
            <Select
              options={[
                { value: "published", label: t("已发布") },
                { value: "draft", label: t("草稿") },
              ]}
            />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
