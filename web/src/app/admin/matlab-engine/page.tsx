"use client";

import { LpToolIcon } from "@/lib/lp-tool-icons";

import Link from "next/link";
import { vmOptIcon } from "@/components/view-mode-option";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  App,
  AutoComplete,
  Button,
  Card,
  Col,
  Descriptions,
  Dropdown,
  Empty,
  Form,
  Input,
  List,
  Modal,
  Row,
  Segmented,
  Select,
  Skeleton,
  Spin,
  Space,
  Table,
  Tag,
  Tooltip,
  Typography,
  Upload,
  type CardProps,
  type MenuProps,
  type TableColumnsType,
} from "antd";
import {
  CodeOutlined,
  MinusCircleOutlined,
  RocketOutlined,
} from "@ant-design/icons";
import type { UploadFile } from "antd/es/upload";
import type { ComponentType, RefAttributes } from "react";

import { useI18n } from "@/lib/i18n";
import { ModoTabs } from "@/components/biz/modo-tabs";
import { ModoPagination, modoTablePagination } from "@/components/biz/modo-pagination";
import { ModoActionGroup } from "@/components/biz/modo-action-group";
import { useAuth } from "@/components/auth-provider";
import { useAssistantPageContext } from "@/components/assistant/assistant-context";
import { useToastFeedback } from "@/hooks/use-toast-feedback";
import { useTopicSubscription } from "@/hooks/use-topic-subscription";
import { useMobileDetection } from "@/hooks/use-mobile-detection";
import { ApiError } from "@/lib/api";
import { measureTableScrollY } from "@/lib/table-scroll-y";
import {
  createMatlabModule,
  deleteMatlabModule,
  deleteMatlabVersion,
  downloadMatlabPackage,
  fetchMatlabModuleVersions,
  fetchMatlabModules,
  fetchMatlabQueueWorkers,
  syncMatlabVersion,
  updateMatlabModule,
  uploadMatlabRelease,
} from "@/lib/matlab-engine-api";
import { resolveSyncPhase } from "@/lib/matlab-sync-status";
import type { MatlabModule, MatlabUploadPayload, MatlabVersion } from "@/types/matlab-engine";

// 简易 slug 生成：转小写、空白/符号替换为连字符、压缩连续连字符
// （保留 CJK 字符，中文模块名可直接作为标识的一部分，保证唯一且稳定）
function slugifyName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9\u4e00-\u9fff_-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}

type ModuleFormValues = {
  name: string;
  description?: string;
  worker_deploy_path?: string;
  worker_queue?: string;
  required_files?: string[];
};

/** 同步队列默认值：判别模块的历史默认队列，后端对缺失 worker_queue 的老模块也按此归一化。 */
const DEFAULT_WORKER_QUEUE = "matlab-diagnostics";

/** 新建/编辑模块时可选的已知队列（仍允许手填，便于验证无消费者队列的超时提示）。 */
const KNOWN_WORKER_QUEUES = ["matlab-diagnostics", "matlab-wind"];

const DEFAULT_MODULE_FORM_VALUES: ModuleFormValues = {
  name: "",
  description: "",
  worker_deploy_path: "",
  worker_queue: DEFAULT_WORKER_QUEUE,
  required_files: [],
};

const DEFAULT_UPLOAD_FORM_VALUES: MatlabUploadPayload = {
  version_tag: "",
  changelog: "",
};

const AntCard = Card as unknown as ComponentType<CardProps & RefAttributes<HTMLDivElement>>;

const MATLAB_TABLE_MIN_SCROLL_Y = 180;
const MATLAB_TABLE_FALLBACK_RESERVE = 232;
const MATLAB_TABLE_EXTRA_HEIGHT = 14;

