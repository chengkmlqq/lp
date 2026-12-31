"use client";

import { LpToolIcon } from "@/lib/lp-tool-icons";

import Link from "next/link";
import { vmOptIcon } from "@/components/view-mode-option";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Badge,
  Button,
  Card,
  Col,
  Dropdown,
  Empty,
  Form,
  Input,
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
  Tree,
  Typography,
  type CardProps,
  type MenuProps,
  type TableColumnsType,
  type TreeProps,
} from "antd";

import type { DataNode } from "antd/es/tree";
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
import { readApiError } from "@/lib/api";
import { measureTableScrollY } from "@/lib/table-scroll-y";
import type {
  DimensionTypeTreeItem,
} from "@/types/auth";
import type { DimensionItem, DimensionItemListResponse } from "@/types/dimension";

type StatusFilter = "enabled" | "disabled" | undefined;

const AntCard = Card as unknown as ComponentType<CardProps & RefAttributes<HTMLDivElement>>;

const DIMENSIONS_TABLE_MIN_SCROLL_Y = 180;
const DIMENSIONS_TABLE_FALLBACK_RESERVE = 220;

function statusLabel(enabled: boolean, t: (s: string) => string): string {
  return enabled ? t("启用") : t("禁用");
}

function flattenTypeOptions(types: DimensionTypeTreeItem[] | undefined | null, level: number = 0): { value: string; label: string }[] {
  if (!Array.isArray(types)) return [];
  return types.flatMap((t) => [
    { value: t.id, label: "　".repeat(level) + (t.name || t.code) },
    ...flattenTypeOptions(t.children, level + 1),
  ]);
}

function findType(types: DimensionTypeTreeItem[] | undefined | null, id: string): DimensionTypeTreeItem | null {
  if (!Array.isArray(types)) return null;
  for (const t of types) {
    if (t.id === id) return t;
    const found = findType(t.children, id);
    if (found) return found;
  }
  return null;
}

// 从维度列表查询 URL 中取出 type_id 参数值：type_id 变化即表示切换到另一份数据集
// （点击左侧类型树/移动端类型下拉），此时不应沿用上一份数据作占位。
function identityTypeOf(path: unknown): string {
  if (typeof path !== "string") return "";
  const search = path.split("?")[1];
  if (!search) return "";
  return new URLSearchParams(search).get("type_id") ?? "";
}

