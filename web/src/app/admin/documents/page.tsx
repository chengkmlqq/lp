"use client";

import { LpToolIcon } from "@/lib/lp-tool-icons";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { vmOptIcon } from "@/components/view-mode-option";
import {
  Badge,
  Button,
  Card,
  Col,
  Drawer,
  Empty,
  Form,
  Input,
  InputNumber,
  Modal,
  Row,
  Segmented,
  Select,
  Skeleton,
  Space,
  Spin,
  Table,
  Tag,
  Tooltip,
  Tree,
  Typography,
  type CardProps,
} from "antd";
import {
  FolderOutlined,
} from "@ant-design/icons";
import type { ColumnsType } from "antd/es/table";
import React, { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ComponentType, type RefAttributes } from "react";
import type { DataNode } from "antd/es/tree";
import type { TextAreaRef } from "antd/es/input/TextArea";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import rehypeSlug from "rehype-slug";

import { useI18n } from "@/lib/i18n";
import { ModoTabs } from "@/components/biz/modo-tabs";
import { ModoPagination, modoTablePagination } from "@/components/biz/modo-pagination";
import { ModoActionGroup } from "@/components/biz/modo-action-group";
import { useAuth } from "@/components/auth-provider";
import { useAssistantPageContext } from "@/components/assistant/assistant-context";
import { useMobileDetection } from "@/hooks/use-mobile-detection";
import { useToastFeedback } from "@/hooks/use-toast-feedback";
import { ApiError, readApiError } from "@/lib/api";
import type {
  Document,
  DocumentChapter,
  DocumentChapterCreateRequest,
  DocumentChapterTreeItem,
  DocumentChapterUpdateRequest,
  DocumentCreateRequest,
  DocumentGraphResponse,
  DocumentListResponse,
  DocumentTitleListResponse,
  DocumentUpdateRequest,
} from "@/types/document";
import Link from "next/link";
import { measureTableScrollY } from "@/lib/table-scroll-y";
import { parseWikiLinkTokens, renderWikiLinksAsMarkdown, resolveWikiTarget } from "@/lib/wiki-links";

const { TextArea } = Input;
const AntCard = Card as unknown as ComponentType<CardProps & RefAttributes<HTMLDivElement>>;

type ChapterFormValues = {
  name: string;
  description?: string;
  parent_id?: number;
  sort_order: number;
};

type DocumentFormValues = {
  title: string;
  content: string;
  chapter_id?: number;
  sort_order: number;
  status: "draft" | "published";
};

const DOCUMENTS_TABLE_MIN_SCROLL_Y = 180;
// LP-258: 移除外层 Card 改为 Tabs 后锚点位置上移，参照地闪密度（LP-245）与雷电流幅值（LP-246）
// 统一 FALLBACK_RESERVE=220（去掉 EXTRA_HEIGHT 补量）
const DOCUMENTS_TABLE_FALLBACK_RESERVE = 220;