function formatSize(bytes: number): string {
  if (!bytes) return "-";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDateTime(value: string | null | undefined): string {
  if (!value) return "-";
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return "-";
  const year = parsed.getFullYear();
  const month = String(parsed.getMonth() + 1).padStart(2, "0");
  const day = String(parsed.getDate()).padStart(2, "0");
  const hours = String(parsed.getHours()).padStart(2, "0");
  const minutes = String(parsed.getMinutes()).padStart(2, "0");
  const seconds = String(parsed.getSeconds()).padStart(2, "0");
  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
}

export default function AdminMatlabEnginePage() {
  const { t } = useI18n();
  const { modal: modalApi } = App.useApp();
  const { user, initializing, hasPermission } = useAuth();
  const queryClient = useQueryClient();
  const isMobile = useMobileDetection();
  const [form] = Form.useForm<ModuleFormValues>();
  const [uploadForm] = Form.useForm<MatlabUploadPayload>();

  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  useToastFeedback({
    errorMessage: error,
    successMessage: success,
    clearError: () => setError(""),
    clearSuccess: () => setSuccess(""),
  });

  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);

  const [moduleModalOpen, setModuleModalOpen] = useState(false);
  const [editingModule, setEditingModule] = useState<MatlabModule | null>(null);
  const [detailModule, setDetailModule] = useState<MatlabModule | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [uploadModalOpen, setUploadModalOpen] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewTitle, setPreviewTitle] = useState(t("文件列表"));
  const [previewFiles, setPreviewFiles] = useState<string[]>([]);
  const [fileList, setFileList] = useState<UploadFile[]>([]);

  // 版本筛选（仅关键词）
  const [keywordInput, setKeywordInput] = useState("");
  const [searchKeyword, setSearchKeyword] = useState("");
  // 版本列表手动刷新计数：每次点击「查询」自增并作为 versionsQuery 的 queryKey 一部分，
  // 强制走一次接口，即使关键词/分页未变化、或目标结果此前已被 react-query 缓存也不会被缓存短路。
  const [searchNonce, setSearchNonce] = useState(0);
  // 模块筛选（左侧栏）
  const [moduleKeywordInput, setModuleKeywordInput] = useState("");
  const [moduleKeyword, setModuleKeyword] = useState("");

  const [pagination, setPagination] = useState({ current: 1, pageSize: 20 });
  const [tableScrollY, setTableScrollY] = useState(MATLAB_TABLE_MIN_SCROLL_Y);
  const tableScrollAnchorRef = useRef<HTMLDivElement | null>(null);
  const [viewModeOverride, setViewModeOverride] = useState<"card" | "table" | null>(null);
  const viewMode: "table" | "card" = viewModeOverride ?? (isMobile ? "card" : "table");
  const pageCardRef = useRef<HTMLDivElement | null>(null);
  const [leftPanelWidth, setLeftPanelWidth] = useState(240);
  const containerRef = useRef<HTMLDivElement>(null);
  const isResizing = useRef(false);
  const [syncingHash, setSyncingHash] = useState<string | null>(null);
  // 同步超时判定依赖当前时间：定时推进，避免「同步中」永远停在同步中。
  const [nowTick, setNowTick] = useState(() => Date.now());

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

  const canRead = hasPermission("line.read") || hasPermission("line.manage");
  const canManage = hasPermission("line.manage");

  // 切换模块时统一重置版本列表相关状态（卡片视图、分页）
  const selectModule = useCallback((slug: string | null) => {
    setSelectedSlug(slug);
    setPagination((prev) => ({ ...prev, current: 1 }));
  }, []);

  const modulesQuery = useQuery({
    queryKey: ["admin.matlab.modules"],
    enabled: !!user && canRead,
    queryFn: async () => fetchMatlabModules(),
  });

  const modules = useMemo(() => modulesQuery.data ?? [], [modulesQuery.data]);
  // 当前生效的模块：优先用户显式选择，未选择时自动取第一个模块
  const effectiveSlug = selectedSlug ?? modules[0]?.slug ?? null;

  // 各同步队列的在线 worker（来自 Flower 快照，后端聚合）；30 秒刷新一次。
  const queueWorkersQuery = useQuery({
    queryKey: ["admin.matlab.queueWorkers"],
    enabled: !!user && canRead,
    queryFn: async () => fetchMatlabQueueWorkers(),
    refetchInterval: 30_000,
    staleTime: 20_000,
    retry: false,
  });

  const versionsQuery = useQuery({
    queryKey: ["admin.matlab.versions", effectiveSlug, searchNonce],
    enabled: Boolean(user && canRead && effectiveSlug),
    queryFn: async () => {
      if (!effectiveSlug) return { slug: "", releases: [] };
      return fetchMatlabModuleVersions(effectiveSlug);
    },
    // 查询键随 searchNonce 变化：保留上一份数据作占位，点击查询/刷新期间列表不闪空。
    // 仅当仍是同一模块时才沿用旧数据，避免切换模块时短暂显示上一个模块的版本列表。
    placeholderData: (previousData) =>
      previousData && previousData.slug === effectiveSlug ? previousData : undefined,
  });

  const refreshCurrent = useCallback(async () => {
    await modulesQuery.refetch();
    if (effectiveSlug) {
      await versionsQuery.refetch();
    }
  }, [effectiveSlug, modulesQuery, versionsQuery]);

  useTopicSubscription(
    "admin.matlab-engine",
    useCallback(
      (event) => {
        if (!user || !canRead) return;
        const payload = event.payload as Record<string, unknown> | undefined;
        const slug = (payload?.slug as string | undefined) ?? null;
        if (slug === null || slug === effectiveSlug) {
          void refreshCurrent();
        } else {
          void modulesQuery.refetch();
        }

        if (event.name?.startsWith("engine.sync_")) {
          setNowTick(Date.now());
        }

        if (event.name === "engine.sync_completed") {
          setSuccess(t("同步完成"));
        }
        if (event.name === "engine.sync_failed") {
          setError((payload?.error as string | undefined) ?? t("同步失败"));
        }
        if (event.name === "engine.released") {
          setSuccess(t("上传成功"));
        }
      },
      [canRead, effectiveSlug, modulesQuery, refreshCurrent, user],
    ),
  );

  const syncVersionMutation = useMutation({
    mutationFn: async (version: MatlabVersion) => {
      if (!effectiveSlug) return;
      await syncMatlabVersion(effectiveSlug, version.version_hash);
    },
    onSuccess: async () => {
      setSuccess(
        `${t("同步任务已提交，请等待 Worker 处理")}（${t("同步队列")}：${selectedQueue}）`,
      );
      setNowTick(Date.now());
      if (effectiveSlug) {
        await queryClient.invalidateQueries({ queryKey: ["admin.matlab.versions", effectiveSlug] });
      }
    },
    onError: (candidate) => {
      setError(candidate instanceof Error ? candidate.message : t("同步失败"));
    },
  });

  const deleteModuleMutation = useMutation({
    mutationFn: async (item: MatlabModule) => deleteMatlabModule(item.slug),
    onSuccess: async (_data, item) => {
      setSuccess(t("模块已删除"));
      await modulesQuery.refetch();
      // 删除的正好是当前生效模块时，清空显式选择，回落到剩余模块中的第一个
      if (effectiveSlug === item.slug) {
        selectModule(null);
      }
    },
    onError: (candidate) => {
      setError(candidate instanceof Error ? candidate.message : t("删除失败"));
    },
  });

  const saveModuleMutation = useMutation({
    mutationFn: async (values: ModuleFormValues) => {
      const payload: {
        name: string;
        description: string;
        worker_deploy_path: string;
        worker_queue: string;
        required_files: string[];
        slug?: string;
      } = {
        name: values.name.trim(),
        description: values.description?.trim() || "",
        worker_deploy_path: values.worker_deploy_path?.trim() || "",
        worker_queue: values.worker_queue?.trim() || DEFAULT_WORKER_QUEUE,
        required_files: (values.required_files || [])
          .map((item) => item.trim())
          .filter(Boolean),
      };
      if (editingModule) {
        // 编辑时保留原标识（系统自动生成，不随表单改变）
        payload.slug = editingModule.slug;
        await updateMatlabModule(editingModule.slug, payload);
        return { mode: "updated" as const, module: editingModule };
      }
      // 创建时由名称系统自动生成标识
      payload.slug = slugifyName(payload.name) || payload.name;
      const created = await createMatlabModule(payload);
      return { mode: "created" as const, module: created };
    },
    onSuccess: async ({ mode, module }) => {
      setSuccess(mode === "created" ? t("模块已创建") : t("模块已更新"));
      setModuleModalOpen(false);
      setEditingModule(null);
      form.resetFields();
      await modulesQuery.refetch();
      if (mode === "created") {
        selectModule(module.slug);
      }
    },
    onError: (candidate) => {
      if (
        candidate
        && typeof candidate === "object"
        && "errorFields" in candidate
        && Array.isArray((candidate as { errorFields?: unknown }).errorFields)
      ) {
        return;
      }
      setError(candidate instanceof Error ? candidate.message : t("保存失败"));
    },
  });

  const uploadMutation = useMutation({
    mutationFn: async (values: MatlabUploadPayload) => {
      const raw = fileList[0]?.originFileObj;
      if (!raw) {
        throw new ApiError(t("请先选择 ZIP 文件"));
      }
      if (!effectiveSlug) {
        throw new ApiError(t("请先选择模块"));
      }
      if (!values.version_tag?.trim()) {
        throw new ApiError(t("请输入版本号"));
      }
      await uploadMatlabRelease(effectiveSlug, raw, {
        version_tag: values.version_tag.trim(),
        changelog: values.changelog?.trim() || "",
      });
    },
    onSuccess: async () => {
      setSuccess(t("上传成功"));
      setUploadModalOpen(false);
      setFileList([]);
      uploadForm.resetFields();
      await versionsQuery.refetch();
    },
    onError: (candidate) => {
      if (
        candidate
        && typeof candidate === "object"
        && "errorFields" in candidate
        && Array.isArray((candidate as { errorFields?: unknown }).errorFields)
      ) {
        return;
      }
      setError(candidate instanceof Error ? candidate.message : t("上传失败"));
    },
  });

  const deleteVersionMutation = useMutation({
    mutationFn: async (version: MatlabVersion) => {
      if (!effectiveSlug) return;
      await deleteMatlabVersion(effectiveSlug, version.version_hash);
    },
    onSuccess: async () => {
      setSuccess(t("版本已删除"));
      await versionsQuery.refetch();
    },
    onError: (candidate) => {
      setError(candidate instanceof Error ? candidate.message : t("删除版本失败"));
    },
  });

  const { current: paginationCurrent, pageSize: paginationPageSize } = pagination;
  const selectedModule = useMemo(
    () => modules.find((item) => item.slug === effectiveSlug) ?? null,
    [modules, effectiveSlug],
  );

  // 全局智能助手页面上下文：MATLAB 引擎管理
  const activeModule = detailModule ?? selectedModule;
  useAssistantPageContext({
    page_title: "MATLAB 引擎管理",
    summary: activeModule
      ? `正在查看 MATLAB 模块「${activeModule.name}」（slug：${activeModule.slug}，同步队列：${activeModule.worker_queue || DEFAULT_WORKER_QUEUE}）`
      : "MATLAB 引擎管理页面，可管理 MATLAB 模块、版本与同步部署",
    data: activeModule
      ? {
          module_slug: activeModule.slug,
          name: activeModule.name,
          description: activeModule.description,
          worker_queue: activeModule.worker_queue || DEFAULT_WORKER_QUEUE,
          required_files: activeModule.required_files,
        }
      : null,
  });

  // 当前模块的同步队列与在线 worker 快照（历史模块无 worker_queue 时按默认队列展示）
  const selectedQueue = selectedModule?.worker_queue || DEFAULT_WORKER_QUEUE;
  const selectedQueueWorkers = useMemo(() => {
    const queues = queueWorkersQuery.data?.queues ?? [];
    return queues.find((item) => item.queue === selectedQueue) ?? null;
  }, [queueWorkersQuery.data, selectedQueue]);

  const queueOptions = useMemo(() => {
    const names = new Set<string>(KNOWN_WORKER_QUEUES);
    (queueWorkersQuery.data?.queues ?? []).forEach((item) => names.add(item.queue));
    modules.forEach((item) => {
      if (item.worker_queue) names.add(item.worker_queue);
    });
    return Array.from(names)
      .filter(Boolean)
      .sort()
      .map((name) => ({ value: name }));
  }, [modules, queueWorkersQuery.data]);

  const filteredModules = useMemo(() => {
    const keyword = moduleKeyword.trim().toLowerCase();
    if (!keyword) return modules;
    return modules.filter((item) => {
      const text = `${item.name} ${item.slug} ${item.description ?? ""}`.toLowerCase();
      return text.includes(keyword);
    });
  }, [moduleKeyword, modules]);

  const releases = useMemo(() => versionsQuery.data?.releases ?? [], [versionsQuery.data]);
  const currentRelease = releases[0] ?? null;
  // 最近一次成功同步到 Worker 的版本（由后端在 engine.sync_completed 时标记）
  const activeRelease = useMemo(
    () => releases.find((item) => item.is_active) ?? null,
    [releases],
  );

  // 有版本处于「已提交、等待 worker」时，每 15 秒推进一次时钟以触发超时提示。
  const hasPendingSync = useMemo(
    () =>
      releases.some(
        (item) =>
          !item.is_active
          && (item.sync_state?.status === "pending" || item.sync_state?.status === "running"),
      ),
    [releases],
  );

  useEffect(() => {
    if (!hasPendingSync) return;
    const timer = window.setInterval(() => setNowTick(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [hasPendingSync]);

  const allVersions = useMemo(() => {
    // 同一 hash 可能出现多条发布记录（历史回退后重新发布），按 hash 去重避免表格 rowKey 冲突。
    const items: MatlabVersion[] = [];
    const seen = new Set<string>();
    for (const item of releases) {
      if (seen.has(item.version_hash)) continue;
      seen.add(item.version_hash);
      items.push(item);
    }
    return items;
  }, [releases]);

  const filteredVersions = useMemo(() => {
    const keyword = searchKeyword.trim().toLowerCase();
    if (!keyword) return allVersions;
    return allVersions.filter((item) => {
      const text = `${item.version_tag ?? ""} ${item.version_hash} ${item.changelog ?? ""} ${item.uploaded_by_name ?? item.uploaded_by ?? ""}`.toLowerCase();
      return text.includes(keyword);
    });
  }, [allVersions, searchKeyword]);

  const pageVersions = useMemo(() => {
    const start = (paginationCurrent - 1) * paginationPageSize;
    return filteredVersions.slice(start, start + paginationPageSize);
  }, [filteredVersions, paginationCurrent, paginationPageSize]);

  const openPreview = (title: string, files: string[]) => {
    setPreviewTitle(title);
    setPreviewFiles(files);
    setPreviewOpen(true);
  };

  const openModuleDetail = useCallback((item: MatlabModule) => {
    setDetailModule(item);
    setDetailOpen(true);
  }, []);

  const openCreateModule = useCallback(() => {
    setEditingModule(null);
    form.setFieldsValue(DEFAULT_MODULE_FORM_VALUES);
    setModuleModalOpen(true);
  }, [form]);

  const openEditModule = useCallback((item: MatlabModule) => {
    setEditingModule(item);
    form.setFieldsValue({
      name: item.name,
      description: item.description || "",
      worker_deploy_path: item.worker_deploy_path || "",
      worker_queue: item.worker_queue || DEFAULT_WORKER_QUEUE,
      required_files: item.required_files || [],
    });
    setModuleModalOpen(true);
  }, [form]);

  const closeModuleModal = useCallback(() => {
    setModuleModalOpen(false);
    setEditingModule(null);
    form.resetFields();
  }, [form]);

  const saveModule = useCallback(async () => {
    const values = await form.validateFields();
    await saveModuleMutation.mutateAsync(values);
  }, [form, saveModuleMutation]);

  const deleteModule = useCallback(
    async (item: MatlabModule) => {
      await deleteModuleMutation.mutateAsync(item);
    },
    [deleteModuleMutation],
  );

  const getModuleMoreMenuItems = useCallback(
    (item: MatlabModule): MenuProps["items"] => [
      {
        key: "detail",
        label: t("详情"),
        icon: <LpToolIcon name="eye" size={14} />,
        onClick: ({ domEvent }) => {
          domEvent.stopPropagation();
          openModuleDetail(item);
        },
      },
      ...(canManage
        ? [
            {
              key: "edit",
              label: t("编辑"),
              icon: <LpToolIcon name="edit" size={14} />,
              onClick: ({ domEvent }) => {
                domEvent.stopPropagation();
                openEditModule(item);
              },
            },
            {
              key: "delete",
              label: t("删除"),
              icon: <LpToolIcon name="delete" size={14} />,
              danger: true,
              onClick: ({ domEvent }) => {
                domEvent.stopPropagation();
                modalApi.confirm({
                  title: t("删除模块"),
                  content: `${t("确认删除模块")}"${item.name}"${t("吗？")}`,
                  okText: t("删除"),
                  cancelText: t("取消"),
                  okButtonProps: { danger: true },
                  onOk: () => deleteModule(item),
                });
              },
            },
          ]
        : []),
    ],
    [canManage, deleteModule, modalApi, openEditModule, openModuleDetail],
  );

  const handleUpload = useCallback(async () => {
    const values = await uploadForm.validateFields();
    await uploadMutation.mutateAsync(values);
  }, [uploadForm, uploadMutation]);

  const handleSyncVersion = useCallback(
    async (version: MatlabVersion) => {
      if (!effectiveSlug) return;
      setSyncingHash(version.version_hash);
      try {
        await syncVersionMutation.mutateAsync(version);
      } finally {
        setSyncingHash(null);
      }
    },
    [effectiveSlug, syncVersionMutation],
  );

  const handleDownload = useCallback(
    async (version: MatlabVersion) => {
      if (!effectiveSlug) return;
      try {
        await downloadMatlabPackage(effectiveSlug, version.version_hash);
        setSuccess(t("下载开始"));
      } catch (candidate) {
        setError(candidate instanceof Error ? candidate.message : t("下载失败"));
      }
    },
    [effectiveSlug],
  );

  const handleQuery = useCallback(() => {
    // 每次点击「查询」都强制触发一次接口请求：searchNonce 作为 queryKey 的一部分自增，
    // 保证即使关键词/分页均未变化（旧实现只在两者均未变化时才手动 refetchQueries，
    // 且命中缓存时会短路不发请求）也会产生新 key 重新拉取最新数据；
    // 关键词照常提交并回到第 1 页。
    setSearchKeyword(keywordInput);
    setPagination((prev) => ({ ...prev, current: 1 }));
    setSearchNonce((n) => n + 1);
  }, [keywordInput]);

  const handleModuleSearch = useCallback(() => {
    setModuleKeyword(moduleKeywordInput);
  }, [moduleKeywordInput]);

  const updateTableScrollY = useCallback(() => {
    if (typeof window === "undefined") {
      return;
    }
    const anchor = tableScrollAnchorRef.current;
    if (!anchor) {
      return;
    }

    const anchorTop = anchor.getBoundingClientRect().top;
    let nextHeight = Math.floor(window.innerHeight - anchorTop - MATLAB_TABLE_FALLBACK_RESERVE);
    // 站点级样式（globals.css）把表格锚点拉伸为撑满白卡的 flex 列，旧公式
    // wrapper.height - body.height 会把拉伸空白误算成外围高度，导致表体被钳在
    // 最小值、未占满剩余空间就出现纵向滚动条；改用统一测量工具按实际
    // chrome（表头+分页+边框）与滚动容器底边计算，两种布局都稳定收敛
    const measuredHeight = measureTableScrollY(anchor);
    if (measuredHeight !== null) {
      nextHeight = measuredHeight;
    }

    const clampedHeight = Math.max(MATLAB_TABLE_MIN_SCROLL_Y, nextHeight + MATLAB_TABLE_EXTRA_HEIGHT);
    setTableScrollY((previous) => (Math.abs(previous - clampedHeight) <= 1 ? previous : clampedHeight));
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    window.requestAnimationFrame(updateTableScrollY);
  }, [paginationCurrent, paginationPageSize, pageVersions.length, versionsQuery.isFetching, updateTableScrollY]);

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

  const skeletonMenu = (
    <div className="admin-matlab-skeleton-menu">
      {[0, 1, 2, 3, 4, 5].map((i) => (
        <div
          key={i}
          className="admin-matlab-skeleton-item"
          style={i % 3 === 0 ? {} : { paddingLeft: 20 }}
        >
          <Skeleton.Input active size="small" block style={{ width: `${50 + (i % 3) * 15}%` }} />
        </div>
      ))}
    </div>
  );

  /**
   * 版本同步状态标签（表格与卡片共用）：
   * 已部署 > 同步失败（展示 error）> 等待 Worker 超时 > 同步中 > 未生效/非当前。
   * 超时与失败都给出任务监控入口，便于检查队列是否有在线 consumer。
   */
  const renderVersionStatus = useCallback(
    (record: MatlabVersion) => {
      const phase = resolveSyncPhase(record, nowTick);
      const sync = record.sync_state;
      const queueName = sync?.queue || selectedQueue;
      const monitorEntry = (
        <Link
          href="/admin/task-monitor"
          onClick={(event) => event.stopPropagation()}
          className="text-xs"
        >
          {t("去任务监控")}
        </Link>
      );

      if (phase === "deployed") {
        const tooltip = (
          <div className="flex flex-col gap-1">
            <span>
              {record.deployed_at
                ? `${t("已部署到 Worker")}（${formatDateTime(record.deployed_at)}）`
                : t("已部署到 Worker")}
            </span>
            {record.deployed_worker && (
              <span>{`${t("部署目标")}：${record.deployed_worker}`}</span>
            )}
          </div>
        );
        return (
          <Tooltip title={tooltip}>
            <Tag color="blue" style={{ marginRight: 0 }}>{t("Worker 已部署")}</Tag>
          </Tooltip>
        );
      }

      if (phase === "failed") {
        return (
          <Tooltip
            title={
              <div className="flex flex-col gap-1">
                <span>{`${t("同步失败")}：${sync?.error || "-"}`}</span>
                {sync?.task_id && <span>{`${t("任务 ID")}：${sync.task_id}`}</span>}
                {monitorEntry}
              </div>
            }
          >
            <Tag color="red" style={{ marginRight: 0 }}>{t("同步失败")}</Tag>
          </Tooltip>
        );
      }

      if (phase === "timeout") {
        return (
          <Tooltip
            title={
              <div className="flex flex-col gap-1">
                <span>{t("等待 Worker 超时，请检查该队列是否有在线 worker")}</span>
                <span>{`${t("同步队列")}：${queueName}`}</span>
                {monitorEntry}
              </div>
            }
          >
            <Tag color="orange" style={{ marginRight: 0 }}>{t("等待 Worker 超时")}</Tag>
          </Tooltip>
        );
      }

      if (phase === "syncing") {
        return (
          <Tooltip
            title={
              <div className="flex flex-col gap-1">
                <span>{`${t("同步中")}：${t("同步队列")} ${queueName}`}</span>
                {sync?.requested_at && (
                  <span>{`${t("提交时间")}：${formatDateTime(sync.requested_at)}`}</span>
                )}
                {monitorEntry}
              </div>
            }
          >
            <Tag color="processing" style={{ marginRight: 0 }}>{t("同步中")}</Tag>
          </Tooltip>
        );
      }

      const isNewest = record === currentRelease;
      return (
        <Tooltip
          title={
            isNewest
              ? t("最新版本尚未生效；点击行内「生效」按钮部署到 Worker")
              : t("Worker 当前未部署该版本；点击行内「生效」按钮部署，带「Worker 已部署」标记的才是生效版本")
          }
        >
          <Tag style={{ marginRight: 0 }}>{isNewest ? t("未生效") : t("非当前")}</Tag>
        </Tooltip>
      );
    },
    [currentRelease, nowTick, selectedQueue, t],
  );

  const columns = useMemo<TableColumnsType<MatlabVersion>>(() => {
    const baseColumns: TableColumnsType<MatlabVersion> = [
      {
        title: t("版本号"),
        dataIndex: "version_tag",
        key: "version_tag",
        width: 78,
        ellipsis: { showTitle: true },
        render: (value: string) => <Typography.Text>{value || "-"}</Typography.Text>,
      },
      {
        title: t("Worker 状态"),
        key: "worker_status",
        width: 138,
        render: (_, record) => renderVersionStatus(record),
      },
      {
        title: t("变更日志"),
        dataIndex: "changelog",
        key: "changelog",
        width: 90,
        ellipsis: { showTitle: true },
        render: (text: string) => text || "-",
      },
      {
        title: t("发布时间"),
        dataIndex: "upload_time",
        key: "upload_time",
        width: 150,
        ellipsis: { showTitle: true },
        render: (value: string) => formatDateTime(value),
      },
      {
        title: t("发布人"),
        dataIndex: "uploaded_by_name",
        key: "uploaded_by_name",
        width: 75,
        ellipsis: { showTitle: true },
        render: (name: string) => name || "-",
      },
      {
        title: t("大小 / 文件数"),
        key: "size_and_files",
        width: 125,
        ellipsis: { showTitle: true },
        render: (_, record) => {
          const count = record.file_list?.length ?? 0;
          return `${formatSize(record.size_bytes)} / ${count ? `${count} ${t("个")}` : "-"}`;
        },
      },
    ];

    baseColumns.push({
      title: t("操作"),
      key: "actions",
      width: 155,
      fixed: "right",
      render: (_, record) => {
        return (
          <ModoActionGroup
            actions={[
              {
                key: "view",
                label: t("查看"),
                onClick: () =>
                  openPreview(`${t("版本文件列表")} (${record.version_tag || record.version_hash})`, record.file_list || []),
              },
              {
                key: "activate",
                label: t("生效"),
                visible: canManage,
                loading: syncingHash === record.version_hash,
                disabled: Boolean(record.is_active) || syncingHash === record.version_hash,
                onClick: () => handleSyncVersion(record),
              },
              // 下载紧随「生效」之后，收纳于三点菜单中
              {
                key: "download",
                label: t("下载"),
                icon: <LpToolIcon name="data-import" size={14} />,
                onClick: () => handleDownload(record),
              },
              {
                key: "delete",
                label: t("删除"),
                danger: true,
                visible: canManage,
                onClick: () => {
                  modalApi.confirm({
                    title: t("删除版本"),
                    content: `${t("确认删除版本")}"${record.version_tag}"（${record.version_hash}）${t("吗？删除后不可恢复。")}`,
                    okText: t("删除"),
                    cancelText: t("取消"),
                    okButtonProps: { danger: true },
                    onOk: () => deleteVersionMutation.mutateAsync(record),
                  });
                },
              },
            ]}
          />
        );
      },
    });

    return baseColumns;
  }, [canManage, deleteVersionMutation, handleDownload, handleSyncVersion, modalApi, renderVersionStatus, syncingHash, t]);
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
        <p className="text-sm text-[var(--gray-11)]">{t("请先登录后再访问 MATLAB 引擎管理页面。")}</p>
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
        <p className="text-sm text-[var(--gray-11)]">{t("你没有访问该页面的权限（需要 `line.read`）。")}</p>
        <Link
          href="/"
          className="inline-flex w-fit items-center justify-center rounded-md border border-[var(--gray-6)] bg-[var(--gray-a2)] px-4 py-2 text-sm font-medium text-[var(--gray-12)] transition hover:bg-[var(--gray-a3)]"
        >
          {t("返回首页")}
        </Link>
      </main>
    );
  }

  const renderVersionCard = (item: MatlabVersion) => {
    const rowBusy = uploadMutation.isPending || deleteVersionMutation.isPending;

    const moreMenuItems: MenuProps["items"] = [
      // 下载紧随「生效」之后，收纳于三点菜单中
      {
        key: "download",
        label: t("下载"),
        icon: <LpToolIcon name="data-import" size={14} />,
        onClick: (info) => {
          info.domEvent?.stopPropagation();
          handleDownload(item);
        },
      } as const,
      ...(canManage
        ? [
            {
              key: "delete",
              label: t("删除"),
              danger: true,
              onClick: (info) => {
                info.domEvent?.stopPropagation();
                modalApi.confirm({
                  title: t("删除版本"),
                  content: `${t("确认删除版本")}"${item.version_tag}"（${item.version_hash}）${t("吗？删除后不可恢复。")}`,
                  okText: t("删除"),
                  cancelText: t("取消"),
                  okButtonProps: { danger: true },
                  onOk: () => deleteVersionMutation.mutateAsync(item),
                });
              },
            } as const,
          ]
        : []),
    ];

    return (
      <Card
        key={item.version_hash}
        className="admin-matlab-version-card"
        size="small"
        hoverable
        onClick={() => openPreview(`${t("版本文件列表")} (${item.version_tag || item.version_hash})`, item.file_list || [])}
      >
        <div className="flex flex-col">
          <div className="admin-matlab-version-card-title flex items-center gap-2 px-4 py-3 border-b border-gray-200">
            <CodeOutlined className="text-base text-gray-500" />
            <Typography.Text strong className="truncate flex-1">{item.version_tag || t("未命名版本")}</Typography.Text>
            <div className="flex flex-shrink-0 items-center gap-2">
              {renderVersionStatus(item)}
            </div>
          </div>

          <div className="flex flex-col gap-2 px-4 py-3">
            <div className="flex items-center gap-2">
              <LpToolIcon name="history-record" size={14} className="text-gray-500" />
              <Typography.Text type="secondary" className="text-xs">{t("变更日志")}：{item.changelog || "-"}</Typography.Text>
            </div>
            <div className="flex items-center gap-2">
              <LpToolIcon name="task-schedule" size={14} className="text-gray-500" />
              <Typography.Text className="text-xs">{t("发布时间")}：{formatDateTime(item.upload_time)}</Typography.Text>
            </div>
            <div className="flex items-center gap-2">
              <LpToolIcon name="users" size={14} className="text-gray-500" />
              <Typography.Text className="text-xs">{t("发布人")}：{item.uploaded_by_name || "-"}</Typography.Text>
            </div>
            <div className="flex items-center gap-2">
              <LpToolIcon name="data-import" size={14} className="text-xs text-gray-500" />
              <Typography.Text className="text-xs">{t("大小")}：{formatSize(item.size_bytes)}</Typography.Text>
            </div>
            <div className="flex items-center gap-2">
              <LpToolIcon name="documents" size={14} className="text-xs text-gray-500" />
              <Typography.Text className="text-xs">{t("文件数")}：{item.file_list?.length ?? 0}</Typography.Text>
            </div>
          </div>

          <div className="admin-matlab-version-card-actions flex items-center justify-between px-4 py-2 border-t border-gray-200">
            <div />
            <Space size="small" className="shrink-0">
              <Tooltip title={t("查看")}>
                <Button
                  type="text"
                  size="small"
                  icon={<LpToolIcon name="eye" size={14} />}
                  onClick={(event) => {
                    event.stopPropagation();
                    openPreview(`${t("版本文件列表")} (${item.version_tag || item.version_hash})`, item.file_list || []);
                  }}
                />
              </Tooltip>
              {canManage && (
                <Tooltip title={item.is_active ? t("Worker 已部署该版本") : t("生效")}>
                  <Button
                    type="text"
                    size="small"
                    icon={<RocketOutlined />}
                    loading={syncingHash === item.version_hash}
                    disabled={rowBusy || Boolean(item.is_active) || syncingHash === item.version_hash}
                    onClick={(event) => {
                      event.stopPropagation();
                      handleSyncVersion(item);
                    }}
                  />
                </Tooltip>
              )}
              {moreMenuItems.length > 0 && (
                <Dropdown menu={{ items: moreMenuItems }} trigger={["click"]}>
                  <Tooltip title={t("更多")}>
                    <Button
                      type="text"
                      size="small"
                      disabled={rowBusy}
                      icon={<LpToolIcon name="more" size={14} />}
                      onClick={(event) => event.stopPropagation()}
                    />
                  </Tooltip>
                </Dropdown>
              )}
            </Space>
          </div>
        </div>
      </Card>
    );
  };


  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ModoTabs
        type="editable-card"
        hideAdd
        activeKey="list"
        className="modo-page-tabs"
        tabBarExtraContent={
          <Space>
            {activeRelease && (
              <Tooltip
                title={
                  activeRelease.deployed_at || activeRelease.deployed_worker ? (
                    <div className="flex flex-col gap-1">
                      {activeRelease.deployed_at && (
                        <span>{`${t("部署时间")}：${formatDateTime(activeRelease.deployed_at)}`}</span>
                      )}
                      {activeRelease.deployed_worker && (
                        <span>{`${t("部署目标")}：${activeRelease.deployed_worker}`}</span>
                      )}
                    </div>
                  ) : undefined
                }
              >
                <Typography.Text type="secondary" style={{ fontSize: 13 }}>
                  {t("Worker 已部署")}：{activeRelease.version_tag || activeRelease.version_hash}
                </Typography.Text>
              </Tooltip>
            )}
            {canManage && (
              <Button type="primary" icon={<LpToolIcon name="data-export" size={14} />} onClick={() => setUploadModalOpen(true)}>
                {t("上传新包")}
              </Button>
            )}
          </Space>
        }
        items={[
          {
            key: "list",
            label: <>{t("MATLAB 引擎管理")}</>,
            closable: false,
            children: (
              <div className="modo-page-card admin-matlab-list-pane">
                {/* ===== Body Area: Two-column layout ===== */}
                <div ref={containerRef} className="admin-matlab-page-body">
                  {/* Module Sidebar */}
                  {!isMobile && (
                    <div style={{ width: leftPanelWidth, minWidth: 180, maxWidth: 600, flexShrink: 0, display: "flex" }}>
                      <AntCard
                        className="admin-matlab-tree-card"
                        style={{ height: "100%", width: "100%", display: "flex", flexDirection: "column" }}
                        styles={{ body: { flex: 1, padding: 0 } }}
                        actions={canManage ? [
                          <Button
                            type="text"
                            key="add-module"
                            onClick={openCreateModule}
                            style={{ width: "100%", color: "var(--ant-color-primary)" }}
                          >
                            <LpToolIcon name="plus" size={14} /> {t("新建模块")}
                          </Button>,
                        ] : undefined}
                      >
                        {modulesQuery.data && modulesQuery.data.length > 0 && (
                          <div className="admin-matlab-sider-search">
                            <Input
                              className="admin-matlab-search-input"
                              placeholder={t("搜索模块...")}
                              prefix={<LpToolIcon name="search" size={14} />}
                              value={moduleKeywordInput}
                              onChange={(e) => setModuleKeywordInput(e.target.value)}
                              onPressEnter={handleModuleSearch}
                              allowClear
                            />
                          </div>
                        )}
                        {modulesQuery.isLoading ? (
                          skeletonMenu
                        ) : modulesQuery.data && modulesQuery.data.length > 0 ? (
                          <>
                            {moduleKeyword && (
                              <div className="admin-matlab-search-results-count">
                                {`${t("找到")} ${filteredModules.length} ${t("个模块")}`}
                              </div>
                            )}
                            <div className="admin-matlab-sider-menu">
                              {filteredModules.map((item) => (
                                <div
                                  key={item.slug}
                                  className={`admin-matlab-module-item ${effectiveSlug === item.slug ? "admin-matlab-module-item--active" : ""}`}
                                  onClick={() => selectModule(item.slug)}
                                >
                                  <div className="admin-matlab-module-info">
                                    <div className="admin-matlab-module-name">{item.name}</div>
                                    <div className="admin-matlab-module-slug">
                                      {item.worker_queue || DEFAULT_WORKER_QUEUE}
                                    </div>
                                  </div>
                                  <Dropdown
                                    menu={{ items: getModuleMoreMenuItems(item) }}
                                    trigger={["click"]}
                                  >
                                    <span
                                        className="admin-matlab-module-item-more"
                                        role="button"
                                        onMouseDown={(e) => e.stopPropagation()}
                                        onDoubleClick={(e) => e.stopPropagation()}
                                        onClick={(e) => e.stopPropagation()}
                                      >
                                        <LpToolIcon name="more" size={14} />
                                      </span>
                                    </Dropdown>
                                </div>
                              ))}
                            </div>
                          </>
                        ) : (
                          <div className="admin-matlab-sider-empty">
                            <Empty description={t("暂无模块")} image={Empty.PRESENTED_IMAGE_SIMPLE} />
                          </div>
                        )}
                      </AntCard>
                    </div>
                  )}
                  {!isMobile && (
                    <div
                      className="admin-matlab-resize-handle"
                      onMouseDown={handleResizeStart}
                    >
                      <div className="admin-matlab-resize-handle-line" />
                    </div>
                  )}
                  {/* Right Panel: filter + table/card-view */}
                  <div
                    ref={isMobile ? pageCardRef : undefined}
                    className="admin-matlab-main"
                  >
                    <div className="admin-filter-bar">
                      <Form layout="inline">
                        {isMobile && (
                          <Form.Item label={t("模块")} className="admin-filter-keyword-item" style={{ marginBottom: 0 }}>
                            <Select
                              value={effectiveSlug ?? undefined}
                              placeholder={t("请选择模块")}
                              style={{ minWidth: 160 }}
                              options={modules.map((m) => ({ label: m.name, value: m.slug }))}
                              onChange={(value) => selectModule(value ?? null)}
                            />
                          </Form.Item>
                        )}
                        <Form.Item label={t("关键词")} className="admin-filter-keyword-item" style={{ marginBottom: 0 }}>
                          <Input
                            allowClear
                            placeholder={t("版本号 / Hash / 变更日志 / 发布人")}
                            value={keywordInput}
                            onChange={(event) => setKeywordInput(event.target.value)}
                            onPressEnter={handleQuery}
                          />
                        </Form.Item>
                        <Form.Item style={{ marginBottom: 0, marginRight: 8 }}>
                          <Button
                            htmlType="button"
                            icon={<LpToolIcon name="search" size={14} />}
                            onClick={handleQuery}
                            className="admin-search-btn" loading={versionsQuery.isFetching}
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

                    {selectedModule && (
                      <div className="flex flex-wrap items-center gap-2" style={{ padding: "0 2px 8px" }}>
                        <Tag style={{ marginRight: 0 }}>{`${t("同步队列")}：${selectedQueue}`}</Tag>
                        {queueWorkersQuery.isLoading ? (
                          <Typography.Text type="secondary" className="text-xs">
                            {t("正在检查队列 worker…")}
                          </Typography.Text>
                        ) : !queueWorkersQuery.data?.available ? (
                          <Typography.Text type="secondary" className="text-xs">
                            {t("队列状态未知（无法连接 Flower）")}
                          </Typography.Text>
                        ) : selectedQueueWorkers && selectedQueueWorkers.online > 0 ? (
                          <Typography.Text type="success" className="text-xs">
                            {`${selectedQueueWorkers.online} ${t("个在线 worker")}`}
                            {selectedQueueWorkers.workers.length > 0
                              ? `（${selectedQueueWorkers.workers.join("、")}）`
                              : ""}
                          </Typography.Text>
                        ) : (
                          <Typography.Text type="danger" className="text-xs">
                            {`${t("没有在线 worker")}，${t("同步任务会一直排队")}`}
                          </Typography.Text>
                        )}
                      </div>
                    )}

                    {selectedModule && viewMode === "table" ? (
                      <div
                        ref={tableScrollAnchorRef}
                        className="admin-matlab-table-anchor"
                        style={{ "--admin-matlab-table-body-min-height": `${tableScrollY}px` } as React.CSSProperties}
                      >
                        <Table<MatlabVersion>
                          rowKey="version_hash"
                          dataSource={pageVersions}
                          columns={columns}
                          loading={versionsQuery.isFetching}
                          tableLayout="fixed"
                          pagination={modoTablePagination({
                            current: pagination.current,
                            pageSize: pagination.pageSize,
                            total: filteredVersions.length,
                            onChange: (page, pageSize) => {
                              setPagination({ current: page, pageSize });
                            },
                          })}
                          // 各列宽之和 811px：1440 视口下不超过容器可用宽度（约 830px），
                          // 窄屏时由 antd 内部滚动容器横向滚动，避免列被裁切或与固定操作列重叠。
                          scroll={{ x: 811, y: tableScrollY }}
                          locale={{
                            emptyText: (
                              <Empty
                                image={Empty.PRESENTED_IMAGE_SIMPLE}
                                description={t("未找到符合筛选条件的版本。")}
                              />
                            ),
                          }}
                        />
                      </div>
                    ) : selectedModule ? (
                      <div className="admin-matlab-card-view">
                        {pageVersions.length === 0 ? (
                          versionsQuery.isFetching ? (
                            // 无卡片可展示且请求进行中（首载/切换模块/刷新）：整区居中加载指示
                            <div className="admin-matlab-card-view-state">
                              <Spin />
                            </div>
                          ) : (
                            <div className="admin-matlab-card-view-state">
                              <Empty
                                image={Empty.PRESENTED_IMAGE_SIMPLE}
                                description={t("未找到符合筛选条件的版本。")}
                              />
                            </div>
                          )
                        ) : (
                          /* 已有卡片：查询/刷新期间不清空，仅叠加 loading 遮罩，接口返回后再更新数据 */
                          <Spin spinning={versionsQuery.isFetching} className="admin-card-view-spin">
                            <div className="admin-matlab-card-view-content">
                              <Row gutter={[12, 12]}>
                                {pageVersions.map((item) => (
                                  <Col key={item.version_hash} xs={24} sm={24} md={12} lg={8} xl={6}>
                                    {renderVersionCard(item)}
                                  </Col>
                                ))}
                              </Row>
                            </div>
                          </Spin>
                        )}
                        <ModoPagination
                          current={pagination.current}
                          pageSize={pagination.pageSize}
                          total={Math.max(filteredVersions.length, 1)}
                          onChange={(page, pageSize) => {
                            setPagination({ current: page, pageSize });
                          }}
                          style={{ flexShrink: 0, marginTop: "auto" }}
                        />
                      </div>
                    ) : (
                      <div className="admin-matlab-card-view-state">
                        <Empty
                          image={Empty.PRESENTED_IMAGE_SIMPLE}
                          description={
                            modules.length === 0
                              ? t("暂无模块，请先新建模块。")
                              : t("请在左侧选择一个模块查看版本。")
                          }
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

      {canManage && (
        <Modal
          title={editingModule ? `${t("编辑模块")}：${editingModule.name}` : t("新建模块")}
          open={moduleModalOpen}
          onCancel={closeModuleModal}
          onOk={() => saveModule()}
          confirmLoading={saveModuleMutation.isPending}
          okText={editingModule ? t("保存") : t("创建")}
          cancelText={t("取消")}
          destroyOnHidden
          forceRender
          width={760}
        >
          <Form<ModuleFormValues>
            form={form}
            layout="vertical"
            initialValues={DEFAULT_MODULE_FORM_VALUES}
            preserve={false}
          >
            <Form.Item label={t("模块名称")} name="name" rules={[{ required: true, message: t("请输入模块名称") }]}>
              <Input placeholder={t("模块显示名称")} />
            </Form.Item>

            <Form.Item
              label={t("描述")}
              name="description"
              extra={editingModule ? undefined : t("标识（模块唯一键）将由系统根据模块名称自动生成。")}
            >
              <Input.TextArea placeholder={t("模块用途说明")} rows={2} />
            </Form.Item>

            <Form.Item label={t("Worker 部署路径")} name="worker_deploy_path">
              <Input placeholder="/opt/worker/matlab/{module}/" />
            </Form.Item>

            <Form.Item
              label={t("同步队列")}
              name="worker_queue"
              extra={t("同步任务会投递到该队列，必须与挂载该模块部署路径的 worker 一致。")}
            >
              <AutoComplete
                options={queueOptions}
                placeholder={DEFAULT_WORKER_QUEUE}
                allowClear
              />
            </Form.Item>

            <Form.Item label={t("必需文件")} required={false}>
              <Form.List name="required_files">
                {(fields, { add, remove }) => (
                  <div className="flex flex-col gap-2">
                    {fields.map((field, index) => (
                      <div key={field.key} className="flex items-start gap-2">
                        <Form.Item
                          {...field}
                          style={{ marginBottom: 0, flex: 1 }}
                          rules={[{ required: true, message: t("请输入文件名或删除该行") }]}
                        >
                          <Input placeholder={`${t("必需文件")} ${index + 1}`} />
                        </Form.Item>
                        <Button
                          type="text"
                          danger
                          icon={<MinusCircleOutlined />}
                          onClick={() => remove(field.name)}
                          disabled={fields.length <= 1}
                          aria-label={`${t("删除必需文件")} ${index + 1}`}
                        />
                      </div>
                    ))}
                    <Button
                      type="dashed"
                      block
                      icon={<LpToolIcon name="plus" size={14} />}
                      onClick={() => add()}
                    >
                      {t("添加必需文件")}
                    </Button>
                  </div>
                )}
              </Form.List>
            </Form.Item>
          </Form>
        </Modal>
      )}

      {canManage && (
        <Modal
          title={t("上传 MATLAB 引擎")}
          open={uploadModalOpen}
          onCancel={() => {
            setUploadModalOpen(false);
            setFileList([]);
            uploadForm.resetFields();
          }}
          onOk={() => handleUpload()}
          okText={t("上传")}
          cancelText={t("取消")}
          confirmLoading={uploadMutation.isPending}
          destroyOnHidden
          forceRender
        >
          <Form<MatlabUploadPayload>
            form={uploadForm}
            layout="vertical"
            initialValues={DEFAULT_UPLOAD_FORM_VALUES}
            preserve={false}
          >
            <Row gutter={12}>
              <Col xs={24} md={12}>
                <Form.Item
                  label={t("版本号")}
                  name="version_tag"
                  rules={[{ required: true, message: t("请输入版本号") }]}
                >
                  <Input placeholder={t("版本号，如 v1.0.0")} />
                </Form.Item>
              </Col>
              <Col xs={24} md={24}>
                <Form.Item label={t("变更日志")} name="changelog">
                  <Input.TextArea placeholder={t("本次变更说明")} rows={3} />
                </Form.Item>
              </Col>
            </Row>
          </Form>
          <Upload.Dragger
            accept=".zip"
            maxCount={1}
            fileList={fileList}
            beforeUpload={() => false}
            onChange={({ fileList: newFileList }) => setFileList(newFileList)}
          >
            <p className="ant-upload-drag-icon">
              <LpToolIcon name="data-import" size={14} />
            </p>
            <p className="ant-upload-text">{t("点击或拖拽 ZIP 文件到此处")}</p>
            <p className="ant-upload-hint">
              {t("ZIP 包必须包含")} {(selectedModule?.required_files || []).join(", ") || t("必需文件")}，{t("上传成功后即为已发布版本")}
            </p>
            <p className="ant-upload-hint">
              {t("若产物是无后缀的可执行文件（如 main_angle），请把模块的必需文件改成实际文件名。")}
            </p>
          </Upload.Dragger>
        </Modal>
      )}

      <Modal
        title={previewTitle}
        open={previewOpen}
        onCancel={() => setPreviewOpen(false)}
        footer={null}
        width={640}
        destroyOnHidden
      >
        {previewFiles.length === 0 ? (
          <Typography.Text type="secondary">{t("无文件记录")}</Typography.Text>
        ) : (
          <List
            size="small"
            bordered
            dataSource={previewFiles}
            renderItem={(item) => (
              <List.Item>
                <Typography.Text code>{item}</Typography.Text>
              </List.Item>
            )}
          />
        )}
      </Modal>

      <Modal
        title={`${t("模块详情")}：${detailModule?.name ?? ""}`}
        open={detailOpen}
        onCancel={() => setDetailOpen(false)}
        footer={null}
        width={560}
        destroyOnHidden
      >
        {detailModule && (
          <Descriptions column={1} bordered size="small" styles={{ label: { width: 130 } }}>
            <Descriptions.Item label={t("标识")}>
              <Typography.Text code>{detailModule.slug}</Typography.Text>
            </Descriptions.Item>
            <Descriptions.Item label={t("描述")}>{detailModule.description || "-"}</Descriptions.Item>
            <Descriptions.Item label={t("Worker 部署路径")}>
              {detailModule.worker_deploy_path || "-"}
            </Descriptions.Item>
            <Descriptions.Item label={t("同步队列")}>
              <Space size={8} wrap>
                <Typography.Text code>
                  {detailModule.worker_queue || DEFAULT_WORKER_QUEUE}
                </Typography.Text>
                {(() => {
                  const queue = detailModule.worker_queue || DEFAULT_WORKER_QUEUE;
                  const snapshot = (queueWorkersQuery.data?.queues ?? []).find(
                    (item) => item.queue === queue,
                  );
                  if (queueWorkersQuery.isLoading) {
                    return (
                      <Typography.Text type="secondary" className="text-xs">
                        {t("正在检查队列 worker…")}
                      </Typography.Text>
                    );
                  }
                  if (!queueWorkersQuery.data?.available) {
                    return (
                      <Typography.Text type="secondary" className="text-xs">
                        {t("队列状态未知（无法连接 Flower）")}
                      </Typography.Text>
                    );
                  }
                  if (snapshot && snapshot.online > 0) {
                    return (
                      <Typography.Text type="success" className="text-xs">
                        {`${snapshot.online} ${t("个在线 worker")}（${snapshot.workers.join("、")}）`}
                      </Typography.Text>
                    );
                  }
                  return (
                    <Typography.Text type="danger" className="text-xs">
                      {`${t("没有在线 worker")}，${t("同步任务会一直排队")}`}
                    </Typography.Text>
                  );
                })()}
              </Space>
            </Descriptions.Item>
            <Descriptions.Item label={t("必需文件")}>
              {detailModule.required_files && detailModule.required_files.length > 0 ? (
                <Space size={[4, 4]} wrap>
                  {detailModule.required_files.map((file) => (
                    <Tag key={file} style={{ marginRight: 0 }}>{file}</Tag>
                  ))}
                </Space>
              ) : (
                "-"
              )}
            </Descriptions.Item>
            <Descriptions.Item label={t("创建时间")}>{formatDateTime(detailModule.created_at)}</Descriptions.Item>
            <Descriptions.Item label={t("更新时间")}>{formatDateTime(detailModule.updated_at)}</Descriptions.Item>
          </Descriptions>
        )}
      </Modal>
    </div>
  );
}