export default function AdminDimensionsPage() {
  const { t } = useI18n();
  const { user, initializing, fetchWithAuth, hasPermission } = useAuth();
  const queryClient = useQueryClient();
  const isMobile = useMobileDetection();

  const [keywordInput, setKeywordInput] = useState("");
  const [searchKeyword, setSearchKeyword] = useState("");
  // 手动刷新计数：每次点击「查询」都自增并作为 queryKey 的一部分，强制走一次接口，
  // 即使关键词/分页未变化、或目标结果此前已被 react-query 缓存，也不会被缓存短路。
  const [searchNonce, setSearchNonce] = useState(0);
  const [statusFilterInput, setStatusFilterInput] = useState<StatusFilter>(undefined);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>(undefined);
  const [typeIdFilter, setTypeIdFilter] = useState<string | null>(null);
  const [pagination, setPagination] = useState({ current: 1, pageSize: 20 });
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [tableScrollY, setTableScrollY] = useState(DIMENSIONS_TABLE_MIN_SCROLL_Y);
  const tableScrollAnchorRef = useRef<HTMLDivElement | null>(null);
  const [viewModeOverride, setViewModeOverride] = useState<"card" | "table" | null>(null);
  const viewMode: "table" | "card" = viewModeOverride ?? (isMobile ? "card" : "table");
  const pageCardRef = useRef<HTMLDivElement | null>(null);

  const [leftPanelWidth, setLeftPanelWidth] = useState(240);
  const containerRef = useRef<HTMLDivElement>(null);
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

  const canRead = hasPermission("dimension.read") || hasPermission("dimension.manage");
  const canManage = hasPermission("dimension.manage");

  // ===== Type tree state =====
  const [selectedTypeId, setSelectedTypeId] = useState<string | null>(null);
  const [typeSearch, setTypeSearch] = useState("");
  const [typeEditorOpen, setTypeEditorOpen] = useState(false);
  const [editingTypeId, setEditingTypeId] = useState<string | null>(null);
  const [typeCodeInput, setTypeCodeInput] = useState("");
  const [typeNameInput, setTypeNameInput] = useState("");
  const [typeParentId, setTypeParentId] = useState<string | null>(null);
  const [typeSortInput, setTypeSortInput] = useState("0");

  const [dimensionEditorOpen, setDimensionEditorOpen] = useState(false);
  const [editingDimension, setEditingDimension] = useState<DimensionItem | null>(null);
  const [dimensionForm] = Form.useForm<{
    type_id: string;
    code: string;
    name: string;
    parent_id?: string;
    description?: string;
    is_enabled: boolean;
    sort_order: number;
  }>();

  const typeTreeQuery = useQuery({
    queryKey: ["/api/v1/dimensions/types/tree"],
    enabled: !!user && canRead,
    queryFn: async () => {
      const response = await fetchWithAuth("/api/v1/dimensions/types/tree");
      if (!response.ok) {
        throw new Error(await readApiError(response));
      }
      const data = (await response.json()) as unknown;
      if (!Array.isArray(data)) {
        throw new Error(t("维度类型数据格式异常"));
      }
      return data as DimensionTypeTreeItem[];
    },
  });

  const filteredTreeData = useMemo(() => {
    if (!typeSearch.trim()) return typeTreeQuery.data ?? [];

    const searchLower = typeSearch.trim().toLowerCase();
    const filterTypes = (types: DimensionTypeTreeItem[] | undefined | null): DimensionTypeTreeItem[] => {
      if (!Array.isArray(types)) return [];
      return types.reduce<DimensionTypeTreeItem[]>((acc, t) => {
        const nameMatch = (t.name || t.code).toLowerCase().includes(searchLower);
        const filteredChildren = t.children ? filterTypes(t.children) : [];
        if (nameMatch || filteredChildren.length > 0) {
          acc.push({
            ...t,
            children: filteredChildren.length > 0 ? filteredChildren : t.children,
          });
        }
        return acc;
      }, []);
    };
    return filterTypes(typeTreeQuery.data ?? []);
  }, [typeTreeQuery.data, typeSearch]);

  const handleTypeClick: TreeProps["onSelect"] = (selectedKeys) => {
    if (selectedKeys.length > 0) {
      const key = selectedKeys[0] as string;
      if (key === "all") {
        setSelectedTypeId(null);
        setTypeIdFilter(null);
      } else {
        setSelectedTypeId(key);
        setTypeIdFilter(key);
      }
      setPagination((prev) => ({ ...prev, current: 1 }));
    } else {
      setSelectedTypeId(null);
      setTypeIdFilter(null);
    }
  };

  const openTypeCreate = (parentId: string | null = null) => {
    setEditingTypeId(null);
    setTypeCodeInput("");
    setTypeNameInput("");
    setTypeParentId(parentId);
    setTypeSortInput("0");
    setTypeEditorOpen(true);
  };

  const openTypeEdit = (t: DimensionTypeTreeItem) => {
    setEditingTypeId(t.id);
    setTypeCodeInput(t.code);
    setTypeNameInput(t.name);
    setTypeParentId(t.parent_id);
    setTypeSortInput(String(t.sort_order ?? 0));
    setTypeEditorOpen(true);
  };

  const saveTypeMutation = useMutation({
    mutationFn: async () => {
      if (!canManage) throw new Error(t("缺少权限"));
      const code = typeCodeInput.trim();
      const name = typeNameInput.trim();
      if (!code) throw new Error(t("类型编码不能为空"));
      if (!name) throw new Error(t("类型名称不能为空"));
      const sortOrder = Number(typeSortInput) || 0;

      if (editingTypeId === null) {
        const response = await fetchWithAuth("/api/v1/dimensions/types", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code, name, parent_id: typeParentId, sort_order: sortOrder, is_enabled: true }),
        });
        if (!response.ok) throw new Error(await readApiError(response));
        return "created";
      }

      const response = await fetchWithAuth(`/api/v1/dimensions/types/${editingTypeId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, name, sort_order: sortOrder }),
      });
      if (!response.ok) throw new Error(await readApiError(response));
      return "updated";
    },
    onSuccess: async (mode) => {
      setSuccess(mode === "created" ? t("维度类型已创建") : t("维度类型已更新"));
      setTypeEditorOpen(false);
      await queryClient.invalidateQueries({ queryKey: ["/api/v1/dimensions/types/tree"] });
      await queryClient.invalidateQueries({ queryKey: ["admin.dimensions"] });
    },
    onError: (candidate) => {
      setError(candidate instanceof Error ? candidate.message : t("保存维度类型失败"));
    },
  });

  const deleteTypeMutation = useMutation({
    mutationFn: async (typeId: string) => {
      const response = await fetchWithAuth(`/api/v1/dimensions/types/${typeId}`, {
        method: "DELETE",
      });
      if (!response.ok) throw new Error(await readApiError(response));
      return typeId;
    },
    onSuccess: async (typeId) => {
      setSuccess(t("维度类型已删除"));
      if (selectedTypeId === typeId) {
        setSelectedTypeId(null);
        setTypeIdFilter(null);
        setPagination((prev) => ({ ...prev, current: 1 }));
      }
      await queryClient.invalidateQueries({ queryKey: ["/api/v1/dimensions/types/tree"] });
      await queryClient.invalidateQueries({ queryKey: ["admin.dimensions"] });
    },
    onError: (candidate) => {
      setError(candidate instanceof Error ? candidate.message : t("删除维度类型失败"));
    },
  });

  const getParentOptions = useCallback(() => {
    return flattenTypeOptions(typeTreeQuery.data ?? [])
      .filter((o) => o.value !== editingTypeId && o.value !== selectedTypeId);
  }, [typeTreeQuery.data, editingTypeId, selectedTypeId]);

  // ===== Dimension list =====
  const { current: paginationCurrent, pageSize: paginationPageSize } = pagination;
  const trimmedKeyword = searchKeyword.trim();

  const listPath = useMemo(() => {
    const params = new URLSearchParams();
    params.set("limit", String(paginationPageSize));
    params.set("offset", String((paginationCurrent - 1) * paginationPageSize));
    if (trimmedKeyword) {
      params.set("keyword", trimmedKeyword);
    }
    if (statusFilter) {
      params.set("enabled", statusFilter === "enabled" ? "true" : "false");
    }
    if (typeIdFilter !== null) {
      params.set("type_id", typeIdFilter);
    }
    const qs = params.toString();
    return `/api/v1/dimensions${qs ? `?${qs}` : ""}`;
  }, [paginationCurrent, paginationPageSize, statusFilter, trimmedKeyword, typeIdFilter]);

  const listQuery = useQuery({
    queryKey: [listPath, searchNonce],
    enabled: !!user && canRead,
    queryFn: async () => {
      const response = await fetchWithAuth(listPath);
      if (!response.ok) {
        throw new Error(await readApiError(response));
      }
      return (await response.json()) as DimensionItemListResponse;
    },
    // 查询键随 searchNonce 变化：保留上一份数据作占位，避免每次点击查询/翻页时列表闪空。
    // type_id 属数据身份：切换类型后沿用旧占位会短暂显示上一个类型下的维度项，故仅当
    // 两次查询的 type_id 一致时才沿用上一份数据；关键词/状态/翻页变化时保留，行不闪空。
    placeholderData: (previousData, previousQuery) => {
      const previousKey = previousQuery?.queryKey;
      const previousPath = Array.isArray(previousKey) ? previousKey[0] : undefined;
      return identityTypeOf(previousPath) === identityTypeOf(listPath) ? previousData : undefined;
    },
  });

  const refreshList = useCallback(async () => {
    await queryClient.invalidateQueries({
      predicate: (query) =>
        Array.isArray(query.queryKey)
        && typeof query.queryKey[0] === "string"
        && query.queryKey[0].startsWith("/api/v1/dimensions"),
    });
  }, [queryClient]);

  useTopicSubscription(
    "admin.dimension-types",
    useCallback(() => {
      if (!user || !canRead) return;
      void queryClient.invalidateQueries({ queryKey: ["/api/v1/dimensions/types/tree"] });
      void refreshList();
    }, [canRead, refreshList, user, queryClient]),
  );

  useTopicSubscription(
    "admin.dimension-items",
    useCallback(() => {
      if (!user || !canRead) return;
      void refreshList();
    }, [canRead, refreshList, user]),
  );

  // ===== Dimension CRUD =====
  const openDimensionCreate = useCallback(() => {
    setError("");
    setSuccess("");
    setEditingDimension(null);
    dimensionForm.resetFields();
    dimensionForm.setFieldsValue({
      is_enabled: true,
      sort_order: 0,
      type_id: selectedTypeId ?? undefined,
    });
    setDimensionEditorOpen(true);
  }, [dimensionForm, selectedTypeId]);

  const openDimensionEdit = useCallback((item: DimensionItem) => {
    setError("");
    setSuccess("");
    setEditingDimension(item);
    dimensionForm.setFieldsValue({
      type_id: item.type_id ?? undefined,
      code: item.code,
      name: item.name,
      parent_id: item.parent_id || undefined,
      description: item.description || undefined,
      is_enabled: item.is_enabled,
      sort_order: item.sort_order,
    });
    setDimensionEditorOpen(true);
  }, [dimensionForm]);

  const saveDimensionMutation = useMutation({
    mutationFn: async () => {
      if (!canManage) throw new Error(t("缺少 dimension.manage 权限"));
      const values = await dimensionForm.validateFields();
      if (!values.code.trim() || !values.name.trim()) {
        throw new Error(t("维度编码和维度名称不能为空"));
      }
      const typeId = values.type_id ?? null;
      if (!typeId) {
        throw new Error(t("请选择维度类型"));
      }

      if (editingDimension === null) {
        const response = await fetchWithAuth("/api/v1/dimensions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            type_id: typeId,
            dimension_type: "",
            code: values.code.trim(),
            name: values.name.trim(),
            parent_id: values.parent_id ?? null,
            description: values.description ?? null,
            is_enabled: values.is_enabled,
            sort_order: values.sort_order ?? 0,
          }),
        });
        if (!response.ok) throw new Error(await readApiError(response));
        return "created";
      }

      const response = await fetchWithAuth(`/api/v1/dimensions/${editingDimension.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type_id: typeId,
          code: values.code.trim(),
          name: values.name.trim(),
          parent_id: values.parent_id ?? null,
          description: values.description ?? null,
          is_enabled: values.is_enabled,
          sort_order: values.sort_order ?? 0,
        }),
      });
      if (!response.ok) throw new Error(await readApiError(response));
      return "updated" as const;
    },
    onMutate: () => {
      setError("");
      setSuccess("");
    },
    onSuccess: async (mode) => {
      setSuccess(mode === "created" ? t("维度项已创建") : t("维度项已更新"));
      setDimensionEditorOpen(false);
      setEditingDimension(null);
      dimensionForm.resetFields();
      await refreshList();
    },
    onError: (candidate) => {
      setSuccess("");
      setError(candidate instanceof Error ? candidate.message : t("保存维度项失败"));
    },
  });

  const deleteDimensionMutation = useMutation({
    mutationFn: async (id: string) => {
      const response = await fetchWithAuth(`/api/v1/dimensions/${id}`, {
        method: "DELETE",
      });
      if (!response.ok) throw new Error(await readApiError(response));
      return id;
    },
    onSuccess: async () => {
      setSuccess(t("维度项已删除"));
      await refreshList();
    },
    onError: (candidate) => {
      setSuccess("");
      setError(candidate instanceof Error ? candidate.message : t("删除维度项失败"));
    },
  });

  const removeDimension = useCallback(async (id: string) => {
    setDeletingId(id);
    try {
      await deleteDimensionMutation.mutateAsync(id);
    } finally {
      setDeletingId(null);
    }
  }, [deleteDimensionMutation]);

  const updateStatusMutation = useMutation({
    mutationFn: async ({ item, is_enabled }: { item: DimensionItem; is_enabled: boolean }) => {
      const response = await fetchWithAuth(`/api/v1/dimensions/${item.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ is_enabled }),
      });
      if (!response.ok) throw new Error(await readApiError(response));
      return is_enabled;
    },
    onMutate: ({ item }) => {
      setUpdatingId(item.id);
      setSuccess("");
    },
    onSuccess: async (enabled) => {
      setSuccess(enabled ? t("维度项已启用") : t("维度项已禁用"));
      await refreshList();
    },
    onError: (candidate) => {
      setSuccess("");
      setError(candidate instanceof Error ? candidate.message : t("更新维度项状态失败"));
    },
    onSettled: () => setUpdatingId(null),
  });

  const toggleDimensionStatus = useCallback((item: DimensionItem) => {
    updateStatusMutation.mutate({ item, is_enabled: !item.is_enabled });
  }, [updateStatusMutation]);

  const handleQuery = () => {
    // 每次点击「查询」都强制触发一次接口请求：searchNonce 作为 queryKey 的一部分自增，
    // 即便关键词/分页均未变化（旧实现仅 refetchQueries，目标 key 已被 react-query 缓存时
    // 会短路不发请求）也会产生新 key 重新拉取；关键词/状态照常提交并回到第 1 页。
    setSearchKeyword(keywordInput);
    setStatusFilter(statusFilterInput);
    setPagination((prev) => ({ ...prev, current: 1 }));
    setSearchNonce((n) => n + 1);
  };

  const rawItems = useMemo(() => listQuery.data?.items ?? [], [listQuery.data?.items]);
  const items = useMemo(() => {
    const total = listQuery.data?.total ?? 0;
    if (rawItems.length > paginationPageSize && rawItems.length === total) {
      const start = (paginationCurrent - 1) * paginationPageSize;
      return rawItems.slice(start, start + paginationPageSize);
    }
    return rawItems;
  }, [listQuery.data?.total, paginationCurrent, paginationPageSize, rawItems]);
  const listError = listQuery.error instanceof Error ? listQuery.error.message : "";

  // 全局智能助手页面上下文：维度管理
  const selectedTypeNode = selectedTypeId ? findType(typeTreeQuery.data ?? [], selectedTypeId) : null;
  useAssistantPageContext({
    page_title: "维度管理",
    summary: editingDimension
      ? `正在编辑维度项「${editingDimension.name}」（编码：${editingDimension.code}，类型：${editingDimension.type_name || editingDimension.dimension_type}）`
      : selectedTypeNode
        ? `正在查看维度类型「${selectedTypeNode.name}」（编码：${selectedTypeNode.code}，共 ${items.length} 个维度项）`
        : `维度管理页面，共 ${items.length} 个维度项，可管理维度类型与维度项`,
    data: editingDimension
      ? {
          dimension_id: editingDimension.id,
          code: editingDimension.code,
          name: editingDimension.name,
          dimension_type: editingDimension.dimension_type,
          type_id: editingDimension.type_id,
          type_name: editingDimension.type_name,
          is_enabled: editingDimension.is_enabled,
          description: editingDimension.description,
        }
      : selectedTypeNode
        ? {
            type_id: selectedTypeNode.id,
            code: selectedTypeNode.code,
            name: selectedTypeNode.name,
            item_count: items.length,
          }
        : { total: items.length },
  });

  useToastFeedback({
    errorMessage: error || listError,
    successMessage: success,
    clearError: () => setError(""),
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
    let nextHeight = Math.floor(window.innerHeight - anchorTop - DIMENSIONS_TABLE_FALLBACK_RESERVE);
    // 站点级样式（globals.css）把表格锚点拉伸为撑满白卡的 flex 列，旧公式
    // wrapper.height - body.height 会把拉伸空白误算成外围高度，导致表体被钳在
    // 最小值、未占满剩余空间就出现纵向滚动条；改用统一测量工具按实际
    // chrome（表头+分页+边框）与滚动容器底边计算，两种布局都稳定收敛
    const measuredHeight = measureTableScrollY(anchor);
    if (measuredHeight !== null) {
      nextHeight = measuredHeight;
    }
    const clampedHeight = Math.max(DIMENSIONS_TABLE_MIN_SCROLL_Y, nextHeight);
    setTableScrollY((previous) => (Math.abs(previous - clampedHeight) <= 1 ? previous : clampedHeight));
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    window.requestAnimationFrame(updateTableScrollY);
  }, [paginationCurrent, paginationPageSize, items.length, listQuery.isFetching, listError, error, success, updateTableScrollY]);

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

  const columns = useMemo<TableColumnsType<DimensionItem>>(() => {
    const baseColumns: TableColumnsType<DimensionItem> = [
      {
        title: t("维度类型"),
        dataIndex: "type_id",
        key: "type_id",
        width: 90,
        ellipsis: { showTitle: true },
        render: (value: string | null) => typeName(value, typeTreeQuery.data),
      },
      {
        title: t("维度编码"),
        dataIndex: "code",
        key: "code",
        width: 85,
        ellipsis: { showTitle: true },
      },
      {
        title: t("维度名称"),
        dataIndex: "name",
        key: "name",
        width: 100,
        ellipsis: { showTitle: true },
      },
      {
        title: t("父级"),
        dataIndex: "parent_id",
        key: "parent_id",
        width: 80,
        ellipsis: { showTitle: true },
        render: (value: string | null) => {
          if (!value) return "-";
          const parent = rawItems.find((d) => d.id === value);
          return parent ? `${parent.name}（${parent.code}）` : value;
        },
      },
      {
        title: t("状态"),
        dataIndex: "is_enabled",
        key: "is_enabled",
        width: 85,
        align: "center",
        render: (value: boolean) => (
          <Tag color={value ? "green" : "default"}>{statusLabel(value, t)}</Tag>
        ),
      },
      {
        title: t("排序"),
        dataIndex: "sort_order",
        key: "sort_order",
        width: 65,
        align: "center",
      },
      {
        title: t("更新时间"),
        dataIndex: "update_date",
        key: "update_date",
        width: 150,
        ellipsis: { showTitle: true },
        render: (value: string) => formatDateTime(value),
      },
    ];

    if (canManage) {
      baseColumns.push({
        title: t("操作"),
        key: "actions",
        width: 155,
        fixed: "right",
      render: (_, record) => {
          const deleteLoading = deletingId === record.id;
          const statusLoading = updatingId === record.id;
          const rowBusy = deleteLoading || statusLoading;
          return (
            <ModoActionGroup
              actions={[
                {
                  key: "edit",
                  label: t("编辑"),
                  disabled: rowBusy,
                  onClick: () => openDimensionEdit(record),
                },
                {
                  key: "delete",
                  label: t("删除"),
                  danger: true,
                  loading: deleteLoading,
                  disabled: rowBusy,
                  onClick: () => {
                    Modal.confirm({
                      title: t("删除维度项"),
                      content: `${t("确认删除维度项")} ${record.name}（${record.code}）${t("吗？")}`,
                      okText: t("删除"),
                      cancelText: t("取消"),
                      okButtonProps: { danger: true, loading: deleteLoading },
                      onOk: () => void removeDimension(record.id),
                    });
                  },
                },
                {
                  key: "toggle-status",
                  label: record.is_enabled ? t("禁用") : t("启用"),
                  disabled: rowBusy,
                  onClick: () => toggleDimensionStatus(record),
                },
              ]}
            />
          );
        },
      });
    }

    return baseColumns;
  }, [canManage, deletingId, openDimensionEdit, rawItems, removeDimension, toggleDimensionStatus, typeTreeQuery.data]);

  const renderDimensionCard = (item: DimensionItem) => {
    const deleteLoading = deletingId === item.id;
    const moreMenuItems: MenuProps["items"] = [
      {
        key: "toggle-status",
        label: item.is_enabled ? t("禁用") : t("启用"),
        disabled: deleteLoading,
        onClick: (info) => {
          info.domEvent?.stopPropagation();
          toggleDimensionStatus(item);
        },
      },
      {
        key: "delete",
        label: t("删除"),
        danger: true,
        disabled: deleteLoading,
        onClick: (info) => {
          info.domEvent?.stopPropagation();
          Modal.confirm({
            title: t("删除维度项"),
            content: `${t("确认删除维度项")} ${item.name}（${item.code}）${t("吗？")}`,
            okText: t("删除"),
            cancelText: t("取消"),
            okButtonProps: { danger: true },
            onOk: () => void removeDimension(item.id),
          });
        },
      },
    ];
    const parent = item.parent_id ? rawItems.find((d) => d.id === item.parent_id) : null;
    return (
      <AntCard
        key={item.id}
        className="admin-system-params-param-card"
        size="small"
        hoverable
        onClick={() => openDimensionEdit(item)}
      >
        <div className="admin-system-params-param-card-title flex items-center gap-2 px-4 py-3 border-b border-gray-200">
          <Typography.Text strong className="truncate flex-1">{item.name}</Typography.Text>
          <div className="flex flex-shrink-0 items-center gap-2">
            <Badge status={item.is_enabled ? "success" : "default"} />
            <Typography.Text type="secondary" className="text-xs">{statusLabel(item.is_enabled, t)}</Typography.Text>
          </div>
        </div>
        <Space direction="vertical" size={10} style={{ width: "100%" }} className="px-4 py-3">
          <div className="admin-system-params-param-card-field">
            <Typography.Text type="secondary">{t("维度类型")}</Typography.Text>
            <Typography.Text>{typeName(item.type_id, typeTreeQuery.data)}</Typography.Text>
          </div>
          <div className="admin-system-params-param-card-field">
            <Typography.Text type="secondary">{t("维度编码")}</Typography.Text>
            <Typography.Text className="font-mono text-xs">{item.code}</Typography.Text>
          </div>
          <div className="admin-system-params-param-card-field">
            <Typography.Text type="secondary">{t("父级")}</Typography.Text>
            <Typography.Text ellipsis={{ tooltip: parent ? `${parent.name}（${parent.code}）` : "-" }}>
              {parent ? `${parent.name}（${parent.code}）` : "-"}
            </Typography.Text>
          </div>
          {item.description && (
            <div className="admin-system-params-param-card-field">
              <Typography.Text type="secondary">{t("描述")}</Typography.Text>
              <Typography.Text ellipsis={{ tooltip: item.description }}>
                {item.description}
              </Typography.Text>
            </div>
          )}
          <div className="admin-system-params-param-card-field">
            <Typography.Text type="secondary">{t("排序")}</Typography.Text>
            <Typography.Text>{item.sort_order}</Typography.Text>
          </div>
        </Space>
        <div className="admin-system-params-param-card-actions flex items-center justify-between px-4 py-2 border-t border-gray-200">
          <div />
          <Space size="small" className="shrink-0">
            {canManage ? (
              <>
                <Tooltip title={t("编辑")}>
                  <Button
                    type="text"
                    size="small"
                    disabled={deleteLoading}
                    icon={<LpToolIcon name="edit" size={14} />}
                    onClick={(event) => {
                      event.stopPropagation();
                      openDimensionEdit(item);
                    }}
                  />
                </Tooltip>
                <Dropdown menu={{ items: moreMenuItems }} trigger={["click"]}>
                  <Tooltip title={t("更多")}>
                    <Button
                      type="text"
                      size="small"
                      disabled={deleteLoading}
                      icon={<LpToolIcon name="more" size={14} />}
                      onClick={(event) => event.stopPropagation()}
                    />
                  </Tooltip>
                </Dropdown>
              </>
            ) : null}
          </Space>
        </div>
      </AntCard>
    );
  };

  const skeletonMenu = (
    <div className="admin-system-params-skeleton-menu">
      {[0, 1, 2, 3, 4, 5].map((i) => (
        <div
          key={i}
          className="admin-system-params-skeleton-item"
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
        <p className="text-sm text-[var(--gray-11)]">{t("请先登录后再访问维度管理页面。")}</p>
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
        <p className="text-sm text-[var(--gray-11)]">{t("你没有访问该页面的权限（需要 `dimension.read` 或 `dimension.manage`）。")}</p>
        <Link
          href="/"
          className="inline-flex w-fit items-center justify-center rounded-md border border-[var(--gray-6)] bg-[var(--gray-a2)] px-4 py-2 text-sm font-medium text-[var(--gray-12)] transition hover:bg-[var(--gray-a3)]"
        >
          {t("返回首页")}
        </Link>
      </main>
    );
  }

  const selectedType = selectedTypeId ? findType(typeTreeQuery.data ?? [], selectedTypeId) : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ModoTabs
        type="editable-card"
        hideAdd
        activeKey="list"
        className="modo-page-tabs"
        tabBarExtraContent={
          <Space>
            {canManage && (
              <Button type="primary" onClick={openDimensionCreate}>
                <LpToolIcon name="plus" size={14} /> {t("新建维度项")}
              </Button>
            )}
            {canManage && selectedTypeId !== null ? (
              <Space>
                <Button size="small" onClick={() => selectedType && openTypeEdit(selectedType)}>
                  {t("编辑类型")}
                </Button>
                <Button
                  size="small"
                  danger
                  onClick={() => {
                    Modal.confirm({
                      title: t("删除类型"),
                      content: `${t("确认删除类型")} "${selectedType?.name}" ${t("吗？该类型下不能有维度值。")}`,
                      okText: t("删除"),
                      cancelText: t("取消"),
                      okButtonProps: { danger: true },
                      onOk: () => deleteTypeMutation.mutate(selectedType!.id),
                    });
                  }}
                >
                  {t("删除类型")}
                </Button>
              </Space>
            ) : null}
          </Space>
        }
        items={[
          {
            key: "list",
            label: <>{t("维度管理")}</>,
            closable: false,
            children: (
              <div className="modo-page-card admin_dimensions_list_pane">
        {/* ===== Body Area: Two-column layout ===== */}
        <div ref={containerRef} className="admin-dimensions-page-body">
          {/* Type sidebar (hidden on mobile) */}
          {!isMobile && (
            <div style={{ width: leftPanelWidth, minWidth: 180, maxWidth: 600, flexShrink: 0, display: "flex" }}>
              <AntCard
                className="admin-system-params-sider-card"
                style={{ height: "100%", width: "100%", display: "flex", flexDirection: "column" }}
                styles={{ body: { flex: 1, overflow: "auto", padding: 0 } }}
                actions={canManage ? [
                  <Button type="text" key="add-type" onClick={() => openTypeCreate(null)} style={{ width: "100%", color: "var(--ant-color-primary)" }}>
                    <LpToolIcon name="plus" size={14} /> {t("新建类型")}
                  </Button>,
                ] : undefined}
              >
                {!typeTreeQuery.isLoading && typeTreeQuery.data && typeTreeQuery.data.length > 0 && (
                  <div className="admin-system-params-sider-card-search">
                    <Input
                      className="admin-system-params-search-input"
                      placeholder={t("搜索类型...")}
                      prefix={<LpToolIcon name="search" size={14} />}
                      value={typeSearch}
                      onChange={(e) => setTypeSearch(e.target.value)}
                      allowClear
                      size="small"
                    />
                  </div>
                )}
                {typeTreeQuery.isLoading ? (
                  skeletonMenu
                ) : typeTreeQuery.data && typeTreeQuery.data.length > 0 ? (
                  <>
                    {typeSearch && (
                      <div className="admin-system-params-search-results-count">
                        {`${t("找到")} ${filteredTreeData.length} ${t("个类型")}`}
                      </div>
                    )}
                    <div className="admin-system-params-sider-menu">
                      <Tree
                        showLine
                        selectedKeys={selectedTypeId !== null ? [selectedTypeId] : []}
                        treeData={[
                          {
                            key: "all",
                            title: t("全部维度"),
                          } as DataNode,
                          ...convertToTypeData(filteredTreeData),
                        ]}
                        onSelect={handleTypeClick}
                        style={{ fontSize: 13 }}
                      />
                    </div>
                  </>
                ) : (
                  <div className="admin-system-params-sider-empty">
                    <Empty description={t("暂无类型")} image={Empty.PRESENTED_IMAGE_SIMPLE} />
                  </div>
                )}
              </AntCard>
            </div>
          )}
          {!isMobile && (
            <div
              className="admin-system-params-resize-handle"
              onMouseDown={handleResizeStart}
            >
              <div className="admin-system-params-resize-handle-line" />
            </div>
          )}

          {/* Right Panel: filter + table/card view */}
          <div
            ref={pageCardRef}
            className="admin-system-params-main"
          >
            <div className="admin-filter-bar">
              <Form layout="inline">
                <Form.Item label={t("关键词")} className="admin-filter-keyword-item" style={{ marginBottom: 0 }}>
                  <Input
                    allowClear
                    placeholder={t("搜索维度编码/名称")}
                    value={keywordInput}
                    onChange={(event) => setKeywordInput(event.target.value)}
                    onPressEnter={handleQuery}
                  />
                </Form.Item>
                <Form.Item label={t("状态")} className="admin-filter-keyword-item" style={{ marginBottom: 0 }}>
                  <Select<StatusFilter>
                    value={statusFilterInput}
                    allowClear
                    placeholder={t("全部")}
                    options={[
                      { value: "enabled", label: t("已启用") },
                      { value: "disabled", label: t("已禁用") },
                    ]}
                    onChange={(value) => setStatusFilterInput(value)}
                  />
                </Form.Item>
                <Form.Item style={{ marginBottom: 0, marginRight: 8 }}>
                  <Button
                    htmlType="button"
                    icon={<LpToolIcon name="search" size={14} />}
                    onClick={handleQuery}
                    className="admin-search-btn" loading={listQuery.isFetching}
                  >
                    {t("查询")}
                  </Button>
                </Form.Item>
                {isMobile && (
                  <Form.Item label={t("类型")} style={{ marginBottom: 0 }}>
                    <Select
                      value={typeIdFilter}
                      allowClear
                      placeholder={t("全部类型")}
                      style={{ width: 180 }}
                      options={flattenTypeOptions(typeTreeQuery.data ?? [])}
                      onChange={(value) => {
                        setSelectedTypeId(value ?? null);
                        setTypeIdFilter(value ?? null);
                        setPagination((prev) => ({ ...prev, current: 1 }));
                      }}
                    />
                  </Form.Item>
                )}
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

            {viewMode === "table" ? (
              <div
                ref={tableScrollAnchorRef}
                className="admin-system-params-table-anchor"
                style={{ "--admin-system-params-table-body-min-height": `${tableScrollY}px` } as React.CSSProperties}
              >
                <Table<DimensionItem>
                  rowKey="id"
                  dataSource={items}
                  columns={columns}
                  // 列表始终渲染：查询进行中仅叠加 antd Table 自带居中遮罩，保留现有行，
                  // 接口返回后再更新，避免查询开始时清空表格
                  loading={listQuery.isFetching}
                  tableLayout="fixed"
                  pagination={modoTablePagination({
                    current: pagination.current,
                    pageSize: pagination.pageSize,
                    // 总数按真实结果计数：不再下限钳到 1，空结果时与空态一致显示 0 条
                    total: listQuery.data?.total ?? 0,
                    onChange: (page, pageSize) => {
                      setPagination({ current: page, pageSize });
                    },
                  })}
                  // 各列宽之和 810px：1440 视口下不超过容器可用宽度（约 830px），
                  // 窄屏时由 antd 内部滚动容器横向滚动，避免列被裁切或与固定操作列重叠。
                  scroll={{ x: 810, y: tableScrollY }}
                  locale={{
                    emptyText: (
                      <Empty
                        image={Empty.PRESENTED_IMAGE_SIMPLE}
                        description={t("未找到符合筛选条件的维度项。")}
                      />
                    ),
                  }}
                />
              </div>
            ) : (
              <div className="admin-system-params-card-view">
                {(listQuery.isLoading || listQuery.isFetching) && items.length === 0 ? (
                  <div className="admin-system-params-card-view-state">
                    <Spin />
                  </div>
                ) : items.length === 0 ? (
                  <div className="admin-system-params-card-view-state">
                    <Empty
                      image={Empty.PRESENTED_IMAGE_SIMPLE}
                      description={t("未找到符合筛选条件的维度项。")}
                    />
                  </div>
                ) : (
                  /* 查询/加载期间不清空已有卡片，仅叠加 loading 遮罩，接口返回后再更新数据 */
                  <Spin spinning={listQuery.isFetching} className="admin-card-view-spin">
                    <div className="admin-system-params-card-view-content">
                      <Row gutter={[12, 12]}>
                        {items.map((item) => (
                          <Col key={item.id} xs={24} sm={24} md={12} lg={8} xl={6}>
                            {renderDimensionCard(item)}
                          </Col>
                        ))}
                      </Row>
                    </div>
                  </Spin>
                )}
                <ModoPagination
                  current={paginationCurrent}
                  pageSize={paginationPageSize}
                  total={listQuery.data?.total ?? 0}
                  onChange={(page, pageSize) => {
                    setPagination({ current: page, pageSize });
                  }}
                  style={{ flexShrink: 0, marginTop: "auto" }}
                />
              </div>
            )}
          </div>

          {/* Dimension value create/edit modal */}
          {canManage && (
            <Modal
              title={editingDimension === null ? t("新建维度项") : `${t("编辑维度项")}：${editingDimension.name}（${editingDimension.code}）`}
              open={dimensionEditorOpen}
              forceRender
              onCancel={() => {
                setDimensionEditorOpen(false);
                setEditingDimension(null);
                dimensionForm.resetFields();
              }}
              onOk={() => saveDimensionMutation.mutate()}
              okText={editingDimension === null ? t("创建") : t("保存")}
              cancelText={t("取消")}
              confirmLoading={saveDimensionMutation.isPending}
              destroyOnHidden
            >
              <Form
                form={dimensionForm}
                layout="vertical"
                initialValues={{ is_enabled: true, sort_order: 0 }}
                onFinish={() => saveDimensionMutation.mutate()}
                autoComplete="off"
              >
                <Form.Item
                  label={t("维度类型")}
                  name="type_id"
                  rules={[{ required: true, message: t("请选择维度类型") }]}
                >
                  <Select
                    placeholder={t("请选择维度类型")}
                    showSearch
                    optionFilterProp="label"
                    options={flattenTypeOptions(typeTreeQuery.data ?? [])}
                  />
                </Form.Item>

                <Form.Item
                  label={t("维度编码")}
                  name="code"
                  rules={[
                    { required: true, message: t("请输入维度编码") },
                    { max: 128, message: t("维度编码不能超过 128 位") },
                  ]}
                >
                  <Input placeholder={t("例如 110kv")} />
                </Form.Item>

                <Form.Item
                  label={t("维度名称")}
                  name="name"
                  rules={[
                    { required: true, message: t("请输入维度名称") },
                    { max: 255, message: t("维度名称不能超过 255 位") },
                  ]}
                >
                  <Input placeholder={t("例如 110千伏")} />
                </Form.Item>

                <Form.Item label={t("父级")} name="parent_id">
                  <Select
                    placeholder={t("留空表示顶级节点")}
                    allowClear
                    showSearch
                    optionFilterProp="label"
                    options={rawItems
                      .filter((d) => d.id !== editingDimension?.id)
                      .map((d) => ({ value: d.id, label: `${d.name}（${d.code}）` }))}
                  />
                </Form.Item>

                <Form.Item label={t("描述")} name="description">
                  <Input.TextArea rows={3} placeholder={t("可选")} maxLength={2000} />
                </Form.Item>

                <Form.Item label={t("启用状态")} name="is_enabled">
                  <Select
                    options={[
                      { value: true, label: t("启用") },
                      { value: false, label: t("禁用") },
                    ]}
                  />
                </Form.Item>

                <Form.Item label={t("排序")} name="sort_order">
                  <Input type="number" placeholder="0" />
                </Form.Item>
              </Form>
            </Modal>
          )}

          {/* Type management modal */}
          {canManage && (
            <Modal
              title={editingTypeId === null ? (typeParentId !== null ? t("新建子类型") : t("新建维度类型")) : `${t("编辑类型")}：${typeNameInput}`}
              open={typeEditorOpen}
              onCancel={() => setTypeEditorOpen(false)}
              onOk={() => saveTypeMutation.mutate()}
              okText={editingTypeId === null ? t("创建") : t("保存")}
              cancelText={t("取消")}
              confirmLoading={saveTypeMutation.isPending}
              destroyOnHidden
            >
              <Form layout="vertical" style={{ marginTop: 16 }}>
                <Form.Item label={t("类型编码")} required>
                  <Input
                    placeholder={t("如 voltage_level")}
                    value={typeCodeInput}
                    onChange={(e) => setTypeCodeInput(e.target.value)}
                  />
                </Form.Item>
                <Form.Item label={t("类型名称")} required>
                  <Input
                    placeholder={t("如 电压等级")}
                    value={typeNameInput}
                    onChange={(e) => setTypeNameInput(e.target.value)}
                    onPressEnter={() => saveTypeMutation.mutate()}
                  />
                </Form.Item>
                <Form.Item label={t("父类型")}>
                  <Select
                    placeholder={t("留空表示顶级类型")}
                    allowClear
                    showSearch
                    optionFilterProp="label"
                    value={typeParentId}
                    onChange={(v) => setTypeParentId(v ?? null)}
                    options={getParentOptions()}
                  />
                </Form.Item>
                <Form.Item label={t("排序值")}>
                  <Input
                    type="number"
                    placeholder="0"
                    value={typeSortInput}
                    onChange={(e) => setTypeSortInput(e.target.value)}
                  />
                </Form.Item>
              </Form>
            </Modal>
          )}
        </div>
              </div>
            ),
          },
        ]}
      />
    </div>
  );
}

function typeName(typeId: string | null, types: DimensionTypeTreeItem[] | undefined | null): string {
  if (!typeId) return "-";
  const t = findType(types, typeId);
  return t ? t.name || t.code : "-";
}

function convertToTypeData(types: DimensionTypeTreeItem[] | undefined | null): DataNode[] {
  if (!Array.isArray(types)) return [];
  return types.map((t) => ({
    key: t.id,
    title: t.name || t.code,
    children: t.children ? convertToTypeData(t.children) : [],
  }));
}

function formatDateTime(value: string): string {
  const date = new Date(value);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  const seconds = String(date.getSeconds()).padStart(2, "0");
  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
}