"use client";

import { LpToolIcon } from "@/lib/lp-tool-icons";

import { useMutation, useQuery, useQueryClient, useQueries } from "@tanstack/react-query";
import { vmOptIcon } from "@/components/view-mode-option";
import {
  Alert,
  App,
  Button,
  Empty,
  Form,
  Input,
  Modal,
  Progress,
  Segmented,
  Select,
  Space,
  Spin,
  Table,
  Tree,
  Tooltip,
  Typography,
  Upload,
} from "antd";
import {
  ApartmentOutlined,
  FolderFilled,
} from "@ant-design/icons";
import type { ColumnsType } from "antd/es/table";
import type { DataNode } from "antd/es/tree";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";

import { useI18n } from "@/lib/i18n";
import { Card as ThemeCard } from "@/components/ui-antd";
import { ModoTabs } from "@/components/biz/modo-tabs";
import { ModoPagination, modoTablePagination } from "@/components/biz/modo-pagination";
import { ModoActionGroup } from "@/components/biz/modo-action-group";
import { AdminPageLoading } from "@/components/admin-page-loading";
import { AtpModelCardList } from "@/components/atp-models/atp-model-card-list";
import { AtpModelDetailTab } from "@/components/atp-models/atp-model-detail-tab";
import { AtpModelOverviewTab } from "@/components/atp-models/atp-model-overview-tab";
import { useAuth } from "@/components/auth-provider";
import { useAssistantPageContext } from "@/components/assistant/assistant-context";
import { useToastFeedback } from "@/hooks/use-toast-feedback";
import { useMobileDetection } from "@/hooks/use-mobile-detection";
import { ApiError, getApiBaseUrl, readApiError } from "@/lib/api";
import { publishStateMeta, resolvePublishState } from "@/lib/atp-model-state";
import type {
  AtpAssetListResponse,
  AtpAssetPublishState,
  AtpAssetSummary,
  AtpModelCardListResponse,
  AtpTagOptionsResponse,
  DimensionTypeTreeItem,
  TempUploadResponse,
} from "@/types/auth";
import type { DimensionItemListResponse } from "@/types/dimension";

/** 标签上限（2026-11-10）：与后端 schemas/atp_asset.py 的 MAX_TAGS 保持一致 */
const MAX_TAGS = 8;

// 电压等级是带单位的数字（35kV / 330kV / 1000kV），字典序会把 35 排到 330 之后、
// 1000 排到最前。按前导数值升序，其余维度仍用中文拼音序。
function compareDimensionLabel(left: string, right: string): number {
  const leftNumber = Number.parseInt(left, 10);
  const rightNumber = Number.parseInt(right, 10);
  if (Number.isFinite(leftNumber) && Number.isFinite(rightNumber) && leftNumber !== rightNumber) {
    return leftNumber - rightNumber;
  }
  return left.localeCompare(right, "zh-CN");
}

function sortTreeNodesByLabel<T extends { label: string }>(items: T[]): T[] {
  return [...items].sort((left, right) => compareDimensionLabel(left.label, right.label));
}

type AssetFormValues = {
  voltage_level: string;
  tower_type: string;
  scene_type: string;
  arrester_config: string;
  description: string;
  /** 标签（2026-11-10）：新建时即可配置，发布时不再重复填 */
  tags?: string[];
  files: File[];
};

/**
 * 编辑表单（2026-11-10 收敛）：只保留描述 + 标签。
 * 名称/维度/版本/存储路径等属于资产身份与分层定位，改了会让历史任务与 ATP 目录对不上，
 * 因此不在编辑里开放；需要调整请重新上传或走版本发布。
 */
type AssetEditFormValues = {
  description?: string;
  /** 标签（2026-11-10）：编辑里也能维护，不必为了改标签先下线再发布 */
  tags?: string[];
};

/** 发布弹窗表单（2026-11-10）：只填版本描述；标签改到新建/编辑模型时维护 */
type PublishFormValues = {
  release_notes?: string;
  /** 发布后是否同时切换为生效版本（2026-11-10 版本切换），默认勾选 */
  set_active?: boolean;
};

const EMPTY_FORM: AssetFormValues = {
  voltage_level: "",
  tower_type: "",
  scene_type: "",
  arrester_config: "",
  description: "",
  tags: [],
  files: [],
};

function getUploadRelativePath(file: File): string {
  const candidate = file as File & { webkitRelativePath?: string };
  return candidate.webkitRelativePath || file.name;
}