export default function AdminDocumentsPage() {
  const { t } = useI18n();
  const { user, initializing, fetchWithAuth, hasPermission } = useAuth();
  const queryClient = useQueryClient();
  const isMobile = useMobileDetection();

  const [error, setError] = useState<ApiError | null>(null);
  const [success, setSuccess] = useState("");
  const [chapterDialogOpen, setChapterDialogOpen] = useState(false);
  const [documentDrawerOpen, setDocumentDrawerOpen] = useState(false);
  const [editingChapterId, setEditingChapterId] = useState<number | null>(null);
  const [editingDocumentId, setEditingDocumentId] = useState<number | null>(null);
  const [selectedChapterId, setSelectedChapterId] = useState<number | null>(null);
  const [expandedKeys, setExpandedKeys] = useState<React.Key[]>([]);
  const [tableScrollY, setTableScrollY] = useState(DOCUMENTS_TABLE_MIN_SCROLL_Y);
  const tableScrollAnchorRef = useRef<HTMLDivElement | null>(null);
  const pageCardRef = useRef<HTMLDivElement | null>(null);
  const [deletingDocumentId, setDeletingDocumentId] = useState<number | null>(null);
  const [treeFilterKeyword, setTreeFilterKeyword] = useState("");
  const [keywordInput, setKeywordInput] = useState("");
  const [searchKeyword, setSearchKeyword] = useState("");
  const [statusFilter, setStatusFilter] = useState<"draft" | "published" | undefined>(undefined);
  const [pagination, setPagination] = useState({ current: 1, pageSize: 20 });
  const [viewModeOverride, setViewModeOverride] = useState<"card" | "table" | null>(null);
  const viewMode: "table" | "card" = viewModeOverride ?? (isMobile ? "card" : "table");

  // LP-290: 双链补全与断链检测
  const [wikiSuggestion, setWikiSuggestion] = useState<{
    query: string;
    start: number;
    end: number;
  } | null>(null);
  const [wikiActiveIndex, setWikiActiveIndex] = useState(0);
  const contentTextareaRef = useRef<TextAreaRef | null>(null);
  const [editingDocumentDetail, setEditingDocumentDetail] = useState<Document | null>(null);

  // 文档查看（只读预览 + 双链跳转）
  const [viewDocumentId, setViewDocumentId] = useState<number | null>(null);
  const [viewDocument, setViewDocument] = useState<Document | null>(null);
  const [viewDocumentOpen, setViewDocumentOpen] = useState(false);
  const [viewDocumentLoading, setViewDocumentLoading] = useState(false);

  useAssistantPageContext({
    page_title: "文档管理",
    summary: viewDocument
      ? `正在查看文档《${viewDocument.title}》（状态：${viewDocument.status === "published" ? "已发布" : "草稿"}）`
      : "文档管理页面，可管理章节与文档、查看文档并通过双链跳转",
    data: viewDocument
      ? {
          document_id: viewDocument.id,
          title: viewDocument.title,
          status: viewDocument.status,
        }
      : null,
  });

  // LP-230: 与系统参数/维度管理页一致的左侧栏拖拽宽度
  const [leftPanelWidth, setLeftPanelWidth] = useState(240);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const isResizing = useRef(false);

  const handleResizeStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    isResizing.current = true;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  }, []);

  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (!isResizing.current || !containerRef.current) return;
      const rect = containerRef.current.getBoundingClientRect();
      setLeftPanelWidth(Math.max(180, Math.min(600, e.clientX - rect.left)));
    };
    const handleMouseUp = () => {
      if (isResizing.current) {
        isResizing.current = false;
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
      }
    };
    document.addEventListener("mousemove", handleMouseMove);
    document.addEventListener("mouseup", handleMouseUp);
    return () => {
      document.removeEventListener("mousemove", handleMouseMove);
      document.removeEventListener("mouseup", handleMouseUp);
    };
  }, []);

  const [chapterForm] = Form.useForm<ChapterFormValues>();
  const [documentForm] = Form.useForm<DocumentFormValues>();

  // 后端 admin_files.py 的权限码是 file.read / file.manage。
  // 原代码用 document.read/document.manage（从未注册、无菜单出口、后端不认）并用 `|| true`
  // 把判定整个废掉了 —— 这里对齐后端真实契约，恢复有效校验。
  const canRead = hasPermission("file.read") || hasPermission("file.manage");
  const canManage = hasPermission("file.manage");
  const { current: paginationCurrent, pageSize: paginationPageSize } = pagination;

  const { data: treeData, isLoading: treeLoading } = useQuery({
    queryKey: ["/api/v1/documents/chapters/tree"],
    queryFn: async () => {
      const response = await fetchWithAuth("/api/v1/documents/chapters/tree");
      if (!response.ok) throw new Error(await readApiError(response));
      return response.json() as Promise<DocumentChapterTreeItem[]>;
    },
    enabled: !!user && canRead,
  });

  // 左侧章节树首次加载后默认全部展开（受控 expandedKeys 会覆盖 defaultExpandAll）
  const expandInitializedRef = useRef(false);
  useEffect(() => {
    if (expandInitializedRef.current || !treeData || treeData.length === 0) return;
    const keys: React.Key[] = [];
    const walk = (items: DocumentChapterTreeItem[]) => {
      for (const item of items) {
        keys.push(`chapter-${item.id}`);
        if (item.children?.length) walk(item.children);
      }
    };
    walk(treeData);
    setExpandedKeys(keys);
    expandInitializedRef.current = true;
  }, [treeData]);

  const trimmedKeyword = searchKeyword.trim();
  const documentsQueryParams = useMemo(() => {
    const params = new URLSearchParams();
    params.set("limit", String(paginationPageSize));
    params.set("offset", String((paginationCurrent - 1) * paginationPageSize));
    if (selectedChapterId !== null) {
      params.set("chapter_id", String(selectedChapterId));
    }
    if (trimmedKeyword) {
      params.set("keyword", trimmedKeyword);
    }
    if (statusFilter) {
      params.set("status", statusFilter);
    }
    return params.toString();
  }, [paginationCurrent, paginationPageSize, selectedChapterId, trimmedKeyword, statusFilter]);

  const documentsPath = `/api/v1/documents?${documentsQueryParams}`;

  const { data: documentsData, isLoading: documentsLoading, isFetching: documentsFetching } = useQuery({
    queryKey: [documentsPath],
    queryFn: async () => {
      const response = await fetchWithAuth(documentsPath);
      if (!response.ok) throw new Error(await readApiError(response));
      return response.json() as Promise<DocumentListResponse>;
    },
    enabled: !!user && canRead,
    // 查询/翻页时保留上一份数据作占位，列表不清空，仅叠加 loading 遮罩，避免闪空
    placeholderData: (previousData) => previousData,
  });

  const documents = useMemo(() => documentsData?.items ?? [], [documentsData?.items]);

  const { data: titleIndexData } = useQuery({
    queryKey: ["/api/v1/documents/titles"],
    queryFn: async () => {
      const response = await fetchWithAuth("/api/v1/documents/titles");
      if (!response.ok) throw new Error(await readApiError(response));
      return response.json() as Promise<DocumentTitleListResponse>;
    },
    enabled: !!user && canRead,
  });
  const wikiDocIndex = useMemo(
    () =>
      (titleIndexData?.items ?? []).map((item) => ({
        id: item.id,
        title: item.title,
        status: item.status,
      })),
    [titleIndexData?.items],
  );

  const { data: editingGraph } = useQuery({
    queryKey: ["/api/v1/documents", editingDocumentId, "graph", 1],
    queryFn: async () => {
      const response = await fetchWithAuth(`/api/v1/documents/${editingDocumentId}/graph?hops=1`);
      if (!response.ok) throw new Error(await readApiError(response));
      return response.json() as Promise<DocumentGraphResponse>;
    },
    enabled: !!editingDocumentId && documentDrawerOpen && !!user && canRead,
  });

  const { data: viewGraph } = useQuery({
    queryKey: ["/api/v1/documents", viewDocumentId, "graph", 1],
    queryFn: async () => {
      const response = await fetchWithAuth(`/api/v1/documents/${viewDocumentId}/graph?hops=1`);
      if (!response.ok) throw new Error(await readApiError(response));
      return response.json() as Promise<DocumentGraphResponse>;
    },
    enabled: !!viewDocumentId && viewDocumentOpen && !!user && canRead,
  });

  const currentEditorContent = Form.useWatch("content", documentForm) ?? "";
  const wikiSuggestions = useMemo(() => {
    if (!wikiSuggestion) return [];
    const keyword = wikiSuggestion.query.toLowerCase();
    return wikiDocIndex
      .filter((doc) => !keyword || doc.title.toLowerCase().includes(keyword))
      .slice(0, 8);
  }, [wikiSuggestion, wikiDocIndex]);

  const brokenWikiLinks = useMemo(() => {
    const tokens = parseWikiLinkTokens(currentEditorContent);
    const seen = new Set<string>();
    return tokens
      .filter((token) => {
        if (seen.has(token.target)) return false;
        seen.add(token.target);
        return !resolveWikiTarget(token.target, wikiDocIndex);
      })
      .map((token) => token.target);
  }, [currentEditorContent, wikiDocIndex]);

  const viewWikiMarkdown = useMemo(
    () => (viewDocument ? renderWikiLinksAsMarkdown(viewDocument.content, wikiDocIndex) : ""),
    [viewDocument, wikiDocIndex],
  );

  const updateWikiSuggestion = useCallback((value: string, cursor: number) => {
    const match = /\[\[([^\[\]\n|]*)$/.exec(value.slice(0, cursor));
    if (!match) {
      setWikiSuggestion(null);
      return;
    }
    setWikiSuggestion({
      query: match[1].trim(),
      start: cursor - match[0].length,
      end: cursor,
    });
    setWikiActiveIndex(0);
  }, []);

  const insertWikiLink = useCallback(
    (title: string) => {
      if (!wikiSuggestion) return;
      const content: string = documentForm.getFieldValue("content") || "";
      const before = content.slice(0, wikiSuggestion.start);
      const after = content.slice(wikiSuggestion.end);
      const tail = after.startsWith("]]") ? after.slice(2) : after;
      const inserted = `[[${title}]]`;
      documentForm.setFieldValue("content", before + inserted + tail);
      setWikiSuggestion(null);
      const caret = before.length + inserted.length;
      requestAnimationFrame(() => {
        const textarea = contentTextareaRef.current?.nativeElement as HTMLTextAreaElement | null;
        textarea?.focus();
        textarea?.setSelectionRange(caret, caret);
      });
    },
    [documentForm, wikiSuggestion],
  );

  const refreshData = useCallback(async () => {
    await queryClient.invalidateQueries({
      predicate: (query) =>
        Array.isArray(query.queryKey) &&
        typeof query.queryKey[0] === "string" &&
        (query.queryKey[0].startsWith("/api/v1/documents") ||
          query.queryKey[0] === "/api/v1/documents/chapters/tree"),
    });
  }, [queryClient]);

  const createChapterMutation = useMutation({
    mutationFn: async (payload: DocumentChapterCreateRequest) => {
      const response = await fetchWithAuth("/api/v1/documents/chapters", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!response.ok) throw new Error(await readApiError(response));
      return response.json();
    },
    onSuccess: () => {
      setSuccess(t("章节创建成功"));
      setError(null);
      refreshData();
      setChapterDialogOpen(false);
      chapterForm.resetFields();
    },
    onError: (candidate: Error) => {
      setSuccess("");
      setError(new ApiError(candidate.message || t("创建章节失败")));
    },
  });

  const updateChapterMutation = useMutation({
    mutationFn: async ({
      id,
      payload,
    }: {
      id: number;
      payload: DocumentChapterUpdateRequest;
    }) => {
      const response = await fetchWithAuth(`/api/v1/documents/chapters/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!response.ok) throw new Error(await readApiError(response));
      return response.json();
    },
    onSuccess: () => {
      setSuccess(t("章节更新成功"));
      setError(null);
      refreshData();
      setChapterDialogOpen(false);
      setEditingChapterId(null);
      chapterForm.resetFields();
    },
    onError: (candidate: Error) => {
      setSuccess("");
      setError(new ApiError(candidate.message || t("更新章节失败")));
    },
  });

  const deleteChapterMutation = useMutation({
    mutationFn: async (id: number) => {
      const response = await fetchWithAuth(`/api/v1/documents/chapters/${id}`, {
        method: "DELETE",
      });
      if (!response.ok) throw new Error(await readApiError(response));
    },
    onSuccess: () => {
      setSuccess(t("章节删除成功"));
      setError(null);
      refreshData();
    },
    onError: (candidate: Error) => {
      setSuccess("");
      setError(new ApiError(candidate.message || t("删除章节失败")));
    },
  });

  const createDocumentMutation = useMutation({
    mutationFn: async (payload: DocumentCreateRequest) => {
      const response = await fetchWithAuth("/api/v1/documents", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!response.ok) throw new Error(await readApiError(response));
      return response.json();
    },
    onSuccess: () => {
      setSuccess(t("文档创建成功"));
      setError(null);
      refreshData();
      setDocumentDrawerOpen(false);
      documentForm.resetFields();
    },
    onError: (candidate: Error) => {
      setSuccess("");
      setError(new ApiError(candidate.message || t("创建文档失败")));
    },
  });

  const updateDocumentMutation = useMutation({
    mutationFn: async ({
      id,
      payload,
    }: {
      id: number;
      payload: DocumentUpdateRequest;
    }) => {
      const response = await fetchWithAuth(`/api/v1/documents/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!response.ok) throw new Error(await readApiError(response));
      return response.json();
    },
    onSuccess: () => {
      setSuccess(t("文档更新成功"));
      setError(null);
      refreshData();
      setDocumentDrawerOpen(false);
      setEditingDocumentId(null);
      documentForm.resetFields();
    },
    onError: (candidate: Error) => {
      setSuccess("");
      setError(new ApiError(candidate.message || t("更新文档失败")));
    },
  });

  const deleteDocumentMutation = useMutation({
    mutationFn: async (id: number) => {
      const response = await fetchWithAuth(`/api/v1/documents/${id}`, {
        method: "DELETE",
      });
      if (!response.ok) throw new Error(await readApiError(response));
    },
    onMutate: (id) => {
      setDeletingDocumentId(id);
      setError(null);
      setSuccess("");
    },
    onSuccess: () => {
      setSuccess(t("文档删除成功"));
      refreshData();
    },
    onError: (candidate: Error) => {
      setSuccess("");
      setError(new ApiError(candidate.message || t("删除文档失败")));
    },
    onSettled: () => setDeletingDocumentId(null),
  });

  const handleCreateChapter = useCallback(() => {
    setEditingChapterId(null);
    chapterForm.resetFields();
    setChapterDialogOpen(true);
  }, [chapterForm]);

  const handleEditChapter = useCallback((chapter: DocumentChapter) => {
    setEditingChapterId(chapter.id);
    chapterForm.setFieldsValue({
      name: chapter.name,
      description: chapter.description || "",
      parent_id: chapter.parent_id || undefined,
      sort_order: chapter.sort_order,
    });
    setChapterDialogOpen(true);
  }, [chapterForm]);

  const handleChapterFormSubmit = useCallback(async () => {
    try {
      const values = await chapterForm.validateFields();
      if (editingChapterId) {
        updateChapterMutation.mutate({ id: editingChapterId, payload: values });
      } else {
        createChapterMutation.mutate(values);
      }
    } catch (error) {
      // Form validation errors are already shown
    }
  }, [chapterForm, editingChapterId, updateChapterMutation, createChapterMutation]);

  const handleCreateDocument = useCallback(
    (prefillTitle?: string) => {
      setEditingDocumentId(null);
      setEditingDocumentDetail(null);
      setWikiSuggestion(null);
      documentForm.resetFields();
      if (selectedChapterId !== null) {
        documentForm.setFieldValue("chapter_id", selectedChapterId);
      }
      if (prefillTitle) {
        documentForm.setFieldsValue({
          title: prefillTitle,
          content: `# ${prefillTitle}\n\n`,
          status: "published",
        });
      }
      setDocumentDrawerOpen(true);
    },
    [documentForm, selectedChapterId],
  );

  const handleEditDocument = useCallback((document: Document) => {
    setEditingDocumentId(document.id);
    setEditingDocumentDetail(document);
    setWikiSuggestion(null);
    documentForm.setFieldsValue({
      title: document.title,
      content: document.content,
      chapter_id: document.chapter_id || undefined,
      sort_order: document.sort_order,
      status: document.status,
    });
    setDocumentDrawerOpen(true);
  }, [documentForm]);

  const openDocumentForEditById = useCallback(
    async (docId: number) => {
      try {
        const response = await fetchWithAuth(`/api/v1/documents/${docId}`);
        if (!response.ok) throw new Error(await readApiError(response));
        handleEditDocument((await response.json()) as Document);
      } catch (candidate) {
        setError(new ApiError(candidate instanceof Error ? candidate.message : t("加载文档失败")));
      }
    },
    [fetchWithAuth, handleEditDocument, t],
  );

  const closeViewDocument = useCallback(() => {
    setViewDocumentOpen(false);
    setViewDocumentId(null);
    setViewDocument(null);
  }, []);

  const openDocumentViewById = useCallback(
    async (docId: number) => {
      setViewDocumentOpen(true);
      setViewDocumentId(docId);
      setViewDocumentLoading(true);
      try {
        const response = await fetchWithAuth(`/api/v1/documents/${docId}`);
        if (!response.ok) throw new Error(await readApiError(response));
        setViewDocument((await response.json()) as Document);
      } catch (candidate) {
        setViewDocument(null);
        setError(new ApiError(candidate instanceof Error ? candidate.message : t("加载文档失败")));
      } finally {
        setViewDocumentLoading(false);
      }
    },
    [fetchWithAuth, t],
  );

  const handleViewDocument = useCallback(
    (document: Document) => {
      void openDocumentViewById(document.id);
    },
    [openDocumentViewById],
  );

  const handleDocumentFormSubmit = useCallback(async () => {
    try {
      const values = await documentForm.validateFields();
      if (editingDocumentId) {
        updateDocumentMutation.mutate({ id: editingDocumentId, payload: values });
      } else {
        createDocumentMutation.mutate(values);
      }
    } catch (error) {
      // Form validation errors are already shown
    }
  }, [documentForm, editingDocumentId, updateDocumentMutation, createDocumentMutation]);

  const handleKeywordChange = (value: string) => {
    setKeywordInput(value);
  };

  const countChapterDocuments = (chapter: DocumentChapterTreeItem): number => {
    const direct = chapter.documents?.length || 0;
    const children = chapter.children || [];
    return direct + children.reduce((sum, child) => sum + countChapterDocuments(child), 0);
  };

  const convertToTreeData = (chapters: DocumentChapterTreeItem[]): DataNode[] => {
    return chapters.map((chapter) => ({
      key: `chapter-${chapter.id}`,
      title: (
        <Space>
          <FolderOutlined />
          <span>{chapter.name}</span>
          <span style={{ color: "#999", fontSize: "12px" }}>
            ({countChapterDocuments(chapter)})
          </span>
        </Space>
      ),
      children: chapter.children ? convertToTreeData(chapter.children) : [],
    }));
  };

  const filteredTreeData = useMemo(() => {
    const keyword = treeFilterKeyword.trim().toLowerCase();
    if (!keyword) {
      return treeData ?? [];
    }
    const matches = (chapter: DocumentChapterTreeItem): boolean =>
      chapter.name.toLowerCase().includes(keyword);
    const prune = (chapters: DocumentChapterTreeItem[]): DocumentChapterTreeItem[] => {
      const result: DocumentChapterTreeItem[] = [];
      for (const chapter of chapters) {
        const children = prune(chapter.children);
        if (matches(chapter) || children.length > 0) {
          result.push({ ...chapter, children });
        }
      }
      return result;
    };
    return prune(treeData ?? []);
  }, [treeData, treeFilterKeyword]);

  const flattenChapters = useCallback((chapters: DocumentChapterTreeItem[]): DocumentChapter[] => {
    const result: DocumentChapter[] = [];
    const traverse = (items: DocumentChapterTreeItem[]) => {
      items.forEach((item) => {
        result.push(item);
        if (item.children) {
          traverse(item.children);
        }
      });
    };
    traverse(chapters);
    return result;
  }, []);

  const queryError = useMemo<ApiError | null>(() =>
    documentsData && "error" in documentsData ? new ApiError(String(documentsData)) : null,
    [documentsData],
  );
  const apiError = error || queryError;

  useToastFeedback({
    errorMessage: apiError,
    successMessage: success,
    clearError: () => setError(null),
    clearSuccess: () => setSuccess(""),
  });

  const updateTableScrollY = useCallback(() => {
    if (typeof window === "undefined") {
      return;
    }
    const anchor = tableScrollAnchorRef.current;
    if (!anchor) {
      return;
    }

    const anchorTop = anchor.getBoundingClientRect().top;
    let nextHeight = Math.floor(window.innerHeight - anchorTop - DOCUMENTS_TABLE_FALLBACK_RESERVE);
    // 站点级样式（globals.css）把表格锚点拉伸为撑满白卡的 flex 列，旧公式
    // wrapper.height - body.height 会把拉伸空白误算成外围高度，导致表体被钳在
    // 最小值、未占满剩余空间就出现纵向滚动条；改用统一测量工具按实际
    // chrome（表头+分页+边框）与滚动容器底边计算，两种布局都稳定收敛
    const measuredHeight = measureTableScrollY(anchor);
    if (measuredHeight !== null) {
      nextHeight = measuredHeight;
    }

    const clampedHeight = Math.max(DOCUMENTS_TABLE_MIN_SCROLL_Y, nextHeight);
    setTableScrollY((previous) => (Math.abs(previous - clampedHeight) <= 1 ? previous : clampedHeight));
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    window.requestAnimationFrame(updateTableScrollY);
  }, [apiError, documents.length, documentsLoading, updateTableScrollY]);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }

    const onViewportChange = () => {
      window.requestAnimationFrame(updateTableScrollY);
    };

    window.addEventListener("resize", onViewportChange);
    return () => {
      window.removeEventListener("resize", onViewportChange);
    };
  }, [updateTableScrollY]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof ResizeObserver === "undefined") {
      return;
    }

    const anchor = tableScrollAnchorRef.current;
    if (!anchor) {
      return;
    }

    const resizeObserver = new ResizeObserver(() => {
      window.requestAnimationFrame(updateTableScrollY);
    });
    resizeObserver.observe(anchor);

    return () => {
      resizeObserver.disconnect();
    };
  }, [updateTableScrollY]);

  const columns: ColumnsType<Document> = useMemo(() => [
    {
      title: t("标题"),
      dataIndex: "title",
    },
    {
      title: t("状态"),
      dataIndex: "status",
      width: 100,
      align: "center",
      render: (status: string) => (
        <Tag color={status === "published" ? "green" : "orange"}>
          {status === "published" ? t("已发布") : t("草稿")}
        </Tag>
      ),
    },
    {
      title: t("排序"),
      dataIndex: "sort_order",
      width: 80,
      align: "center",
    },
    {
      title: t("操作"),
      key: "actions",
      fixed: "right",
      width: 160,
      render: (_value, record) => {
        const deleteLoading = deletingDocumentId === record.id;
        const rowBusy = deleteLoading;

        return (
          <ModoActionGroup
            actions={[
              {
                key: "view",
                label: t("查看"),
                onClick: () => handleViewDocument(record),
              },
              {
                key: "edit",
                label: t("编辑"),
                disabled: rowBusy || !canManage,
                onClick: () => handleEditDocument(record),
              },
              {
                key: "delete",
                label: t("删除"),
                danger: true,
                loading: deleteLoading,
                disabled: rowBusy || !canManage,
                onClick: () => {
                  Modal.confirm({
                    title: `${t("确认删除文档")} ${record.title}${t("？")}`,
                    okText: t("删除"),
                    cancelText: t("取消"),
                    okButtonProps: { danger: true, loading: deleteLoading },
                    onOk: () => deleteDocumentMutation.mutate(record.id),
                  });
                },
              },
            ]}
          />
        );
      },
    },
  ], [canManage, handleEditDocument, handleViewDocument, deleteDocumentMutation, deletingDocumentId]);

  const renderDocumentCard = (doc: Document) => {
    const deleteLoading = deletingDocumentId === doc.id;
    const rowBusy = deleteLoading;

    return (
      <AntCard
        key={doc.id}
        className="admin-documents-document-card"
        size="small"
        hoverable
        onClick={() => handleEditDocument(doc)}
      >
        <div className="admin-documents-document-card-title flex items-center gap-2 px-4 py-3 border-b border-gray-200">
          <Typography.Text strong ellipsis={{ tooltip: doc.title }} className="truncate flex-1">
            {doc.title}
          </Typography.Text>
          <div className="flex flex-shrink-0 items-center gap-2">
            <Badge status={doc.status === "published" ? "success" : "warning"} />
            <Typography.Text type="secondary" className="text-xs">
              {doc.status === "published" ? t("已发布") : t("草稿")}
            </Typography.Text>
          </div>
        </div>
        <Space direction="vertical" size={10} style={{ width: "100%" }} className="px-4 py-3">
          <div className="admin-documents-document-card-field">
            <Typography.Text type="secondary">{t("排序")}</Typography.Text>
            <Typography.Text>{doc.sort_order}</Typography.Text>
          </div>
          {doc.content && (
            <div className="admin-documents-document-card-field">
              <Typography.Text type="secondary">{t("内容")}</Typography.Text>
              <Typography.Text ellipsis={{ tooltip: doc.content }}>
                {doc.content.substring(0, 100)}
                {doc.content.length > 100 && "..."}
              </Typography.Text>
            </div>
          )}
        </Space>
        <div className="admin-documents-document-card-actions flex items-center justify-between px-4 py-2 border-t border-gray-200">
          <div />
          <Space size="small" className="shrink-0">
            <Tooltip title={t("查看")}>
              <Button
                type="text"
                size="small"
                icon={<LpToolIcon name="eye" size={14} />}
                onClick={(event) => {
                  event.stopPropagation();
                  handleViewDocument(doc);
                }}
              />
            </Tooltip>
            <Tooltip title={t("编辑")}>
              <Button
                type="text"
                size="small"
                disabled={rowBusy || !canManage}
                icon={<LpToolIcon name="edit" size={14} />}
                onClick={(event) => {
                  event.stopPropagation();
                  handleEditDocument(doc);
                }}
              />
            </Tooltip>
            <Tooltip title={t("删除")}>
              <Button
                type="text"
                size="small"
                danger
                disabled={rowBusy || !canManage}
                loading={deleteLoading}
                icon={<LpToolIcon name="delete" size={14} />}
                onClick={(event) => {
                  event.stopPropagation();
                  Modal.confirm({
                    title: `${t("确认删除文档")} ${doc.title}${t("？")}`,
                    okText: t("删除"),
                    cancelText: t("取消"),
                    okButtonProps: { danger: true, loading: deleteLoading },
                    onOk: () => deleteDocumentMutation.mutate(doc.id),
                  });
                }}
              />
            </Tooltip>
          </Space>
        </div>
      </AntCard>
    );
  };

  const skeletonMenu = (
    <div className="admin-documents-skeleton-menu">
      {[0, 1, 2, 3, 4, 5].map((i) => (
        <div
          key={i}
          className="admin-documents-skeleton-item"
          style={i % 3 === 0 ? {} : { paddingLeft: 20 }}
        >
          <Skeleton.Input active size="small" block style={{ width: `${50 + (i % 3) * 15}%` }} />
        </div>
      ))}
    </div>
  );

  if (initializing) {
    return (
      <div className="flex min-h-[240px] items-center justify-center">
        <Spin />
      </div>
    );
  }

  if (!user) {
    return (
      <main className="mx-auto flex min-h-screen w-full max-w-4xl flex-col justify-center gap-4 px-6 py-20">
        <p className="text-sm text-[var(--gray-11)]">{t("请先登录后再访问文档管理页面。")}</p>
        <Link
          href="/"
          className="inline-flex w-fit items-center justify-center rounded-md border border-[var(--gray-6)] bg-[var(--gray-a2)] px-4 py-2 text-sm font-medium text-[var(--gray-12)] transition hover:bg-[var(--gray-a3)]"
        >
          {t("返回首页")}
        </Link>
      </main>
    );
  }

  if (!canRead) {
    return (
      <main className="mx-auto flex min-h-screen w-full max-w-4xl flex-col justify-center gap-4 px-6 py-20">
        <p className="text-sm text-[var(--gray-11)]">{t("你没有访问该页面的权限（需要 `file.read`）。")}</p>
        <Link
          href="/"
          className="inline-flex w-fit items-center justify-center rounded-md border border-[var(--gray-6)] bg-[var(--gray-a2)] px-4 py-2 text-sm font-medium text-[var(--gray-12)] transition hover:bg-[var(--gray-a3)]"
        >
          {t("返回首页")}
        </Link>
      </main>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ModoTabs
        type="editable-card"
        hideAdd
        activeKey="list"
        className="modo-page-tabs"
        tabBarExtraContent={
          canManage && (
            <Space>
              <Button
                type="default"
                icon={<FolderOutlined />}
                onClick={handleCreateChapter}
              >
                {t("新建章节")}
              </Button>
              <Button
                type="primary"
                icon={<LpToolIcon name="plus" size={14} />}
                onClick={() => handleCreateDocument()}
              >
                {t("新建文档")}
              </Button>
            </Space>
          )
        }
        items={[
          {
            key: "list",
            label: <>{t("文档管理")}</>,
            closable: false,
            children: (
              <div ref={pageCardRef} className="modo-page-card admin-documents-list-pane">
        {/* ===== Body Area: Two-column layout ===== */}
        <div ref={containerRef} className="admin-documents-page-body">
          {/* Chapter sidebar (hidden on mobile) */}
          {!isMobile && (
            <div style={{ width: leftPanelWidth, minWidth: 180, maxWidth: 600, flexShrink: 0, display: "flex" }}>
              <AntCard
                className="admin-documents-tree-card"
                style={{ height: "100%", width: "100%", display: "flex", flexDirection: "column" }}
                styles={{ body: { flex: 1, padding: 0 } }}
              >
                <div className="admin-documents-sider-search">
                  <Input
                    className="admin-documents-search-input"
                    placeholder={t("搜索章节...")}
                    prefix={<LpToolIcon name="search" size={14} />}
                    value={treeFilterKeyword}
                    onChange={(e) => setTreeFilterKeyword(e.target.value)}
                    allowClear
                  />
                </div>
                <div className="admin-documents-sider-menu">
                  {treeLoading ? (
                    skeletonMenu
                  ) : filteredTreeData.length > 0 ? (
                    <Tree
                      showLine
                      defaultExpandAll
                      expandedKeys={expandedKeys}
                      onExpand={(keys) => setExpandedKeys(keys)}
                      treeData={convertToTreeData(filteredTreeData)}
                      onSelect={(keys) => {
                        if (keys.length > 0) {
                          const key = keys[0] as string;
                          if (key.startsWith("chapter-")) {
                            const id = parseInt(key.replace("chapter-", ""), 10);
                            setSelectedChapterId(id);
                          }
                        } else {
                          setSelectedChapterId(null);
                        }
                        // 切换分区等同切换筛选条件，回到第一页，避免停在空分区的旧页码
                        setPagination((prev) => ({ ...prev, current: 1 }));
                      }}
                    />
                  ) : (
                    <Empty
                      image={Empty.PRESENTED_IMAGE_SIMPLE}
                      description={
                        treeFilterKeyword.trim()
                          ? t("未找到匹配的章节")
                          : t("未找到符合筛选条件的章节。")
                      }
                    />
                  )}
                </div>
              </AntCard>
            </div>
          )}
          {!isMobile && (
            <div
              className="admin-documents-resize-handle"
              onMouseDown={handleResizeStart}
            >
              <div className="admin-documents-resize-handle-line" />
            </div>
          )}
          {/* Right Panel: filter + table/card view */}
          <div
            className="admin-documents-main"
          >
            {viewMode === "card" ? (
              <div className="admin-filter-bar">
                <Form layout="inline">
                  <Form.Item label={t("关键词")} className="admin-filter-keyword-item" style={{ marginBottom: 0 }}>
                    <Input
                      allowClear
                      placeholder={t("按标题/内容搜索")}
                      value={keywordInput}
                      onChange={(event) => handleKeywordChange(event.target.value)}
                      onPressEnter={() => {
                        setSearchKeyword(keywordInput);
                        setPagination((prev) => ({ ...prev, current: 1 }));
                      }}
                    />
                  </Form.Item>
                  <Form.Item style={{ marginBottom: 0, marginRight: 8 }}>
                    <Button
                      htmlType="button"
                      icon={<LpToolIcon name="search" size={14} />}
                      onClick={() => {
                        setSearchKeyword(keywordInput);
                        setPagination((prev) => ({ ...prev, current: 1 }));
                        void queryClient.refetchQueries({ queryKey: ["/api/v1/documents"] });
                      }}
                      className="admin-search-btn" loading={documentsFetching}
                    >
                      {t("查询")}
                    </Button>
                  </Form.Item>
                </Form>
                <div className="flex items-center">
                  <Segmented
                    value={viewMode}
                    onChange={(value) => {
                      setViewModeOverride(value as "card" | "table");
                      setPagination((prev) => ({ ...prev, current: 1 }));
                    }}
                    options={[
                      { label: vmOptIcon("card-view", t("卡片视图")), value: "card" },
                      { label: vmOptIcon("list-view", t("列表视图")), value: "table" },
                    ]}
                  />
                </div>
              </div>
            ) : (
              <div className="admin-filter-bar">
                <Form layout="inline">
                  <Form.Item label={t("关键词")} className="admin-filter-keyword-item" style={{ marginBottom: 0 }}>
                    <Input
                      allowClear
                      placeholder={t("按标题/内容搜索")}
                      value={keywordInput}
                      onChange={(event) => handleKeywordChange(event.target.value)}
                      onPressEnter={() => {
                        setSearchKeyword(keywordInput);
                        setPagination((prev) => ({ ...prev, current: 1 }));
                      }}
                    />
                  </Form.Item>

                  <Form.Item label={t("状态")} className="admin-filter-keyword-item" style={{ marginBottom: 0 }}>
                    <Select<"draft" | "published">
                      value={statusFilter}
                      allowClear
                      placeholder={t("全部")}
                      options={[
                        { value: "draft", label: t("草稿") },
                        { value: "published", label: t("已发布") },
                      ]}
                      onChange={(value) => {
                        setStatusFilter(value);
                        setPagination((prev) => ({ ...prev, current: 1 }));
                      }}
                    />
                  </Form.Item>

                  <Form.Item style={{ marginBottom: 0, marginRight: 8 }}>
                    <Button
                      htmlType="button"
                      icon={<LpToolIcon name="search" size={14} />}
                      onClick={() => {
                        setSearchKeyword(keywordInput);
                        setPagination((prev) => ({ ...prev, current: 1 }));
                        void queryClient.refetchQueries({ queryKey: ["/api/v1/documents"] });
                      }}
                      className="admin-search-btn" loading={documentsFetching}
                    >
                      {t("查询")}
                    </Button>
                  </Form.Item>
                </Form>
                <div className="flex items-center">
                  <Segmented
                    value={viewMode}
                    onChange={(value) => {
                      setViewModeOverride(value as "card" | "table");
                      setPagination((prev) => ({ ...prev, current: 1 }));
                    }}
                    options={[
                      { label: vmOptIcon("card-view", t("卡片视图")), value: "card" },
                      { label: vmOptIcon("list-view", t("列表视图")), value: "table" },
                    ]}
                  />
                </div>
              </div>
            )}

            {viewMode === "table" ? (
              <div
                ref={tableScrollAnchorRef}
                className="admin-documents-table-anchor"
                style={{ "--admin-documents-table-body-min-height": `${tableScrollY}px` } as CSSProperties}
              >
                <Table<Document>
                  rowKey="id"
                  dataSource={documents}
                  columns={columns}
                  loading={documentsFetching}
                  tableLayout="fixed"
                  pagination={modoTablePagination({
                    current: pagination.current,
                    pageSize: pagination.pageSize,
                    total: documentsData?.total ?? 0,
                    onChange: (page, pageSize) => {
                      setPagination({ current: page, pageSize });
                    },
                  })}
                  scroll={{ y: tableScrollY }}
                  locale={{
                    emptyText: (
                      <Empty
                        image={Empty.PRESENTED_IMAGE_SIMPLE}
                        description={t("未找到符合筛选条件的文档。")}
                      />
                    ),
                  }}
                />
              </div>
            ) : (
              <div className="admin-documents-card-view">
                {documentsLoading && documents.length === 0 ? (
                  <div className="admin-documents-card-view-state">
                    <Spin />
                  </div>
                ) : documents.length === 0 ? (
                  <div className="admin-documents-card-view-state">
                    <Empty
                      image={Empty.PRESENTED_IMAGE_SIMPLE}
                      description={t("未找到符合筛选条件的文档。")}
                    />
                  </div>
                ) : (
                  /* 查询/加载期间不清空已有卡片，仅叠加 loading 遮罩，接口返回后再更新数据 */
                  <Spin spinning={documentsFetching} className="admin-card-view-spin">
                    <div className="admin-documents-card-view-content">
                      <Row gutter={[12, 12]}>
                        {documents.map((doc) => (
                          <Col key={doc.id} xs={24} sm={24} md={12} lg={8} xl={6}>
                            {renderDocumentCard(doc)}
                          </Col>
                        ))}
                      </Row>
                    </div>
                  </Spin>
                )}
                <ModoPagination
                  current={pagination.current}
                  pageSize={pagination.pageSize}
                  total={documentsData?.total ?? 0}
                  onChange={(page, pageSize) => {
                    setPagination({ current: page, pageSize });
                  }}
                  style={{ flexShrink: 0, marginTop: "auto" }}
                />
              </div>
            )}
          </div>
        </div>
              </div>
            ),
          },
        ]}
      />

      <Modal
        title={editingChapterId ? t("编辑章节") : t("新建章节")}
        open={chapterDialogOpen}
        forceRender
        onOk={handleChapterFormSubmit}
        onCancel={() => {
          setChapterDialogOpen(false);
          setEditingChapterId(null);
          chapterForm.resetFields();
        }}
        okText={t("保存")}
        cancelText={t("取消")}
        confirmLoading={
          createChapterMutation.isPending || updateChapterMutation.isPending
        }
      >
        <Form form={chapterForm} layout="vertical" style={{ marginTop: 16 }}>
          <Form.Item
            name="name"
            label={t("章节名称")}
            rules={[{ required: true, message: t("请输入章节名称") }]}
          >
            <Input placeholder={t("请输入章节名称")} />
          </Form.Item>
          <Form.Item name="description" label={t("描述")}>
            <TextArea rows={3} placeholder={t("请输入描述")} />
          </Form.Item>
          <Form.Item name="parent_id" label={t("父章节")}>
            <Select placeholder={t("选择父章节（可选）")} allowClear>
              {treeData &&
                flattenChapters(treeData)
                  .filter((c) => c.id !== editingChapterId)
                  .map((chapter) => (
                    <Select.Option key={chapter.id} value={chapter.id}>
                      {chapter.name}
                    </Select.Option>
                  ))}
            </Select>
          </Form.Item>
          <Form.Item name="sort_order" label={t("排序")} initialValue={0}>
            <InputNumber min={0} style={{ width: "100%" }} />
          </Form.Item>
        </Form>
      </Modal>

      <Drawer
        title={viewDocument?.title || t("查看文档")}
        width={760}
        open={viewDocumentOpen}
        onClose={closeViewDocument}
        extra={
          <Space>
            {canManage && viewDocument && (
              <Button
                icon={<LpToolIcon name="edit" size={14} />}
                onClick={() => {
                  const doc = viewDocument;
                  closeViewDocument();
                  handleEditDocument(doc);
                }}
              >
                {t("编辑")}
              </Button>
            )}
            <Button onClick={closeViewDocument}>{t("关闭")}</Button>
          </Space>
        }
      >
        {viewDocumentLoading ? (
          <Skeleton active paragraph={{ rows: 8 }} />
        ) : viewDocument ? (
          <>
            <div className="admin-docs-view-markdown-content">
              <ReactMarkdown
                rehypePlugins={[rehypeSlug, rehypeHighlight]}
                urlTransform={(url) =>
                  url.startsWith("wiki:") ? url : defaultUrlTransform(url)
                }
                components={{
                  a: ({ href, children }) => {
                    if (href?.startsWith("wiki:doc/")) {
                      const targetId = Number(href.slice("wiki:doc/".length));
                      return (
                        <a
                          href={`#doc-${targetId}`}
                          className="admin-docs-view-wiki-link"
                          onClick={(event) => {
                            event.preventDefault();
                            void openDocumentViewById(targetId);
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
                            closeViewDocument();
                            handleCreateDocument(targetTitle);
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
                }}
              >
                {viewWikiMarkdown}
              </ReactMarkdown>
            </div>
            <div className="admin-documents-wiki-relations">
              <div>
                <Typography.Text strong>{t("关联文档（出链）")}</Typography.Text>
                <div className="admin-documents-wiki-relation-tags">
                  {viewDocument.outgoing_links?.length ? (
                    viewDocument.outgoing_links.map((link) => (
                      <Tag
                        key={link.target_doc_id}
                        color="blue"
                        style={{ cursor: "pointer" }}
                        onClick={() => void openDocumentViewById(link.target_doc_id)}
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
                <Typography.Text strong>{t("反向链接（被引用）")}</Typography.Text>
                <div className="admin-documents-wiki-relation-tags">
                  {viewDocument.backlinks?.length ? (
                    viewDocument.backlinks.map((link) => (
                      <Tag
                        key={link.source_doc_id}
                        color="purple"
                        style={{ cursor: "pointer" }}
                        onClick={() => void openDocumentViewById(link.source_doc_id)}
                      >
                        ← {link.source_title || `#${link.source_doc_id}`}
                      </Tag>
                    ))
                  ) : (
                    <Typography.Text type="secondary">{t("暂无反向链接")}</Typography.Text>
                  )}
                </div>
              </div>
              {viewGraph && viewGraph.nodes.length > 1 && (
                <div>
                  <Typography.Text strong>{t("1 跳关系图")}</Typography.Text>
                  <div className="admin-documents-wiki-relation-tags">
                    {viewGraph.nodes.slice(1).map((node) => (
                      <Tag
                        key={node.id}
                        color={node.relation === "outgoing" ? "cyan" : "geekblue"}
                        style={{ cursor: "pointer" }}
                        onClick={() => void openDocumentViewById(node.id)}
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
            </div>
          </>
        ) : (
          <Empty description={t("未找到文档")} image={Empty.PRESENTED_IMAGE_SIMPLE} />
        )}
      </Drawer>

      <Drawer
        title={editingDocumentId ? t("编辑文档") : t("新建文档")}
        width={720}
        open={documentDrawerOpen}
        forceRender
        onClose={() => {
          setDocumentDrawerOpen(false);
          setEditingDocumentId(null);
          setEditingDocumentDetail(null);
          setWikiSuggestion(null);
          documentForm.resetFields();
        }}
        extra={
          <Space>
            <Button
              onClick={() => {
                setDocumentDrawerOpen(false);
                setEditingDocumentId(null);
                setEditingDocumentDetail(null);
                setWikiSuggestion(null);
                documentForm.resetFields();
              }}
            >
              {t("取消")}
            </Button>
            <Button
              type="primary"
              onClick={handleDocumentFormSubmit}
              loading={
                createDocumentMutation.isPending || updateDocumentMutation.isPending
              }
            >
              {t("保存")}
            </Button>
          </Space>
        }
      >
        <Form form={documentForm} layout="vertical">
          <Form.Item
            name="title"
            label={t("文档标题")}
            rules={[{ required: true, message: t("请输入文档标题") }]}
          >
            <Input placeholder={t("请输入文档标题")} />
          </Form.Item>
          <Form.Item
            name="content"
            label={t("文档内容")}
            rules={[{ required: true, message: t("请输入文档内容") }]}
            extra={t("支持 Obsidian 双链：输入 [[ 可补全文档标题，支持 [[标题|别名]] 与 [[ID]]")}
          >
            <TextArea
              ref={(node) => {
                contentTextareaRef.current = node;
              }}
              rows={15}
              placeholder={t("请输入文档内容，支持 Markdown 与 [[双链]]")}
              onChange={(event) =>
                updateWikiSuggestion(
                  event.target.value,
                  event.target.selectionStart ?? event.target.value.length,
                )
              }
              onClick={(event) =>
                updateWikiSuggestion(
                  event.currentTarget.value,
                  event.currentTarget.selectionStart ?? event.currentTarget.value.length,
                )
              }
              onKeyUp={(event) => {
                if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
                  updateWikiSuggestion(
                    event.currentTarget.value,
                    event.currentTarget.selectionStart ?? event.currentTarget.value.length,
                  );
                }
              }}
              onKeyDown={(event) => {
                if (!wikiSuggestion) return;
                if (event.key === "Escape") {
                  setWikiSuggestion(null);
                  return;
                }
                if (!wikiSuggestions.length) return;
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  setWikiActiveIndex((prev) => (prev + 1) % wikiSuggestions.length);
                } else if (event.key === "ArrowUp") {
                  event.preventDefault();
                  setWikiActiveIndex((prev) => (prev - 1 + wikiSuggestions.length) % wikiSuggestions.length);
                } else if (event.key === "Enter" || event.key === "Tab") {
                  event.preventDefault();
                  insertWikiLink(wikiSuggestions[wikiActiveIndex]?.title);
                }
              }}
            />
          </Form.Item>
          {wikiSuggestion && (
              <div className="admin-documents-wiki-suggestions">
                {wikiSuggestions.map((doc, index) => (
                  <button
                    key={doc.id}
                    type="button"
                    className={index === wikiActiveIndex ? "active" : ""}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => insertWikiLink(doc.title)}
                  >
                    <span>{doc.title}</span>
                    <span className="admin-documents-wiki-suggestion-id">#{doc.id}</span>
                  </button>
                ))}
                {wikiSuggestions.length === 0 && wikiSuggestion.query && (
                  <button
                    type="button"
                    onClick={() => handleCreateDocument(wikiSuggestion.query)}
                  >
                    {t("待创建")}：[[{wikiSuggestion.query}]] · {t("点击新建文档")}
                  </button>
                )}
              </div>
            )}
            {brokenWikiLinks.length > 0 && (
              <div className="admin-documents-wiki-broken">
                <Typography.Text type="secondary">{t("待创建链接")}：</Typography.Text>
                {brokenWikiLinks.map((target) => (
                  <Tag
                    key={target}
                    color="warning"
                    style={{ cursor: "pointer" }}
                    onClick={() => handleCreateDocument(target)}
                  >
                    [[{target}]] · {t("点击新建")}
                  </Tag>
                ))}
              </div>
          )}
          {editingDocumentId && editingDocumentDetail && (
            <div className="admin-documents-wiki-relations">
              <div>
                <Typography.Text strong>{t("关联文档（出链）")}</Typography.Text>
                <div className="admin-documents-wiki-relation-tags">
                  {editingDocumentDetail.outgoing_links?.length ? (
                    editingDocumentDetail.outgoing_links.map((link) => (
                      <Tag
                        key={link.target_doc_id}
                        color="blue"
                        style={{ cursor: "pointer" }}
                        onClick={() => void openDocumentForEditById(link.target_doc_id)}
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
                <Typography.Text strong>{t("反向链接（被引用）")}</Typography.Text>
                <div className="admin-documents-wiki-relation-tags">
                  {editingDocumentDetail.backlinks?.length ? (
                    editingDocumentDetail.backlinks.map((link) => (
                      <Tag
                        key={link.source_doc_id}
                        color="purple"
                        style={{ cursor: "pointer" }}
                        onClick={() => void openDocumentForEditById(link.source_doc_id)}
                      >
                        ← {link.source_title || `#${link.source_doc_id}`}
                      </Tag>
                    ))
                  ) : (
                    <Typography.Text type="secondary">{t("暂无反向链接")}</Typography.Text>
                  )}
                </div>
              </div>
              {editingGraph && editingGraph.nodes.length > 1 && (
                <div>
                  <Typography.Text strong>{t("1 跳关系图")}</Typography.Text>
                  <div className="admin-documents-wiki-relation-tags">
                    {editingGraph.nodes.slice(1).map((node) => (
                      <Tag
                        key={node.id}
                        color={node.relation === "outgoing" ? "cyan" : "geekblue"}
                        style={{ cursor: "pointer" }}
                        onClick={() => void openDocumentForEditById(node.id)}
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
            </div>
          )}
          <Form.Item name="chapter_id" label={t("所属章节")}>
            <Select placeholder={t("选择所属章节（可选）")} allowClear>
              {treeData &&
                flattenChapters(treeData).map((chapter) => (
                  <Select.Option key={chapter.id} value={chapter.id}>
                    {chapter.name}
                  </Select.Option>
                ))}
            </Select>
          </Form.Item>
          <Form.Item name="status" label={t("状态")} initialValue="draft">
            <Select>
              <Select.Option value="draft">{t("草稿")}</Select.Option>
              <Select.Option value="published">{t("已发布")}</Select.Option>
            </Select>
          </Form.Item>
          <Form.Item name="sort_order" label={t("排序")} initialValue={0}>
            <InputNumber min={0} style={{ width: "100%" }} />
          </Form.Item>
        </Form>
      </Drawer>
    </div>
  );
}