function formatDateTime(value: string | null | undefined): string {
  if (!value) {
    return "-";
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function generateName(values: AssetFormValues): string {
  const parts = [
    values.voltage_level,
    values.tower_type,
    values.scene_type,
    values.arrester_config,
  ].filter(Boolean);
  return parts.join("-");
}

function generateCode(): string {
  return `atp-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
}

/**
 * 版本号已从新建表单移除（2026-11-03）：按同维度组合内已有版本取下一个 vN。
 * 前端先算一遍是为了兼容尚未升级的后端（后端也有同样的自动递增兜底），
 * 避免同组合第二次上传直接撞「存储路径冲突」。
 */
function nextVersion(existingVersions: (string | null | undefined)[]): string {
  const existing = new Set(existingVersions.filter((v): v is string => Boolean(v && v.trim())));
  const numbers = Array.from(existing)
    .map((version) => /^v(\d+)$/i.exec(version.trim()))
    .filter((match): match is RegExpExecArray => Boolean(match))
    .map((match) => Number(match[1]));
  let candidate = `v${(numbers.length > 0 ? Math.max(...numbers) : 0) + 1}`;
  while (existing.has(candidate)) {
    numbers.push(Number(candidate.slice(1)));
    candidate = `v${Math.max(...numbers) + 1}`;
  }
  return candidate;
}

// ATP 页面字段名 → 维度管理类型 code 的映射
// 注意：scene_type 的类型 code 为 scenario，arrester_config 的类型 code 为 arrester_combination
const ATP_DIMENSION_FIELD_TO_TYPE_CODE: Record<string, string> = {
  voltage_level: "voltage_level",
  tower_type: "tower_type",
  scene_type: "scenario",
  arrester_config: "arrester_combination",
};

const ATP_DIMENSION_FIELDS = ["voltage_level", "tower_type", "scene_type", "arrester_config"] as const;
type AtpDimensionField = (typeof ATP_DIMENSION_FIELDS)[number];

// 发布状态过滤（2026-11-10）：undefined = 全部；其余走服务端 publish_state 参数。
// 电压等级/塔形过滤统一由左侧维度树承担，右侧过滤栏不再重复放这两项。
type PublishStatusFilter = AtpAssetPublishState;

function flattenTypeNodes(types: DimensionTypeTreeItem[]): DimensionTypeTreeItem[] {
  return types.flatMap((t) => [t, ...flattenTypeNodes(t.children)]);
}

function findDimensionTypeByCode(types: DimensionTypeTreeItem[], code: string): DimensionTypeTreeItem | undefined {
  return flattenTypeNodes(types).find((t) => t.code === code);
}

const ATP_TABLE_MIN_SCROLL_Y = 180;
const ATP_TABLE_ESTIMATED_HEADER_HEIGHT = 56;
const ATP_TABLE_ESTIMATED_PAGINATION_HEIGHT = 64;
const ATP_TABLE_BOTTOM_GAP = 8;

// 空列表固定引用：避免 `?? []` 每次 render 生成新数组导致 useMemo 依赖抖动
const EMPTY_ASSET_ITEMS: AtpAssetSummary[] = [];

// ===== 左侧维度树：电压等级 → 杆塔类型 → 雷击方式(场景) → 避雷器组合 =====
const ATP_TREE_LEVELS = [
  { field: "voltage_level", prefix: "vl" },
  { field: "tower_type", prefix: "tw" },
  { field: "scene_type", prefix: "sc" },
  { field: "arrester_config", prefix: "ar" },
] as const satisfies ReadonlyArray<{ field: AtpDimensionField; prefix: string }>;

type AtpTreePathFilter = Partial<Record<AtpDimensionField, string>>;

// 树 key（如 "vl:220kV|tw:猫头塔|sc:平原|ar:A"）→ 维度过滤条件
function parseAtpTreeKey(key: string): AtpTreePathFilter | null {
  if (!key || key === "all") return null;
  const filter: AtpTreePathFilter = {};
  for (const segment of key.split("|")) {
    const separatorIndex = segment.indexOf(":");
    if (separatorIndex <= 0) return null;
    const prefix = segment.slice(0, separatorIndex);
    const code = segment.slice(separatorIndex + 1);
    const level = ATP_TREE_LEVELS.find((item) => item.prefix === prefix);
    if (!level || !code) return null;
    filter[level.field] = code;
  }
  return Object.keys(filter).length > 0 ? filter : null;
}

export default function AtpModelsPage() {
  const { t } = useI18n();
  const { user, initializing, fetchWithAuth, hasPermission, getAccessToken } = useAuth();
  const queryClient = useQueryClient();
  const [form] = Form.useForm<AssetFormValues>();
  const [editForm] = Form.useForm<AssetEditFormValues>();
  const [publishForm] = Form.useForm<PublishFormValues>();

  const [keywordInput, setKeywordInput] = useState("");
  const [searchKeyword, setSearchKeyword] = useState("");
  // 发布状态过滤：undefined = 全部（allowClear 清除后即回到全部）
  const [publishStatusFilter, setPublishStatusFilter] = useState<PublishStatusFilter | undefined>(undefined);
  // 标签过滤（2026-11-16）：多选 OR，空数组 = 不过滤；候选项来自 /atp/models/tags
  const [tagFilter, setTagFilter] = useState<string[]>([]);
  const [modalOpen, setModalOpen] = useState(false);
  const [editingAsset, setEditingAsset] = useState<AtpAssetSummary | null>(null);
  const [editModalOpen, setEditModalOpen] = useState(false);
  // 发布确认弹窗（2026-11-10）：发布前可填写版本描述
  const [publishTarget, setPublishTarget] = useState<AtpAssetSummary | null>(null);
  const [fileList, setFileList] = useState<File[]>([]);
  // 上传文件清单默认折叠，避免几十个 pch 把弹窗撑长
  const [fileListExpanded, setFileListExpanded] = useState(false);
  const [tempFileId, setTempFileId] = useState<string | null>(null);
  const [uploadProgress, setUploadProgress] = useState(0);
  // 上传/预检失败的提示不再塞进表单或上传区域，统一走右上角消息气泡
  const { message } = App.useApp();

  const isMobile = useMobileDetection();
  // 视图模式：默认卡片视图；用户手动切换后以手动选择为准（参考菜单管理页）
  const [viewModeOverride, setViewModeOverride] = useState<"card" | "list" | null>(null);
  const viewMode = viewModeOverride ?? "card";
  const [pagination, setPagination] = useState({ current: 1, pageSize: 20 });
  // 左侧维度树：选中树节点 key（"all" 表示全部），配合 treeFilterKeyword 搜索
  const [selectedTreeKey, setSelectedTreeKey] = useState<string>("all");
  const [treeFilterKeyword, setTreeFilterKeyword] = useState("");
  // 左侧面板宽度（可拖动，参考菜单管理页）
  const [leftPanelWidth, setLeftPanelWidth] = useState(240);
  const containerRef = useRef<HTMLDivElement>(null);
  const isResizing = useRef(false);
  const [detailTabs, setDetailTabs] = useState<{ key: string; label: React.ReactNode; assetId: string }[]>([]);
  const [activeTabKey, setActiveTabKey] = useState<string>("list");
  // 模型总览：不在初始 Tab 中出现，点按钮才打开（同详情/测试 Tab 的动态选项卡）
  const [overviewTabs, setOverviewTabs] = useState<{ key: string; label: React.ReactNode }[]>([]);
  const tableScrollAnchorRef = useRef<HTMLDivElement | null>(null);
  const [tableScrollY, setTableScrollY] = useState(ATP_TABLE_MIN_SCROLL_Y);
  const [error, setError] = useState<ApiError | null>(null);
  // 预检报告类长错误（多行文本）不适合走右上角 toast 气泡——放弹窗内完整展示
  const [modalError, setModalError] = useState<string | null>(null);
  const [success, setSuccess] = useState("");

  const canRead = hasPermission("atp.read") || hasPermission("atp.run") || hasPermission("atp.manage");
  const canManage = hasPermission("atp.manage");
  const { current: paginationCurrent, pageSize: paginationPageSize } = pagination;

  // 表格数据源 = 服务端分页 + 服务端过滤（见下方 assetsQuery，需在 activeFilter 之后定义）。
  // 不再全量拉资产到浏览器：分页 / 搜索 / 维度过滤任一变化 → queryKey 变化自动重新请求当前页。

  // 左侧面板拖动（参考菜单管理页）
  const handleResizeStart = useCallback((e: ReactMouseEvent) => {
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

  const createAssetMutation = useMutation({
    mutationFn: async (values: AssetFormValues) => {
      if (values.files.length === 0) {
        throw new Error(t("请先选择模型文件"));
      }
      if (!tempFileId) {
        throw new Error(t("模型文件尚未上传完成，请等待上传完成后再创建模型"));
      }

      // 版本号自动生成：查同维度组合已有版本，取下一个 vN
      const versionQuery = new URLSearchParams({ limit: "200", offset: "0" });
      if (values.voltage_level.trim()) versionQuery.set("voltage_level", values.voltage_level.trim());
      if (values.tower_type.trim()) versionQuery.set("tower_type", values.tower_type.trim());
      if (values.scene_type.trim()) versionQuery.set("scene_type", values.scene_type.trim());
      if (values.arrester_config.trim()) versionQuery.set("arrester_config", values.arrester_config.trim());
      let version = "v1";
      try {
        const versionResponse = await fetchWithAuth(`/api/v1/atp/assets?${versionQuery.toString()}`);
        if (versionResponse.ok) {
          const versionPayload = (await versionResponse.json()) as AtpAssetListResponse;
          version = nextVersion((versionPayload.items ?? []).map((item) => item.version));
        }
      } catch {
        // 查询失败不阻塞创建：后端会按同组合再兜一次自动递增
      }

      const payload = {
        code: generateCode(),
        name: generateName(values),
        description: values.description.trim() || "",
        version,
        is_active: false,
        voltage_level: values.voltage_level.trim() || null,
        tower_type: values.tower_type.trim() || null,
        scene_type: values.scene_type.trim() || null,
        arrester_config: values.arrester_config.trim() || null,
        // 标签（2026-11-10）：新建时配置，随资产入库；不填即无标签
        tags: values.tags ?? [],
      };

      const response = await fetchWithAuth("/api/v1/atp/assets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        throw new Error(await readApiError(response));
      }

      const createdAsset = await response.json();

      if (tempFileId) {
        const formData = new FormData();
        formData.append("temp_file_id", tempFileId);

        const uploadResponse = await fetchWithAuth(
          `/api/v1/atp/assets/${createdAsset.id}/files`,
          {
            method: "POST",
            body: formData,
          }
        );

        if (!uploadResponse.ok) {
          throw new Error(await readApiError(uploadResponse));
        }
      }

      return createdAsset;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["atp-assets"] });
      setSuccess(t("模型已创建并上传文件"));
      setError(null);
      setModalOpen(false);
      setFileList([]);
      setTempFileId(null);
      setUploadProgress(0);
      setFileListExpanded(false);
      form.resetFields();
    },
    onError: (candidate) => {
      setSuccess("");
      // 2026-11-04：新建失败（含上传预检多行报告）统一走右上角消息提示，
      // 不再在表单顶部插 Alert —— 弹窗内布局保持稳定，报告换行由 message 样式承载。
      const detail = candidate instanceof Error ? candidate.message : t("创建模型失败");
      setError(new ApiError(detail));
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async (assetId: string) => {
      const response = await fetchWithAuth(`/api/v1/atp/assets/${assetId}`, { method: "DELETE" });
      if (!response.ok) {
        throw new Error(await readApiError(response));
      }
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["atp-assets"] });
      setSuccess(t("模型已删除"));
      setError(null);
    },
    onError: (candidate) => {
      setSuccess("");
      setError(new ApiError(candidate instanceof Error ? candidate.message : t("删除模型失败")));
    },
  });

  // 发布 / 下线版本（2026-11-05）：发布后参与仿真定位；下线保留数据但不可被仿真选用。
  // 「生效/失效」概念已随发布上线取消——发布即生效，下线即退出仿真定位。
  // 2026-11-10：发布只填版本描述；标签改到新建/编辑模型时维护，
  // 发布接口不传 tags 字段＝保留原标签，避免发布动作把已有标签覆盖清空。
  const publishMutation = useMutation({
    mutationFn: async ({
      assetId,
      releaseNotes,
      setActive,
    }: {
      assetId: string;
      releaseNotes?: string | null;
      setActive?: boolean;
    }) => {
      const response = await fetchWithAuth(`/api/v1/atp/assets/${assetId}/publish`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // set_active：发布即切换生效版本（2026-11-10 版本切换）。不传 = 保持现状。
        body: JSON.stringify({ release_notes: releaseNotes?.trim() || null, set_active: setActive ?? null }),
      });
      if (!response.ok) {
        throw new Error(await readApiError(response));
      }
      return (await response.json()) as AtpAssetSummary;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["atp-assets"] });
      setPublishTarget(null);
      setSuccess(t("版本已发布"));
      setError(null);
    },
    onError: (candidate) => {
      setSuccess("");
      setError(new ApiError(candidate instanceof Error ? candidate.message : t("发布失败")));
    },
  });

  const unpublishMutation = useMutation({
    mutationFn: async (assetId: string) => {
      const response = await fetchWithAuth(`/api/v1/atp/assets/${assetId}/unpublish`, { method: "POST" });
      if (!response.ok) {
        throw new Error(await readApiError(response));
      }
      return (await response.json()) as AtpAssetSummary;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["atp-assets"] });
      setSuccess(t("版本已下线"));
      setError(null);
    },
    onError: (candidate) => {
      setSuccess("");
      setError(new ApiError(candidate instanceof Error ? candidate.message : t("下线失败")));
    },
  });

  const updateAssetMutation = useMutation({
    mutationFn: async (values: AssetEditFormValues) => {
      if (!editingAsset) {
        throw new Error(t("未选择要编辑的模型"));
      }
      // 2026-11-10：编辑只开放描述与标签，其余字段不提交（PATCH 缺省即不改）
      // 描述传空串而不是 null —— 后端对 null 视为「不修改」，空串才能真正清空
      const payload = {
        description: (values.description ?? "").trim(),
        // 标签：整组覆盖，空数组即清空
        tags: values.tags ?? [],
      };
      const response = await fetchWithAuth(`/api/v1/atp/assets/${editingAsset.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        throw new Error(await readApiError(response));
      }
      return (await response.json()) as AtpAssetSummary;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["atp-assets"] });
      setSuccess(t("模型信息已更新"));
      setError(null);
      setEditModalOpen(false);
      setEditingAsset(null);
      editForm.resetFields();
    },
    onError: (candidate) => {
      setSuccess("");
      const detail = candidate instanceof Error ? candidate.message : t("更新模型失败");
      if (detail.includes("\n")) {
        setModalError(detail);
      } else {
        setError(new ApiError(detail));
      }
    },
  });

  // 上传阶段的失败提示（含多行预检报告）统一用消息气泡弹出，读不完时自动延长停留
  const notifyUploadError = useCallback(
    (detail: string) => {
      const duration = detail.length > 120 ? 9 : detail.length > 40 ? 5 : 3;
      message.error(detail, duration);
    },
    [message],
  );

  const handleTempUpload = useCallback(
    async (files: File[]) => {
      if (files.length === 0) {
        setTempFileId(null);
        setUploadProgress(0);
        return;
      }
      setTempFileId(null);
      setUploadProgress(0);

      let zipBlob: Blob;
      try {
        const JSZip = (await import("jszip")).default;
        const zip = new JSZip();
        // 计算所有文件的公共目录前缀（webkitRelativePath 第一段），剥掉它，
        // 使 ZIP 根直接是模型文件（work.atp + lib/dat），与资产分层目录
        // /atp-assets/<电压>/<塔型>/<场景>/<避雷器组合> 对齐。
        const fullPaths = files.map((file) => getUploadRelativePath(file));
        let prefixDepth = 0;
        if (fullPaths.length > 0) {
          const firstSegments = fullPaths[0].split('/').filter(Boolean);
          while (
            prefixDepth < firstSegments.length - 1 &&
            fullPaths.every((path) => path.split('/').filter(Boolean)[prefixDepth] === firstSegments[prefixDepth])
          ) {
            prefixDepth += 1;
          }
        }
        for (const file of files) {
          const pathParts = getUploadRelativePath(file).split('/').filter(Boolean);
          const strippedPath = pathParts.slice(prefixDepth).join('/');
          if (strippedPath) {
            zip.file(strippedPath, file);
          }
        }
        zipBlob = await zip.generateAsync({ type: "blob" });
      } catch {
        notifyUploadError(t("模型文件打包失败，请重新选择文件夹"));
        return;
      }

      const xhr = new XMLHttpRequest();
      xhr.open("POST", `${getApiBaseUrl()}/api/v1/uploads/temp`);
      xhr.withCredentials = true;
      const token = getAccessToken();
      if (token) {
        xhr.setRequestHeader("Authorization", `Bearer ${token}`);
      }
      xhr.upload.onprogress = (event: ProgressEvent<EventTarget>) => {
        if (!event.lengthComputable || event.total <= 0) {
          return;
        }
        const percent = Math.min(99, Math.max(0, Math.round((event.loaded / event.total) * 100)));
        setUploadProgress(percent);
      };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          setUploadProgress(100);
          try {
            const payload = JSON.parse(xhr.responseText) as TempUploadResponse;
            setTempFileId(payload.temp_file_id);
          } catch {
            notifyUploadError(t("上传成功但响应解析失败，请重新选择文件夹"));
          }
          return;
        }
        let errorText = `HTTP ${xhr.status}`;
        try {
          const parsed = JSON.parse(xhr.responseText) as { detail?: string };
          if (parsed?.detail?.trim()) errorText = parsed.detail;
        } catch {
          // 忽略非 JSON 响应
        }
        notifyUploadError(errorText);
      };
      xhr.onerror = () => notifyUploadError(t("网络异常，上传失败"));
      xhr.onabort = () => notifyUploadError(t("上传已取消"));

      const formData = new FormData();
      formData.append("file", zipBlob, "model.zip");
      xhr.send(formData);
    },
    [getAccessToken, notifyUploadError],
  );

  useEffect(() => {
    if (fileList.length === 0) {
      setTempFileId(null);
      setUploadProgress(0);
      return;
    }
    const timer = window.setTimeout(() => {
      void handleTempUpload(fileList);
    }, 200);
    return () => window.clearTimeout(timer);
  }, [fileList, handleTempUpload]);

  const openCreateModal = useCallback(() => {
    setError(null);
    setSuccess("");
    setModalError(null);
    setFileList([]);
    setTempFileId(null);
    setUploadProgress(0);
    form.setFieldsValue(EMPTY_FORM);
    setModalOpen(true);
  }, [form]);

  const openEditModal = useCallback((asset: AtpAssetSummary) => {
    setError(null);
    setSuccess("");
    setModalError(null);
    setEditingAsset(asset);
    editForm.setFieldsValue({
      description: asset.description ?? "",
      tags: asset.tags ?? [],
    });
    setEditModalOpen(true);
  }, [editForm]);

  const closeEditModal = () => {
    if (updateAssetMutation.isPending) return;
    setEditModalOpen(false);
    setModalError(null);
    setEditingAsset(null);
    editForm.resetFields();
  };

  const closeModal = () => {
    if (createAssetMutation.isPending) return;
    setModalOpen(false);
    setModalError(null);
    setFileList([]);
    setFileListExpanded(false);
    setTempFileId(null);
    setUploadProgress(0);
    form.resetFields();
  };

  const handleSearch = useCallback(() => {
    // 服务端过滤：提交关键词回到第 1 页，queryKey 变化自动重新请求
    setSearchKeyword(keywordInput);
    setPagination((previous) => ({ ...previous, current: 1 }));
  }, [keywordInput]);

  const handleTreeSelect = useCallback((keys: React.Key[]) => {
    setSelectedTreeKey(keys.length > 0 ? String(keys[0]) : "all");
    setPagination((previous) => ({ ...previous, current: 1 }));
  }, []);

  // 发布状态过滤即时生效：Select 变更（含清除）即应用并重置分页
  const handlePublishStatusFilterChange = useCallback((value: PublishStatusFilter | undefined) => {
    setPublishStatusFilter(value);
    setPagination((previous) => ({ ...previous, current: 1 }));
  }, []);

  // 标签过滤即时生效（多选 OR）：变更即应用并重置分页到第 1 页，与发布状态过滤一致。
  // allowClear 清空时 antd 可能回传 undefined，统一收敛为 []（与页面既有 Select 口径一致）。
  const handleTagFilterChange = useCallback((value: string[]) => {
    setTagFilter(Array.isArray(value) ? value : []);
    setPagination((previous) => ({ ...previous, current: 1 }));
  }, []);

  // ===== 左侧维度树（后台接口懒加载：点击展开才请求下一层） =====
  // 数据源：GET /api/v1/atp/assets/tree/children?path=<父路径>，path 空 = 第一层；
  // 搜索（treeFilterKeyword 非空）时带 keyword 返回过滤嵌套树并全展开。
  const isTreeSearching = treeFilterKeyword.trim().length > 0;
  const [expandedTreeKeys, setExpandedTreeKeys] = useState<React.Key[]>([]);

  // 维度树子节点定义（后端返回结构）
  interface TreeChildNode {
    key: string;
    code: string;
    label: string;
    count: number;
    has_children: boolean;
    children?: TreeChildNode[];
  }

  const treeChildToDataNode = (item: TreeChildNode): DataNode => ({
    key: item.key,
    title: (
      <span className="admin-atp-models-tree-node">
        <FolderFilled className="admin-atp-models-tree-node-icon" />
        <span className="admin-atp-models-tree-node-title">{item.label}</span>
        <span className="admin-atp-models-tree-node-count">{item.count}</span>
      </span>
    ),
    ...(item.has_children || (item.children?.length ?? 0) > 0 ? {} : { isLeaf: true }),
    ...(item.children?.length ? { children: item.children.map(treeChildToDataNode) } : {}),
  });

  // 第一层（电压等级）：进入页面即拉取
  // 同时返回各电压分类计数之和，供「全部模型」节点使用（与右侧列表 total 同口径）
  const rootTreeQuery = useQuery({
    queryKey: ["atp-assets-tree", "root"],
    enabled: Boolean(user && canRead && !isTreeSearching),
    queryFn: async () => {
      const response = await fetchWithAuth("/api/v1/atp/assets/tree/children");
      if (!response.ok) throw new Error(await readApiError(response));
      const payload = (await response.json()) as { items: TreeChildNode[] };
      return {
        nodes: sortTreeNodesByLabel(payload.items).map(treeChildToDataNode),
        total: payload.items.reduce((sum, item) => sum + (item.count || 0), 0),
      };
    },
  });

  // 搜索模式：返回过滤后的嵌套树
  const searchTreeQuery = useQuery({
    queryKey: ["atp-assets-tree", "search", treeFilterKeyword.trim()],
    enabled: Boolean(user && canRead && isTreeSearching),
    queryFn: async () => {
      const params = new URLSearchParams({ keyword: treeFilterKeyword.trim() });
      const response = await fetchWithAuth(`/api/v1/atp/assets/tree/children?${params.toString()}`);
      if (!response.ok) throw new Error(await readApiError(response));
      const payload = (await response.json()) as { items: TreeChildNode[] };
      return sortTreeNodesByLabel(payload.items).map(treeChildToDataNode);
    },
  });

  async function awaitResponseError(response: Response): Promise<string> {
    try {
      return await readApiError(response);
    } catch {
      return `${t("请求失败")}（${response.status}）`;
    }
  }

  // 已通过 loadData 注入过子节点的缓存：key → 子节点（DataNode[]）
  const [loadedTreeChildren, setLoadedTreeChildren] = useState<Record<string, DataNode[]>>({});
  // 加载中/已加载去重：避免 antd loadData + 受控 expandedKeys + StrictMode 触发同 key 重复请求
  const treeLoadInFlightRef = useRef<Set<string>>(new Set());

  // antd loadData：点击展开节点时向后端请求该路径的下一层子节点（同 key 去重）
  const onLoadTreeData = useCallback(
    async (node: { key: React.Key }): Promise<void> => {
      const key = String(node.key);
      // 已加载过（缓存里有子节点）：不重复请求
      if (loadedTreeChildren[key] !== undefined) return;
      // 并发去重：同 key 请求在途时跳过（antd loadData + StrictMode 可能双触发）
      if (treeLoadInFlightRef.current.has(key)) return;
      treeLoadInFlightRef.current.add(key);
      const params = new URLSearchParams({ path: key });
      try {
        const response = await fetchWithAuth(`/api/v1/atp/assets/tree/children?${params.toString()}`);
        if (!response.ok) throw new Error(await awaitResponseError(response));
        const payload = (await response.json()) as { items: TreeChildNode[] };
        const children = sortTreeNodesByLabel(payload.items).map(treeChildToDataNode);
        setLoadedTreeChildren((previous) => ({ ...previous, [key]: children }));
      } catch {
        // 静默失败：保持折叠，下次点击重试
      } finally {
        treeLoadInFlightRef.current.delete(key);
      }
    },
    [fetchWithAuth, loadedTreeChildren],
  );

  const treeData = useMemo(() => {
    if (isTreeSearching) {
      // 搜索模式：后端返回过滤后的嵌套树
      return searchTreeQuery.data ?? [];
    }
    // 懒加载模式：第一层（来自接口）+ 已注入的子节点
    const injectLoaded = (dataNode: DataNode): DataNode => {
      const loaded = loadedTreeChildren[String(dataNode.key)];
      if (loaded && loaded.length > 0) {
        return { ...dataNode, children: loaded.map(injectLoaded) };
      }
      return dataNode;
    };
    return (rootTreeQuery.data?.nodes ?? []).map(injectLoaded);
  }, [isTreeSearching, searchTreeQuery.data, rootTreeQuery.data, loadedTreeChildren]);

  // 搜索态：自动全展开匹配路径；退出搜索：恢复默认折叠（懒加载首层）
  useEffect(() => {
    if (!isTreeSearching) {
      setExpandedTreeKeys([]);
      return;
    }
    const collectExpandable = (nodes: DataNode[], acc: React.Key[]): React.Key[] => {
      for (const node of nodes) {
        if (node.children && node.children.length > 0) {
          acc.push(node.key);
          collectExpandable(node.children, acc);
        }
      }
      return acc;
    };
    setExpandedTreeKeys(collectExpandable(searchTreeQuery.data ?? [], []));
  }, [isTreeSearching, searchTreeQuery.data]);

  const handleTreeExpand = useCallback((keys: React.Key[]) => {
    setExpandedTreeKeys(keys);
  }, []);

  const activeFilter = useMemo(() => parseAtpTreeKey(selectedTreeKey), [selectedTreeKey]);

  // 表格数据源：服务端分页 + 服务端过滤（keyword → keyword 参数；树选择 → 4 个维度参数）。
  // 不再全量拉资产到浏览器：分页 / 搜索 / 维度过滤任一变化 → queryKey 变化自动重新请求当前页。
  const assetsQuery = useQuery({
    queryKey: [
      "atp-assets",
      {
        current: paginationCurrent,
        pageSize: paginationPageSize,
        keyword: searchKeyword.trim(),
        filter: activeFilter ?? null,
        publishStatus: publishStatusFilter ?? null,
        tags: tagFilter,
      },
    ],
    enabled: Boolean(user && canRead),
    queryFn: async () => {
      const params = new URLSearchParams();
      params.set("limit", String(paginationPageSize));
      params.set("offset", String((paginationCurrent - 1) * paginationPageSize));
      if (searchKeyword.trim()) params.set("keyword", searchKeyword.trim());
      if (publishStatusFilter) {
        params.set("publish_state", publishStatusFilter);
      }
      // 标签多选：重复传同名参数（tags=a&tags=b），后端按 OR 命中任一标签
      tagFilter.forEach((tag) => params.append("tags", tag));
      if (activeFilter) {
        if (activeFilter.voltage_level) params.set("voltage_level", activeFilter.voltage_level);
        if (activeFilter.tower_type) params.set("tower_type", activeFilter.tower_type);
        if (activeFilter.scene_type) params.set("scene_type", activeFilter.scene_type);
        if (activeFilter.arrester_config) params.set("arrester_config", activeFilter.arrester_config);
      }
      // 决策 1：列表/卡片按「模型」聚合（一模型一卡，卡片数 1429 → 781）。
      // 详情页版本历史/对比/发布/下线/激活仍走 /assets 与版本接口（口径不变）。
      const response = await fetchWithAuth(`/api/v1/atp/models?${params.toString()}`);
      if (!response.ok) {
        throw new Error(await readApiError(response));
      }
      return (await response.json()) as AtpModelCardListResponse;
    },
    placeholderData: (previousData) => previousData,
    // 异步分析（2026-11-03）：上传/重判后后台任务在读 OSS 重判形态 + 扫槽位
    // （单资产 1~3 秒），有 pending/running 时每 2 秒刷一次，出终态自动停。
    refetchInterval: (query) => {
      const items = (query.state.data as AtpModelCardListResponse | undefined)?.items ?? [];
      const busy = items.some(
        (item) => item.analysis_status === "pending" || item.analysis_status === "running",
      );
      return busy ? 2000 : false;
    },
  });

  // 全库资产总数：树「全部」节点计数（一次轻量请求只取 total）
  const totalQuery = useQuery({
    queryKey: ["atp-assets", "total"],
    enabled: Boolean(user && canRead),
    queryFn: async () => {
      // 决策 1：总数按模型口径（781），与卡片/列表一致
      const response = await fetchWithAuth("/api/v1/atp/models?limit=1");
      if (!response.ok) {
        throw new Error(await readApiError(response));
      }
      const payload = (await response.json()) as AtpModelCardListResponse;
      return payload.total;
    },
  });

  // 「全部模型」计数 = 各电压分类节点计数之和（后端树与 /models 同为「一模型一条」口径）。
  // 直接取树已加载的数据，避免单独 total 请求失败时该节点恒显示 0。
  const allModelsCount = useMemo(() => {
    const treeTotal = rootTreeQuery.data?.total ?? 0;
    return treeTotal > 0 ? treeTotal : (totalQuery.data ?? 0);
  }, [rootTreeQuery.data, totalQuery.data]);

  // 标签候选（2026-11-16）：从现有 tags_json 去重聚合，供「标签」多选下拉。
  // 无独立标签字典，未使用过的标签不会出现；发布/编辑改动标签后随列表一起失效重拉。
  const tagOptionsQuery = useQuery({
    queryKey: ["atp-assets", "tag-options"],
    enabled: Boolean(user && canRead),
    queryFn: async () => {
      const response = await fetchWithAuth("/api/v1/atp/models/tags");
      if (!response.ok) {
        throw new Error(await readApiError(response));
      }
      const payload = (await response.json()) as AtpTagOptionsResponse;
      return payload.items;
    },
  });
  const tagOptions = useMemo(
    () => tagOptionsQuery.data ?? [],
    [tagOptionsQuery.data],
  );

  const assetItems = useMemo(
    () => assetsQuery.data?.items ?? EMPTY_ASSET_ITEMS,
    [assetsQuery.data],
  );
  const assetTotal = assetsQuery.data?.total ?? 0;

  // 选中电压等级节点（或更深节点）时，当前分组内电压等级一致，卡片不再重复印这一维度，
  // 只展示塔型/场景/避雷器等组内差异字段；选中「全部模型」时仍保留电压等级。
  const hideVoltageInCard = parseAtpTreeKey(selectedTreeKey)?.voltage_level != null;

  // ===== 维度管理数据源（替代硬编码 DEFAULT_* 常量）=====
  // 卡片/表格的维度中文名已由后台一次性转换好随资产数据下发（serialize_asset 的
  // voltage_level_label 等字段），页面展示不再依赖这里的字典请求。
  // 维度项查询只服务于「新建/编辑」弹窗的 Select 选项，弹窗打开时才发起，
  // 避免页面加载就多打 1+4 次字典接口（types/tree + 每类型一次 dimensions）。
  // 1. 获取维度类型树（types/tree），解析出四个类型 id
  // 2026-11-10：右侧过滤栏不再重复放电压等级/塔形下拉（统一走左侧维度树），
  // 四个维度的字典都只在新建/编辑弹窗打开时才请求，页面加载少打 1+4 次接口。
  // 编辑弹窗只留描述与标签，不再需要维度下拉选项，故仅新建弹窗触发加载
  const dimensionOptionsNeeded = Boolean(user && canRead && modalOpen);
  const dimensionTypesQuery = useQuery({
    queryKey: ["/api/v1/dimensions/types/tree"],
    enabled: dimensionOptionsNeeded,
    queryFn: async () => {
      const response = await fetchWithAuth("/api/v1/dimensions/types/tree");
      if (!response.ok) {
        throw new Error(await readApiError(response));
      }
      return (await response.json()) as DimensionTypeTreeItem[];
    },
  });

  // 2. 按类型 code 找到对应的类型 id（不存在时留空，页面回退为空选项）
  const dimensionTypeIds = useMemo(() => {
    const types = dimensionTypesQuery.data ?? [];
    const result: Partial<Record<AtpDimensionField, string | undefined>> = {};
    for (const field of ATP_DIMENSION_FIELDS) {
      const typeCode = ATP_DIMENSION_FIELD_TO_TYPE_CODE[field];
      result[field] = findDimensionTypeByCode(types, typeCode)?.id;
    }
    return result;
  }, [dimensionTypesQuery.data]);

  // 3. 每个类型各 fetch 一次启用的维度项（code → value，name → label）
  const dimensionItemsQueries = useQueries({
    queries: ATP_DIMENSION_FIELDS.map((field) => {
      const typeId = dimensionTypeIds[field];
      return {
        queryKey: ["/api/v1/dimensions", { type_id: typeId, enabled: true }],
        enabled: Boolean(typeId && dimensionOptionsNeeded),
        queryFn: async () => {
          const params = new URLSearchParams();
          params.set("type_id", typeId!);
          params.set("enabled", "true");
          params.set("limit", "200");
          const response = await fetchWithAuth(`/api/v1/dimensions?${params.toString()}`);
          if (!response.ok) {
            throw new Error(await readApiError(response));
          }
          return (await response.json()) as DimensionItemListResponse;
        },
      };
    }),
  });

  // 4. 维度项缓存：typeCode → (code → { label, value })，仅供 Select options 使用
  const dimensionOptionMap = useMemo(() => {
    const map: Record<AtpDimensionField, Array<{ label: string; value: string }>> = {
      voltage_level: [],
      tower_type: [],
      scene_type: [],
      arrester_config: [],
    };
    dimensionItemsQueries.forEach((query, index) => {
      const field = ATP_DIMENSION_FIELDS[index];
      const items = query.data?.items ?? [];
      map[field] = items
        .map((item) => ({ label: item.name, value: item.code }))
        .sort((left, right) =>
          field === "voltage_level"
            ? compareDimensionLabel(left.label, right.label)
            : left.label.localeCompare(right.label, "zh-CN"),
        );
    });
    return map;
  }, [dimensionItemsQueries]);

  const voltageLevelOptions = dimensionOptionMap.voltage_level;
  const towerTypeOptions = dimensionOptionMap.tower_type;
  const sceneTypeOptions = dimensionOptionMap.scene_type;
  const arresterConfigOptions = dimensionOptionMap.arrester_config;

  const queryError = useMemo<ApiError | null>(() => assetsQuery.error instanceof Error ? new ApiError(assetsQuery.error.message) : null, [assetsQuery.error]);
  const apiError = error || queryError;

  useToastFeedback({
    errorMessage: apiError,
    successMessage: success,
    clearError: () => setError(null),
    clearSuccess: () => setSuccess(""),
  });

  const updateTableScrollHeight = useCallback(() => {
    if (typeof window === "undefined") {
      return;
    }
    const anchor = tableScrollAnchorRef.current;
    if (!anchor) {
      return;
    }

    // 用「视口可用高度」推导：anchor 自身高度会被表体 min-height 撑大，用它反推
    // 会形成正反馈（每次翻页多累加一次未计入间距，表体持续变高）。2026-09-12 修复
    const anchorTop = anchor.getBoundingClientRect().top;
    // 以可滚动容器（列表面板）的 padding-box 底边为准：用 window.innerHeight 会漏掉
    // 面板底部 padding 与页面底边距 → 溢出约 12px，表格外层出现多余纵向滚动条
    const pane = anchor.closest<HTMLElement>(".admin-atp-models-list-pane");
    const container = pane ?? document.documentElement;
    const containerRect = container.getBoundingClientRect();
    const containerPadBottom = Number.parseFloat(getComputedStyle(container).paddingBottom) || 0;
    const tableHeader = anchor.querySelector<HTMLElement>(".ant-table-header");
    const tablePagination = anchor.querySelector<HTMLElement>(".ant-table-pagination");
    const headerHeight = tableHeader?.getBoundingClientRect().height ?? ATP_TABLE_ESTIMATED_HEADER_HEIGHT;
    const paginationHeight = tablePagination?.getBoundingClientRect().height ?? ATP_TABLE_ESTIMATED_PAGINATION_HEIGHT;
    const available = containerRect.bottom - containerPadBottom - anchorTop - ATP_TABLE_BOTTOM_GAP;
    const nextHeight = Math.floor(available - headerHeight - paginationHeight - 16 - 4);
    const clampedHeight = Math.max(ATP_TABLE_MIN_SCROLL_Y, nextHeight);
    setTableScrollY((previous) => (Math.abs(previous - clampedHeight) <= 1 ? previous : clampedHeight));
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    if (viewMode !== "list") {
      return;
    }
    window.requestAnimationFrame(updateTableScrollHeight);
  }, [assetsQuery.error, assetsQuery.isFetching, assetItems.length, updateTableScrollHeight, viewMode]);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    if (viewMode !== "list") {
      return;
    }

    const onViewportChange = () => {
      window.requestAnimationFrame(updateTableScrollHeight);
    };

    window.addEventListener("resize", onViewportChange);
    return () => {
      window.removeEventListener("resize", onViewportChange);
    };
  }, [updateTableScrollHeight, viewMode]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof ResizeObserver === "undefined") {
      return;
    }
    if (viewMode !== "list") {
      return;
    }

    const anchor = tableScrollAnchorRef.current;
    if (!anchor) {
      return;
    }

    const resizeObserver = new ResizeObserver(() => {
      window.requestAnimationFrame(updateTableScrollHeight);
    });
    resizeObserver.observe(anchor);

    return () => {
      resizeObserver.disconnect();
    };
  }, [updateTableScrollHeight, viewMode]);

  const openDetail = useCallback((asset: { id: string; name: string }) => {
    setDetailTabs((previous) => {
      if (previous.some((tab) => tab.key === asset.id)) {
        return previous;
      }
      return [
        ...previous,
        {
          key: asset.id,
          label: <>{t("模型详情")} - {asset.name || asset.id}</>,
          assetId: asset.id,
        },
      ];
    });
    setActiveTabKey(asset.id);
  }, []);

  const openDetailById = useCallback((id: string) => {
    const asset = assetItems.find((item) => item.id === id);
    if (asset) {
      openDetail(asset);
      return;
    }
    // 列表里还没有这条（典型场景：已发布模型覆盖上传后刚派生的「变更」版本）：
    // 直接用 id 打开详情 Tab，标题先用 id 兜底，进详情页后能看到真实模型名与版本。
    setDetailTabs((previous) => {
      if (previous.some((tab) => tab.key === id)) {
        return previous;
      }
      return [
        ...previous,
        {
          key: id,
          label: <>{t("模型详情")} - {id.slice(0, 8)}</>,
          assetId: id,
        },
      ];
    });
    setActiveTabKey(id);
  }, [assetItems, openDetail, t]);

  // 全局智能助手页面上下文：当前查看的 ATP 模型
  const activeAssetId = detailTabs.find((tab) => tab.key === activeTabKey)?.assetId ?? null;
  const activeAsset = activeAssetId ? assetItems.find((item) => item.id === activeAssetId) ?? null : null;
  useAssistantPageContext({
    page_title: "ATP 模型管理",
    summary: activeAsset
      ? `正在查看 ATP 模型「${activeAsset.name || activeAsset.code}」（编码：${activeAsset.code}，版本：${activeAsset.version}，电压等级：${activeAsset.voltage_level_label || activeAsset.voltage_level || "-"}，塔型：${activeAsset.tower_type_label || activeAsset.tower_type || "-"}）`
      : "ATP 模型管理页面，可管理 ATP 仿真模型资产及其版本、发布状态",
    data: activeAsset
      ? {
          asset_id: activeAsset.id,
          code: activeAsset.code,
          name: activeAsset.name,
          version: activeAsset.version,
          status: activeAsset.status,
          publish_state: activeAsset.publish_state,
          voltage_level: activeAsset.voltage_level_label || activeAsset.voltage_level,
          tower_type: activeAsset.tower_type_label || activeAsset.tower_type,
          scene_type: activeAsset.scene_type_label || activeAsset.scene_type,
          arrester_config: activeAsset.arrester_config_label || activeAsset.arrester_config,
          test_status: activeAsset.test_status,
          description: activeAsset.description,
        }
      : null,
  });

  /** 打开「模型总览」Tab（已打开则直接切过去）。 */
  const openOverviewTab = useCallback(() => {
    const key = "overview";
    setOverviewTabs((previous) => {
      if (previous.some((tab) => tab.key === key)) {
        return previous;
      }
      return [...previous, { key, label: <>{t("模型总览")}</> }];
    });
    setActiveTabKey(key);
  }, [t]);

  const columns = useMemo<ColumnsType<AtpAssetSummary>>(
    () => [
      {
        title: t("模型"),
        dataIndex: "name",
        key: "model",
        width: 220,
        fixed: "left",
        render: (_, item) => (
          <div className="min-w-0">
            <div className="truncate font-medium">{item.name || item.code}</div>
            <Typography.Text type="secondary" className="text-xs">
              {item.code}
            </Typography.Text>
          </div>
        ),
      },
      {
        title: t("维度"),
        key: "dimensions",
        width: 300,
        render: (_, item) => {
          const parts = [
            item.voltage_level_label ?? item.voltage_level,
            item.tower_type_label ?? item.tower_type,
            item.scene_type_label ?? item.scene_type,
            item.arrester_config_label ?? item.arrester_config,
          ].filter((part): part is string => Boolean(part));
          return (
            <Typography.Text type="secondary" ellipsis className="block max-w-full">
              {parts.length > 0 ? parts.join(" · ") : "-"}
            </Typography.Text>
          );
        },
      },
      {
        title: t("状态"),
        key: "state",
        width: 110,
        render: (_, item) => {
          // 发布生命周期四态（2026-11-10）：新建 / 变更 / 已发布 / 下线
          const stateMeta = publishStateMeta(resolvePublishState(item), t, item.is_active);
          return (
            <span className="inline-flex items-center gap-2">
              <Tooltip title={stateMeta.hint}>
                <span className={`admin-atp-models-state-chip ${stateMeta.className}`}>
                  {resolvePublishState(item) === "published" ? (
                    <span className="admin-atp-models-state-chip-dot" />
                  ) : null}
                  {stateMeta.text}
                </span>
              </Tooltip>
              {item.status === "processing" ? <span className="admin-atp-models-state-chip is-processing">{t("处理中")}</span> : null}
              {item.status === "disabled" ? <span className="admin-atp-models-state-chip is-danger">{t("已停用")}</span> : null}
              {item.status === "archived" ? <span className="admin-atp-models-state-chip is-warning">{t("已归档")}</span> : null}
              {item.status === "draft" ? <span className="admin-atp-models-state-chip is-muted">{t("草稿")}</span> : null}
            </span>
          );
        },
      },
      {
        title: t("更新时间"),
        dataIndex: "update_date",
        width: 160,
        render: (value: string) => formatDateTime(value),
      },
      {
        title: t("操作"),
        key: "actions",
        fixed: "right",
        width: 160,
        render: (_, item) => {
          const deleteLoading = deleteMutation.isPending;
          const rowBusy = deleteLoading;

          // 编辑收进 ⋯ 三点下拉，删除仅在具备管理权限时出现（对齐 power-lines 线路管理页操作列）
          return (
            <ModoActionGroup
              actions={[
                { key: "detail", label: t("详情"), onClick: () => openDetailById(item.id) },
                {
                  key: "edit",
                  label: t("编辑"),
                  icon: <LpToolIcon name="edit" size={14} />,
                  disabled: !canManage || rowBusy,
                  onClick: () => openEditModal(item),
                },
                {
                  key: "delete",
                  label: t("删除"),
                  icon: <LpToolIcon name="delete" size={14} />,
                  danger: true,
                  visible: canManage,
                  disabled: rowBusy,
                  onClick: () => {
                    Modal.confirm({
                      title: t("删除模型"),
                      content: t("这会同时删除其文件与运行记录。"),
                      okText: t("删除"),
                      cancelText: t("取消"),
                      okButtonProps: { danger: true, loading: deleteLoading },
                      onOk: () => deleteMutation.mutate(item.id),
                    });
                  },
                },
              ]}
            />
          );
        },
      },
    ],
    [canManage, deleteMutation, openDetailById, openEditModal],
  );

  const handleTabsEdit = useCallback((targetKey: ReactMouseEvent | ReactKeyboardEvent | string, action: "add" | "remove") => {
    if (action !== "remove") {
      return;
    }
    const key = String(targetKey);
    setDetailTabs((previous) => {
      const removedIndex = previous.findIndex((tab) => tab.key === key);
      const next = previous.filter((tab) => tab.key !== key);
      setActiveTabKey((current) => {
        if (current !== key) {
          return current;
        }
        return next[Math.max(0, removedIndex - 1)]?.key ?? next[0]?.key ?? "list";
      });
      return next;
    });
    setOverviewTabs((previous) => {
      const next = previous.filter((tab) => tab.key !== key);
      if (next.length === previous.length) {
        return previous;
      }
      setActiveTabKey((current) => (current === key ? "list" : current));
      return next;
    });
  }, []);

  if (initializing) {
    return <AdminPageLoading minHeightClassName="min-h-[280px]" />;
  }

  if (!user || !canRead) {
    return (
      <ThemeCard>
        <Space direction="vertical" size={12}>
          <Typography.Text type="secondary">
            {!user ? t("请先登录后再查看 ATP 模型管理。") : t("当前账号无 ATP 模块权限（需要 atp.read/atp.run/atp.manage）。")}
          </Typography.Text>
        </Space>
      </ThemeCard>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ModoTabs
        type="editable-card"
        hideAdd
        activeKey={activeTabKey}
        onChange={setActiveTabKey}
        onEdit={handleTabsEdit}
        className="modo-page-tabs"
        tabBarExtraContent={
          <Space size={8}>
            {canManage ? (
              <Button
                type="primary"
                disabled={!canManage}
                onClick={openCreateModal}
                icon={<LpToolIcon name="plus" size={14} />}
              >
                {t("新建模型")}
              </Button>
            ) : null}
            {canRead ? (
              <Tooltip title={t("按电压等级、塔型、场景汇总查看全部模型，与卡片/列表视图切换无关")}>
                <Button
                  icon={<ApartmentOutlined />}
                  onClick={openOverviewTab}
                >
                  {t("模型总览")}
                </Button>
              </Tooltip>
            ) : null}
          </Space>
        }
        items={[
          {
            key: "list",
            label: <>{t("ATP 模型管理")}</>,
            closable: false,
            children: (
              <div className="modo-page-card admin-atp-models-list-pane">
                <div ref={containerRef} className="admin-atp-models-page-body">
                  {/* Left: 维度树（电压等级 → 塔型 → 雷击方式 → 避雷器组合） */}
                  {!isMobile ? (
                    <div style={{ width: leftPanelWidth, minWidth: 180, maxWidth: 600, flexShrink: 0, display: "flex" }}>
                      <ThemeCard
                        className="admin-atp-models-sider-card"
                        style={{ height: "100%", width: "100%", display: "flex", flexDirection: "column" }}
                        styles={{ body: { flex: 1, padding: 0 } }}
                      >
                        <div className="admin-atp-models-sider-card-search">
                          <Input
                            className="admin-atp-models-search-input"
                            placeholder={t("搜索电压等级/塔型/场景/避雷器组合")}
                            prefix={<LpToolIcon name="search" size={14} />}
                            value={treeFilterKeyword}
                            onChange={(e) => setTreeFilterKeyword(e.target.value)}
                            allowClear
                          />
                        </div>
                        <div className="admin-atp-models-sider-menu">
                          {rootTreeQuery.isLoading ? (
                            <div style={{ textAlign: "center", padding: "24px" }}>
                              <Spin />
                            </div>
                          ) : treeData.length > 0 ? (
                            <Tree
                              blockNode
                              expandedKeys={expandedTreeKeys}
                              loadData={onLoadTreeData}
                              selectedKeys={[selectedTreeKey]}
                              treeData={[
                                {
                                  key: "all",
                                  isLeaf: true,
                                  title: (
                                    <span className="admin-atp-models-tree-node">
                                      <FolderFilled className="admin-atp-models-tree-node-icon" />
                                      <span className="admin-atp-models-tree-node-title">{t("全部模型")}</span>
                                      <span className="admin-atp-models-tree-node-count">{allModelsCount}</span>
                                    </span>
                                  ),
                                } as DataNode,
                                ...treeData,
                              ]}
                              onExpand={handleTreeExpand}
                              onSelect={handleTreeSelect}
                            />
                          ) : (
                            <Empty
                              image={Empty.PRESENTED_IMAGE_SIMPLE}
                              description={treeFilterKeyword.trim() ? t("未找到匹配的维度组合") : t("暂无模型数据")}
                            />
                          )}
                        </div>
                      </ThemeCard>
                    </div>
                  ) : null}
                  {!isMobile ? (
                    <div className="admin-atp-models-resize-handle" onMouseDown={handleResizeStart}>
                      <div className="admin-atp-models-resize-handle-line" />
                    </div>
                  ) : null}
                  {/* Right: 过滤栏 + 表格/卡片 */}
                  <div className="admin-atp-models-main">
                    <div className="admin-filter-bar">
                      <Form layout="inline">
                        <Form.Item label={t("发布状态")} className="admin-filter-keyword-item" style={{ marginBottom: 0 }}>
                          <Select
                            allowClear
                            style={{ minWidth: 130 }}
                            value={publishStatusFilter}
                            options={[
                              { value: "new", label: t("新建") },
                              { value: "changed", label: t("变更") },
                              { value: "published", label: t("已发布") },
                              { value: "offline", label: t("下线") },
                            ]}
                            placeholder={t("全部发布状态")}
                            onChange={handlePublishStatusFilterChange}
                          />
                        </Form.Item>
                        <Form.Item label={t("标签")} className="admin-filter-keyword-item" style={{ marginBottom: 0 }}>
                          <Select
                            mode="multiple"
                            allowClear
                            showSearch
                            optionFilterProp="label"
                            maxTagCount="responsive"
                            style={{ minWidth: 160 }}
                            value={tagFilter}
                            options={tagOptions.map((tag) => ({ value: tag, label: tag }))}
                            placeholder={t("全部标签")}
                            onChange={handleTagFilterChange}
                            loading={tagOptionsQuery.isFetching}
                          />
                        </Form.Item>
                        <Form.Item label={t("关键词")} className="admin-filter-keyword-item" style={{ marginBottom: 0 }}>
                          <Tooltip title={t("回车筛选")}>
                            <Input
                              allowClear
                              style={{ width: 170 }}
                              value={keywordInput}
                              onChange={(event) => setKeywordInput(event.target.value)}
                              placeholder={t("按编码/名称搜索")}
                              onPressEnter={handleSearch}
                            />
                          </Tooltip>
                        </Form.Item>
                      </Form>
                      <div className="flex items-center">
                        <Segmented
                          value={viewMode}
                          onChange={(value) => setViewModeOverride(value as "card" | "list")}
                          options={[
                            { label: vmOptIcon("card-view", t("卡片视图")), value: "card" },
                            { label: vmOptIcon("list-view", t("列表视图")), value: "list" },
                          ]}
                        />
                      </div>
                    </div>

                    {apiError && (
                      <Alert
                        type="error"
                        showIcon
                        message={apiError.message || t("加载失败")}
                      />
                    )}

                    {viewMode === "list" ? (
                      <div
                        ref={tableScrollAnchorRef}
                        className="admin-atp-models-table-anchor"
                        style={{ "--admin-atp-models-table-body-min-height": `${tableScrollY}px` } as CSSProperties}
                      >
                        <Table<AtpAssetSummary>
                          rowKey="id"
                          // 列表始终渲染：查询进行中仅叠加 antd Table 自带居中遮罩，保留现有行，
                          // 接口返回后再更新，避免查询开始时清空表格
                          loading={assetsQuery.isFetching}
                          columns={columns}
                          dataSource={assetItems}
                          tableLayout="fixed"
                          locale={{
                            emptyText: (
                              <Empty
                                image={Empty.PRESENTED_IMAGE_SIMPLE}
                                description={t("未找到符合筛选条件的 ATP 模型。")}
                              />
                            ),
                          }}
                          pagination={modoTablePagination({
                            current: pagination.current,
                            pageSize: pagination.pageSize,
                            total: Math.max(assetTotal, 1),
                            // 快捷跳页补 Go 按钮，回车仍可跳转
                            showQuickJumper: { goButton: true },
                            onChange: (page, pageSize) => {
                              setPagination({ current: page, pageSize });
                            },
                          })}
                          scroll={{ x: 1080, y: tableScrollY }}
                        />
                      </div>
                    ) : (
                      <div className="admin-atp-models-card-view">
                        {assetItems.length === 0 ? (
                          // 无数据可展示且请求进行中（首载）：整区居中加载指示；
                          // 有卡片时由下方 Spin 遮罩保留现有卡片，接口返回后再更新，避免查询时闪空
                          assetsQuery.isLoading ? (
                            <div className="flex w-full flex-1 items-center justify-center">
                              <Spin />
                            </div>
                          ) : (
                            <Empty description={t("未找到符合筛选条件的 ATP 模型。")} image={Empty.PRESENTED_IMAGE_SIMPLE} />
                          )
                        ) : (
                          <>
                            <div className="admin-atp-models-card-scroll">
                              {/* 查询/刷新期间不清空已有卡片，仅叠加 loading 遮罩，接口返回后再更新数据 */}
                              <Spin spinning={assetsQuery.isFetching} className="admin-card-view-spin">
                                <AtpModelCardList
                                  assets={assetItems}
                                  canManage={canManage}
                                  showVoltage={!hideVoltageInCard}
                                  deleteLoading={deleteMutation.isPending}
                                  onView={(asset) => openDetail(asset)}
                                  onEdit={(asset) => openEditModal(asset)}
                                  onDelete={(id) => deleteMutation.mutate(id)}
                                  onPublish={(id) => {
                                    const target = assetItems.find((item) => item.id === id) ?? null;
                                    setPublishTarget(target);
                                    publishForm.setFieldsValue({
                                      release_notes: target?.release_notes ?? "",
                                      // 发布即切生效：避免「发布了但仿真还在用旧版本」的困惑
                                      set_active: true,
                                    });
                                  }}
                                  onUnpublish={(id) => unpublishMutation.mutate(id)}
                                  publishBusy={publishMutation.isPending || unpublishMutation.isPending}
                                />
                              </Spin>
                            </div>

                            <div className="admin-atp-models-pagination">
                              <ModoPagination
                                current={pagination.current}
                                pageSize={pagination.pageSize}
                                total={Math.max(assetTotal, 1)}
                                // 快捷跳页补 Go 按钮，回车仍可跳转
                                showQuickJumper={{ goButton: true }}
                                onChange={(page, pageSize) => {
                                  setPagination({ current: page, pageSize });
                                }}
                              />
                            </div>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            ),
          },
          ...overviewTabs.map((tab) => ({
            key: tab.key,
            label: tab.label,
            closable: true,
            children: (
              <AtpModelOverviewTab onOpenDetail={openDetail} />
            ),
          })),
          ...detailTabs.map((tab) => ({
            key: tab.key,
            label: tab.label,
            closable: true,
            children: (
              <AtpModelDetailTab
                assetId={tab.assetId}
                onOpenAsset={openDetailById}
                onDataChanged={() => {
                  void queryClient.invalidateQueries({ queryKey: ["atp-assets"] });
                }}
              />
            ),
          })),
        ]}
        />

      <Modal
        title={t("新建 ATP 模型")}
        open={modalOpen}
        forceRender
        onCancel={closeModal}
        onOk={() => void form.submit()}
        confirmLoading={createAssetMutation.isPending}
        destroyOnHidden
        okText={createAssetMutation.isPending ? t("提交中...") : t("创建模型")}
        cancelText={t("取消")}
        okButtonProps={{ disabled: !tempFileId }}
        width={760}
      >
        <Form
          form={form}
          layout="vertical"
          initialValues={EMPTY_FORM}
          onFinish={(values) => {
            values.files = fileList;
            void createAssetMutation.mutateAsync(values);
          }}
          autoComplete="off"
          className="admin-atp-model-create-form"
        >
          {/* 维度四要素 + 版本号：两列排布，一屏内可完成 */}
          <div className="grid grid-cols-1 gap-x-4 sm:grid-cols-2">
            <Form.Item name="voltage_level" label={t("电压等级")} rules={[{ required: true, message: t("请选择电压等级") }]}>
              <Select
                showSearch
                allowClear
                placeholder={t("请选择电压等级")}
                options={voltageLevelOptions}
              />
            </Form.Item>
            <Form.Item name="tower_type" label={t("塔型")} rules={[{ required: true, message: t("请选择塔型") }]}>
              <Select
                showSearch
                allowClear
                placeholder={t("请选择塔型")}
                options={towerTypeOptions}
              />
            </Form.Item>
            <Form.Item name="scene_type" label={t("场景")} rules={[{ required: true, message: t("请选择场景") }]}>
              <Select
                showSearch
                allowClear
                placeholder={t("请选择场景")}
                options={sceneTypeOptions}
              />
            </Form.Item>
            <Form.Item name="arrester_config" label={t("避雷器装设组合")} rules={[{ required: true, message: t("请选择避雷器装设组合") }]}>
              <Select
                showSearch
                allowClear
                placeholder={t("请选择避雷器装设组合")}
                options={arresterConfigOptions}
              />
            </Form.Item>
            <Form.Item
              name="description"
              label={t("描述")}
              className="sm:col-span-2"
              rules={[{ required: true, message: t("请输入模型描述") }]}
            >
              <Input.TextArea rows={2} placeholder={t("模型描述（必填）")} maxLength={8000} />
            </Form.Item>
            <Form.Item
              name="tags"
              label={t("标签")}
              className="sm:col-span-2"
              extra={t("最多 8 个，单个 32 字内。回车或逗号分隔新增，展示在模型卡片左下角")}
            >
              <Select mode="tags" allowClear maxCount={MAX_TAGS} tokenSeparators={[",", "，"]} placeholder={t("如：现场实测 / 基准 / 已对拍")} />
            </Form.Item>
          </div>
          <Typography.Text type="secondary" className="mb-3 block text-xs">
            {t("版本号按同维度组合自动递增（v1、v2…），创建后在卡片右上角发布或下线该版本。")}
          </Typography.Text>

          <Form.Item
            label={
              <Space size={6}>
                <span>{t("上传模型文件")}</span>
                <Tooltip
                  title={t("支持选择整个 ATP 模型目录，系统只上传 .atp / .dat / .acp 文件。平台目前只接收旧版模型（$INCLUDE + .lib，ATPDraw 6.x/7.0/7.1），请上传 work.atp + long/short/dahao/xiaohao 四个 .dat；.acp 仅作 ATPDraw 工程存档，不参与计算。新版（$INSERT，ATPDraw 7.2+）模型不再接收。")}
                >
                  <LpToolIcon name="question" size={14} className="text-[var(--ant-color-text-tertiary)]" />
                </Tooltip>
              </Space>
            }
            required
          >
            <div>
              <Upload.Dragger
                directory
                multiple
                showUploadList={false}
                className="admin-atp-model-upload-dragger"
                beforeUpload={(file) => {
                  // 2026-11-12：上传入口只接收旧版模型，白名单收敛为 .atp / .dat / .acp。
                  // 平台不再接收新版（$INSERT + 序号 .pch，ATPDraw 7.2+）模型，.pch 不再进入上传清单
                  // （旧版包里夹带的 .pch 由后端静默丢弃）；.acp 仅作 ATPDraw 工程配套存档。
                  const lowerName = (file.name || "").toLowerCase();
                  if (
                    lowerName.endsWith(".atp") ||
                    lowerName.endsWith(".dat") ||
                    lowerName.endsWith(".acp")
                  ) {
                    setFileList((prev) => [...prev, file]);
                  }
                  return false;
                }}
                onRemove={() => {
                  setFileList([]);
                  setTempFileId(null);
                  setUploadProgress(0);
                }}
              >
                {fileList.length === 0 ? (
                  <div className="py-2">
                    <LpToolIcon name="data-import" size={30} className="[color:var(--ant-color-text-tertiary)]" />
                    <p className="mb-0 mt-2 text-sm text-[var(--ant-color-text-secondary)]">
                      {t("点击或拖拽模型文件夹到此区域上传")}
                    </p>
                    <p className="mb-0 mt-1 text-xs text-[var(--ant-color-text-tertiary)]">
                      {t("仅接收 .atp / .dat / .acp（仅旧版模型）")}
                    </p>
                  </div>
                ) : (
                  <>
                    <p className="ant-upload-text">{t("已选择")} {fileList.length} {t("个文件")}</p>
                    {uploadProgress > 0 && uploadProgress < 100 ? (
                      <Progress percent={uploadProgress} size="small" style={{ marginTop: 8 }} />
                    ) : tempFileId ? (
                      <Typography.Text type="success">
                        <LpToolIcon name="status-success" size={14} /> {t("上传完成，可以创建模型")}
                      </Typography.Text>
                    ) : (
                      <Typography.Text type="warning">{t("上传中…")}</Typography.Text>
                    )}
                  </>
                )}
              </Upload.Dragger>
              {fileList.length > 0 && (
                <div className="mt-2">
                  <Button
                    type="link"
                    size="small"
                    className="!px-0"
                    onClick={() => setFileListExpanded((prev) => !prev)}
                  >
                    {fileListExpanded ? t("收起文件清单") : `${t("查看文件清单")}（${fileList.length}）`}
                  </Button>
                  {fileListExpanded ? (
                    <div className="max-h-[140px] overflow-y-auto rounded border border-[var(--ant-color-border-secondary)] px-2 py-1">
                      {fileList.map((file, index) => (
                        <div
                          key={`${getUploadRelativePath(file)}-${index}`}
                          className="break-all border-b border-[var(--ant-color-border-secondary)] py-1 text-xs text-[var(--ant-color-text-secondary)] last:border-b-0"
                        >
                          {getUploadRelativePath(file)}
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              )}
            </div>
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        title={`${t("编辑 ATP 模型")}${editingAsset ? ` - ${editingAsset.name || editingAsset.code}` : ""}`}
        open={editModalOpen}
        forceRender
        onCancel={closeEditModal}
        onOk={() => void editForm.submit()}
        confirmLoading={updateAssetMutation.isPending}
        destroyOnHidden
        okText={updateAssetMutation.isPending ? t("提交中...") : t("保存")}
        cancelText={t("取消")}
        width={560}
      >
        {modalError && (
          <Alert
            type="error"
            showIcon
            closable
            className="mb-4"
            onClose={() => setModalError(null)}
            message={
              <div className="max-h-60 overflow-y-auto whitespace-pre-wrap break-words text-[13px] leading-relaxed">
                {modalError}
              </div>
            }
          />
        )}
        <Form
          form={editForm}
          layout="vertical"
          onFinish={(values) => {
            void updateAssetMutation.mutateAsync(values);
          }}
          autoComplete="off"
        >
          {/* 编辑只保留「描述」与「标签」两项，其他字段一律不开放修改 */}
          <Form.Item
            name="description"
            label={t("描述")}
            extra={t("说明这个模型的几何特征与适用范围（选填）")}
          >
            <Input.TextArea
              rows={4}
              maxLength={8000}
              showCount
              placeholder={t("模型描述（可选）")}
            />
          </Form.Item>
          <Form.Item
            name="tags"
            label={t("标签")}
            extra={t("最多 8 个，单个 32 字内。回车或逗号分隔新增，展示在模型卡片左下角")}
          >
            <Select mode="tags" allowClear maxCount={MAX_TAGS} tokenSeparators={[",", "，"]} placeholder={t("如：现场实测 / 基准 / 已对拍")} />
          </Form.Item>
        </Form>
      </Modal>

      {/* 发布确认弹窗（2026-11-10）：发布前填写版本描述 */}
      <Modal
        open={Boolean(publishTarget)}
        title={t("发布版本")}
        onCancel={() => setPublishTarget(null)}
        okText={t("发布")}
        cancelText={t("取消")}
        okButtonProps={{ loading: publishMutation.isPending }}
        onOk={() => {
          if (!publishTarget) return;
          const values = publishForm.getFieldsValue();
          publishMutation.mutate({
            assetId: publishTarget.id,
            releaseNotes: values.release_notes ?? null,
            setActive: values.set_active !== false,
          });
        }}
        destroyOnHidden
      >
        {publishTarget ? (
          <div className="flex flex-col gap-3">
            <Alert
              type="info"
              showIcon
              message={
                resolvePublishState(publishTarget) === "changed"
                  ? t("发布后该版本成为生效版本，旧版本保留为已发布（未生效）")
                  : t("发布后该版本参与仿真定位")
              }
              description={
                <div className="flex flex-col gap-1">
                  <span>
                    {`${t("模型")}：${publishTarget.name || publishTarget.code} · ${t("版本")} ${publishTarget.version || "-"}`}
                  </span>
                  {/* 标签在新建/编辑时配置，发布时只带过来展示（2026-11-10） */}
                  <span>
                    {`${t("标签")}：`}
                    {(publishTarget.tags ?? []).length > 0
                      ? (publishTarget.tags ?? []).join(" / ")
                      : "-"}
                  </span>
                </div>
              }
            />
            <Form form={publishForm} layout="vertical">
              <Form.Item
                name="release_notes"
                label={t("版本描述")}
                extra={t("说明本版本改了什么（选填），会记录到版本历史里供追溯与对比")}
              >
                <Input.TextArea
                  rows={4}
                  maxLength={1000}
                  showCount
                  placeholder={t("如：修正上字塔横担斜材坡度，几何与 115 线路实测一致")}
                />
              </Form.Item>
              <div className="text-xs text-neutral-500">
                {t("发布后本版本自动生效；同模型其他已发布版本保留为已发布（未生效），可在版本历史里随时切回")}
              </div>
            </Form>
          </div>
        ) : null}
      </Modal>
    </div>
  );
}
