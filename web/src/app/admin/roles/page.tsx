"use client";

import { LpToolIcon } from "@/lib/lp-tool-icons";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  Card,
  Col,
  Dropdown,
  Empty,
  Form,
  Input,
  Modal,
  Row,
  Space,
  Spin,
  Table,
  Tag,
  Tooltip,
  TreeSelect,
  Typography,
  type CardProps,
  type MenuProps,
} from "antd";

import type { ColumnsType } from "antd/es/table";
import type { CSSProperties, ComponentType, RefAttributes } from "react";

import { useI18n } from "@/lib/i18n";
import { ModoTabs } from "@/components/biz/modo-tabs";
import { ModoPagination, modoTablePagination } from "@/components/biz/modo-pagination";
import { ModoActionGroup } from "@/components/biz/modo-action-group";
import { useAuth } from "@/components/auth-provider";
import { useAssistantPageContext } from "@/components/assistant/assistant-context";
import { useToastFeedback } from "@/hooks/use-toast-feedback";
import { useTopicSubscription } from "@/hooks/use-topic-subscription";
import { useMobileDetection } from "@/hooks/use-mobile-detection";
import { ApiError, readApiError } from "@/lib/api";
import { measureTableScrollY } from "@/lib/table-scroll-y";
import type { DataNode } from "antd/es/tree";
import type { MenuItem, RoleItem } from "@/types/auth";

const AntCard = Card as unknown as ComponentType<CardProps & RefAttributes<HTMLDivElement>>;

type RolesWithMenusResponse = {
  roles: RoleItem[];
  roles_total: number;
  menus: MenuItem[];
  menus_total: number;
};

/** 「新建 / 编辑角色」弹窗：只含角色自身属性。 */
type RoleFormValues = {
  code: string;
  name: string;
};

/** 「分配权限」弹窗：只含菜单与操作权限（按钮级）。 */
type RolePermissionFormValues = {
  menu_ids: string[];
};

const EMPTY_FORM: RoleFormValues = {
  code: "",
  name: "",
};

const EMPTY_PERMISSION_FORM: RolePermissionFormValues = {
  menu_ids: [],
};

const ROLE_TABLE_MIN_SCROLL_Y = 180;
const ROLE_TABLE_FALLBACK_RESERVE = 220;

export default function AdminRolesPage() {
  const { t, menuLabel } = useI18n();
  const { user, initializing, fetchWithAuth, hasPermission } = useAuth();
  const queryClient = useQueryClient();
  const isMobile = useMobileDetection();
  const [form] = Form.useForm<RoleFormValues>();
  // 权限分配用独立表单实例：与角色属性表单分开渲染（两个弹窗可各自独立校验/重置）
  const [permissionForm] = Form.useForm<RolePermissionFormValues>();

  const [keywordInput, setKeywordInput] = useState("");
  const [searchKeyword, setSearchKeyword] = useState("");
  // 手动刷新计数：每次点击「查询」都自增并作为查询 key 的一部分，强制走一次接口，
  // 即使关键词/分页未变化、或目标结果此前已被 react-query 缓存，也不会被缓存短路。
  const [searchNonce, setSearchNonce] = useState(0);
  const [pagination, setPagination] = useState({ current: 1, pageSize: 20 });

  const [error, setError] = useState<ApiError | null>(null);
  const [success, setSuccess] = useState("");
  const [roleCodeValidationError, setRoleCodeValidationError] = useState("");
  const [editingRole, setEditingRole] = useState<RoleItem | null>(null);
  const [deletingRoleId, setDeletingRoleId] = useState<string | null>(null);
  const [savingRoleId, setSavingRoleId] = useState<string | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  // 「分配权限」独立弹窗：与「编辑角色」拆成两个入口，
  // 避免改角色名时误把菜单/操作权限一起提交（反之亦然）。
  const [permissionDialogOpen, setPermissionDialogOpen] = useState(false);
  const [editingPermissionRole, setEditingPermissionRole] = useState<RoleItem | null>(null);
  const roleCodeCheckTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const [tableScrollY, setTableScrollY] = useState(ROLE_TABLE_MIN_SCROLL_Y);
  const tableScrollAnchorRef = useRef<HTMLDivElement | null>(null);
  const viewMode: "table" | "card" = isMobile ? "card" : "table";
  const pageCardRef = useRef<HTMLDivElement | null>(null);

  const canRead = hasPermission("role.read") || hasPermission("role.manage");
  const canManage = hasPermission("role.manage");
  const { current: paginationCurrent, pageSize: paginationPageSize } = pagination;

  const trimmedKeyword = searchKeyword.trim();
  const rolesQueryParams = useMemo(() => {
    const params = new URLSearchParams();
    params.set("limit", String(paginationPageSize));
    params.set("offset", String((paginationCurrent - 1) * paginationPageSize));
    if (trimmedKeyword) {
      params.set("keyword", trimmedKeyword);
    }
    return params.toString();
  }, [paginationCurrent, paginationPageSize, trimmedKeyword]);
  const rolesQueryUrl = `/api/v1/admin/roles-with-menus?${rolesQueryParams}`;

  const loadRolesWithMenus = useCallback(async () => {
    const response = await fetchWithAuth(rolesQueryUrl);
    if (!response.ok) throw new Error(await readApiError(response));
    return (await response.json()) as RolesWithMenusResponse;
  }, [fetchWithAuth, rolesQueryUrl]);

  const rolesQuery = useQuery({
    // searchNonce 作为 queryKey 的一部分：每次点击「查询」自增，即使关键词/分页均未变化
    // 也会产生新 key 强制重新拉取；首个元素仍是 "admin.roles"，不影响失效/刷新逻辑
    queryKey: ["admin.roles", rolesQueryParams, searchNonce],
    queryFn: loadRolesWithMenus,
    enabled: !!user && canRead,
    // 查询键随 searchNonce 变化：保留上一份数据作占位，避免每次点击查询时列表闪空
    placeholderData: (previousData) => previousData,
  });

  useTopicSubscription(
    "admin.roles",
    useCallback(() => {
      if (!user || !canRead) return;
      void queryClient.invalidateQueries({ queryKey: ["admin.roles"] });
    }, [canRead, queryClient, user]),
  );

  // 权限码清单(供角色「权限码」多选下拉)
  const permissionsQuery = useQuery({
    queryKey: ["admin.permissions"],
    queryFn: async () => {
      const response = await fetchWithAuth("/api/v1/admin/permissions");
      if (!response.ok) throw new Error(await readApiError(response));
      const data = (await response.json()) as { items?: { id: number; code: string; name: string; label: string; module: string }[] };
      return data.items ?? [];
    },
    enabled: !!user && canRead,
    staleTime: 5 * 60 * 1000,
  });

  useTopicSubscription(
    "admin.menus",
    useCallback(() => {
      if (!user || !canRead) return;
      void queryClient.invalidateQueries({ queryKey: ["admin.roles"] });
    }, [canRead, queryClient, user]),
  );

  const roles = useMemo(() => rolesQuery.data?.roles ?? [], [rolesQuery.data?.roles]);
  const menus = useMemo(() => rolesQuery.data?.menus ?? [], [rolesQuery.data?.menus]);

  // 全局智能助手页面上下文：角色管理
  const activeRole = editingRole ?? editingPermissionRole;
  useAssistantPageContext({
    page_title: "角色管理",
    summary: activeRole
      ? `正在查看角色「${activeRole.name}」（编码：${activeRole.code}，权限数：${activeRole.permission_codes.length}，菜单数：${activeRole.menu_ids.length}）`
      : `角色管理页面，共 ${roles.length} 个角色，可管理角色及其权限与菜单`,
    data: activeRole
      ? {
          role_id: activeRole.id,
          code: activeRole.code,
          name: activeRole.name,
          permission_codes: activeRole.permission_codes,
          menu_ids: activeRole.menu_ids,
        }
      : { total: roles.length },
  });

  const refreshData = async () => {
    await queryClient.refetchQueries({ queryKey: ["admin.roles"] });
  };

  const createRoleMutation = useMutation({
    mutationFn: async (values: RoleFormValues) => {
      const response = await fetchWithAuth("/api/v1/admin/roles", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(values),
      });
      if (!response.ok) throw new Error(await readApiError(response));
      return response.json() as Promise<RoleItem>;
    },
    onSuccess: async () => {
      setSuccess(t("角色已创建"));
      setError(null);
      form.resetFields();
      setDialogOpen(false);
      setEditingRole(null);
      await refreshData();
    },
    onError: (candidate) => {
      setSuccess("");
      setError(new ApiError(candidate instanceof Error ? candidate.message : t("创建角色失败")));
    },
  });

  const updateRoleMutation = useMutation({
    mutationFn: async ({ roleId, payload }: {
      roleId: string;
      // 字段均可选：后端 PATCH 对 None 字段视为「不修改」，
      // 因此「编辑角色」只传 name、「分配权限」只传 menu_ids/permission_codes。
      payload: { name?: string; menu_ids?: string[]; permission_codes?: string[] };
    }) => {
      const response = await fetchWithAuth(`/api/v1/admin/roles/${roleId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!response.ok) throw new Error(await readApiError(response));
      return response.json() as Promise<RoleItem>;
    },
    onMutate: ({ roleId }) => {
      setSavingRoleId(roleId);
      setError(null);
      setSuccess("");
    },
    onSuccess: async () => {
      setSuccess(t("角色已更新"));
      setDialogOpen(false);
      setPermissionDialogOpen(false);
      setEditingRole(null);
      setEditingPermissionRole(null);
      form.resetFields();
      permissionForm.resetFields();
      await refreshData();
    },
    onError: (candidate) => {
      setSuccess("");
      setError(new ApiError(candidate instanceof Error ? candidate.message : t("更新角色失败")));
    },
    onSettled: () => setSavingRoleId(null),
  });

  const deleteRoleMutation = useMutation({
    mutationFn: async (roleId: string) => {
      const response = await fetchWithAuth(`/api/v1/admin/roles/${roleId}`, { method: "DELETE" });
      if (!response.ok) throw new Error(await readApiError(response));
      return response.json() as Promise<{ message: string }>;
    },
    onMutate: (roleId) => {
      setDeletingRoleId(roleId);
      setError(null);
      setSuccess("");
    },
    onSuccess: async () => {
      setSuccess(t("角色已删除"));
      if (editingRole && deletingRoleId === editingRole.id) {
        setDialogOpen(false);
        setEditingRole(null);
        form.resetFields();
      }
      await refreshData();
    },
    onError: (candidate) => {
      setSuccess("");
      setError(new ApiError(candidate instanceof Error ? candidate.message : t("删除角色失败")));
    },
    onSettled: () => setDeletingRoleId(null),
  });

  const menuTreeOptions = useMemo(() => {
    // 2026-11-09 权限策略调整：接口层不再做权限码校验，角色配置只保留菜单级。
    // 树 = 目录 + 页面；按钮行（type=button）不展示——勾选页面即按模块前缀
    // 自动授予该页面的全部操作权限码（提交时推导），无需逐个按钮配置。
    // 菜单 value=menu:<id>, 提交/回显时按前缀分拆。
    const childrenByParent = new Map<string | null, MenuItem[]>();
    for (const menu of menus) {
      if (menu.type === "button") continue;
      const parentKey = menu.parent_id ?? "__root__";
      const group = childrenByParent.get(parentKey) ?? [];
      group.push(menu);
      childrenByParent.set(parentKey, group);
    }

    for (const group of childrenByParent.values()) {
      group.sort((a, b) => a.sort_order - b.sort_order);
    }

    function buildNodes(parentKey: string | null): DataNode[] {
      const key = parentKey === null ? "__root__" : parentKey;
      const children = childrenByParent.get(key) ?? [];
      return children.map((menu) => {
        const isDir = menu.type === "directory";
        // 菜单名来自后端中文 name，按当前语言查 code / 中文名译文（LP-188）。
        const menuText = menuLabel(menu.code, menu.name);
        const label = isDir ? `📁 ${menuText}` : `📄 ${menuText}`;
        const subChildren = buildNodes(menu.id);
        return {
          title: label,
          value: `menu:${menu.id}`,
          key: menu.id,
          selectable: true,
          children: subChildren.length > 0 ? subChildren : undefined,
        };
      });
    }

    return buildNodes(null);
  }, [menus, menuLabel]);

  const menuLabelById = useMemo(() => {
    return new Map(menus.map((menu) => [menu.id, menuLabel(menu.code, menu.name)]));
  }, [menus, menuLabel]);

  /** 菜单超出折叠数量时的后缀：中文「等 N 个」，英文「and N more」（LP-188）。 */
  const menuMoreText = useCallback(
    (count: number) => t("等 {count} 个").replace("{count}", String(count)),
    [t],
  );

  const validateRoleCodeFormat = useCallback((roleCode: string): string | null => {
    const trimmedCode = roleCode.trim();
    if (!trimmedCode) return null;

    const validPattern = /^[a-zA-Z0-9_.-]+$/;
    if (!validPattern.test(trimmedCode)) {
      return t("角色编码只能包含英文字母、数字、下划线、点和短横线");
    }

    return null;
  }, []);

  const checkRoleCodeAvailability = useCallback(async (roleCode: string) => {
    try {
      const params = new URLSearchParams({
        limit: "20",
        offset: "0",
        keyword: roleCode,
      });
      const response = await fetchWithAuth(`/api/v1/admin/roles?${params.toString()}`);
      if (!response.ok) {
        return { available: true, message: "" };
      }
      const data = (await response.json()) as { items?: RoleItem[] };
      const existingRole = data.items?.some(
        (role) => role.code.trim().toLowerCase() === roleCode.trim().toLowerCase(),
      );
      return {
        available: !existingRole,
        message: existingRole ? t("角色编码已存在，请更换后重试") : "",
      };
    } catch {
      return { available: true, message: "" };
    }
  }, [fetchWithAuth]);

  const handleRoleCodeChange = useCallback((value: string) => {
    if (roleCodeCheckTimeoutRef.current) {
      clearTimeout(roleCodeCheckTimeoutRef.current);
    }

    const formatError = validateRoleCodeFormat(value);
    if (formatError) {
      setRoleCodeValidationError(formatError);
      return;
    }

    const trimmedValue = value.trim();
    if (!trimmedValue) {
      setRoleCodeValidationError("");
      return;
    }

    roleCodeCheckTimeoutRef.current = setTimeout(async () => {
      const result = await checkRoleCodeAvailability(trimmedValue);
      setRoleCodeValidationError(result.available ? "" : result.message);
    }, 500);
  }, [checkRoleCodeAvailability, validateRoleCodeFormat]);

  const closeDialog = useCallback(() => {
    if (createRoleMutation.isPending || updateRoleMutation.isPending) return;
    setEditingRole(null);
    setDialogOpen(false);
    setRoleCodeValidationError("");
    form.resetFields();
  }, [createRoleMutation.isPending, form, updateRoleMutation.isPending]);

  const closePermissionDialog = useCallback(() => {
    if (updateRoleMutation.isPending) return;
    setEditingPermissionRole(null);
    setPermissionDialogOpen(false);
    permissionForm.resetFields();
  }, [permissionForm, updateRoleMutation.isPending]);

  const startCreate = useCallback(() => {
    setError(null);
    setSuccess("");
    setRoleCodeValidationError("");
    setEditingRole(null);
    form.setFieldsValue(EMPTY_FORM);
    setDialogOpen(true);
  }, [form]);

  /** 编辑角色：只填角色自身属性（编码只读、名称可改），不含权限。 */
  const startEditRole = useCallback((role: RoleItem) => {
    setError(null);
    setSuccess("");
    setRoleCodeValidationError("");
    setEditingRole(role);
    form.setFieldsValue({ code: role.code, name: role.name });
    setDialogOpen(true);
  }, [form]);

  /**
   * 分配权限：只处理「菜单」一级（2026-11-09 权限策略调整）。
   *
   * 勾选值统一用 `menu:<id>` 表示菜单行（目录/页面/按钮）；权限码不再单独勾选，
   * 提交时按勾选的菜单自动推导后随 menu_ids 一起双写（role_menus / role_permissions）。
   */
  const startEditPermissions = useCallback((role: RoleItem) => {
    setError(null);
    setSuccess("");
    const menuVals = (role.menu_ids ?? []).map((mid) => `menu:${mid}`);
    setEditingPermissionRole(role);
    permissionForm.setFieldsValue({ menu_ids: [...new Set(menuVals)] });
    setPermissionDialogOpen(true);
  }, [permissionForm]);

  /** 提交「新建 / 编辑角色」：只发角色自身属性。 */
  const submitRole = useCallback(async () => {
    setError(null);
    setSuccess("");

    try {
      const values = await form.validateFields();
      const payload: RoleFormValues = {
        code: values.code.trim(),
        name: values.name.trim(),
      };
      const formatError = validateRoleCodeFormat(payload.code);
      if (formatError) {
        setRoleCodeValidationError(formatError);
        return;
      }

      if (editingRole) {
        // 只提交 name：menu_ids / permission_codes 一律不传，
        // 后端对 None 字段视为「不修改」，因此编辑角色不会把已有权限清空。
        updateRoleMutation.mutate({
          roleId: editingRole.id,
          payload: { name: payload.name },
        });
      } else {
        const availabilityCheck = await checkRoleCodeAvailability(payload.code);
        if (!availabilityCheck.available) {
          setRoleCodeValidationError(availabilityCheck.message);
          return;
        }
        // 新建时不带菜单/权限（后端默认为空列表），权限创建后经「分配权限」授予。
        createRoleMutation.mutate(payload);
      }
    } catch (candidate) {
      if (
        candidate
        && typeof candidate === "object"
        && "errorFields" in candidate
        && Array.isArray((candidate as { errorFields?: unknown }).errorFields)
      ) {
        return;
      }

      const nextError = candidate instanceof Error ? candidate.message : t("提交失败，请稍后重试");
      setError(new ApiError(nextError));
    }
  }, [checkRoleCodeAvailability, createRoleMutation, editingRole, form, updateRoleMutation, validateRoleCodeFormat]);

  /** 提交「分配权限」：只发 menu_ids，权限码按勾选菜单自动推导。 */
  const submitPermissions = useCallback(async () => {
    setError(null);
    setSuccess("");
    if (!editingPermissionRole) return;

    try {
      const values = await permissionForm.validateFields();
      const checkedValues: string[] = values.menu_ids ?? [];
      const menuIds = checkedValues
        .filter((v) => v.startsWith("menu:"))
        .map((v) => v.slice("menu:".length));
      const menuById = new Map(menus.map((m) => [m.id, m]));

      // 权限码自动推导（角色配置只保留菜单级，权限码不再单独勾选）：
      // - 勾选的菜单/按钮行自带 permission_code → 直接带上；
      // - 页面菜单（type=menu）再按模块前缀补齐该模块全部权限码，
      //   等价于原「叶子菜单下挂模块权限码」的勾选效果。
      const permsByModule = new Map<string, string[]>();
      for (const item of permissionsQuery.data ?? []) {
        const mod = item.module || "";
        permsByModule.set(mod, [...(permsByModule.get(mod) ?? []), item.code]);
      }
      const derivedPerms = new Set<string>();
      for (const mid of menuIds) {
        const menu = menuById.get(mid);
        if (!menu?.permission_code) continue;
        derivedPerms.add(menu.permission_code);
        if (menu.type === "menu") {
          for (const code of permsByModule.get(menu.permission_code.split(".")[0]) ?? []) {
            derivedPerms.add(code);
          }
        }
      }

      updateRoleMutation.mutate({
        roleId: editingPermissionRole.id,
        payload: {
          menu_ids: menuIds,
          permission_codes: [...derivedPerms],
        },
      });
    } catch (candidate) {
      if (
        candidate
        && typeof candidate === "object"
        && "errorFields" in candidate
        && Array.isArray((candidate as { errorFields?: unknown }).errorFields)
      ) {
        return;
      }

      const nextError = candidate instanceof Error ? candidate.message : t("提交失败，请稍后重试");
      setError(new ApiError(nextError));
    }
  }, [editingPermissionRole, menus, permissionForm, permissionsQuery.data, updateRoleMutation]);

  const handleKeywordChange = (value: string) => {
    setKeywordInput(value);
  };

  const handleSearch = () => {
    // 每次点击「查询」都强制触发一次接口请求：
    // searchNonce 作为 queryKey 的一部分自增，保证即便关键词/分页均未变化（旧实现只对
    // 这种情况 refetchQueries，且目标 key 若已被 react-query 缓存会短路不发请求）也会
    // 产生新 key 重新拉取；关键词/分页照常提交并回到第 1 页。
    setSearchKeyword(keywordInput);
    setPagination((prev) => ({ ...prev, current: 1 }));
    setSearchNonce((n) => n + 1);
  };

  const queryError = useMemo<ApiError | null>(() => rolesQuery.error instanceof Error ? new ApiError(rolesQuery.error.message) : null, [rolesQuery.error]);
  const apiError = error || queryError;

  useToastFeedback({
    errorMessage: apiError,
    successMessage: success,
    clearError: () => setError(null),
    clearSuccess: () => setSuccess(""),
  });

  const columns = useMemo<ColumnsType<RoleItem>>(() => {
    const base: ColumnsType<RoleItem> = [
      {
        title: t("角色编码"),
        dataIndex: "code",
        width: 140,
        render: (value: string) => (
          <Typography.Text code type="secondary">
            {value}
          </Typography.Text>
        ),
      },
      {
        title: t("角色名称"),
        dataIndex: "name",
        width: 140,
        render: (value: string) => <Typography.Text strong>{value}</Typography.Text>,
      },
      {
        title: t("菜单权限"),
        dataIndex: "menu_ids",
        // 不设置固定宽度：在 tableLayout="fixed" 下作为弹性列吸收表格富余宽度，
        // 使「角色编码」「角色名称」「操作」等固定宽度列不随窗口缩放而变化。
        render: (value: string[]) => {
          if (!value || value.length === 0) {
            return <Typography.Text type="secondary">{t("未绑定菜单")}</Typography.Text>;
          }
          const menuLabels = value.map((menuId) => menuLabelById.get(menuId) ?? String(menuId));
          const separator = t("、");
          const shown = menuLabels.slice(0, 3);
          const rest = menuLabels.slice(3);
          return (
            <Space size={4} wrap>
              {shown.map((label) => (
                <Tooltip key={label} title={label}>
                  <Tag style={{ marginInlineEnd: 0 }}>{label}</Tag>
                </Tooltip>
              ))}
              {rest.length > 0 ? (
                <Tooltip title={rest.join(separator)}>
                  <Tag color="default" style={{ marginInlineEnd: 0, color: "var(--ant-color-text-secondary)" }}>
                    +{rest.length}
                  </Tag>
                </Tooltip>
              ) : null}
            </Space>
          );
        },
      },
    ];

    if (canManage) {
      base.push({
        title: t("操作"),
        key: "actions",
        fixed: "right",
        // 权限/编辑/删除三个按钮总宽约 159px，加上单元格左右内边距需 ≥169px，
        // 160px 会导致「删除」按钮向右溢出被裁切（LP-310）。
        width: 190,
        render: (_, role) => {
          const isDeleting = deletingRoleId === role.id;
          const isSaving = savingRoleId === role.id;
          const rowBusy = isDeleting || isSaving || createRoleMutation.isPending || updateRoleMutation.isPending;

          // 操作列按线路管理页（power-lines）模式：最多 2 个按钮直接展示，
          // 多余的收进「⋯」三点下拉（删除为破坏性操作，放下拉并标红）。
          return (
            <Space size={4}>
              {/* 权限分配是角色管理的核心动作，单独前置并用主色 link 突出 */}
              <Button
                type="link"
                size="small"
                icon={<LpToolIcon name="key" size={14} />}
                disabled={rowBusy}
                onClick={() => startEditPermissions(role)}
              >
                {t("权限")}
              </Button>
              <ModoActionGroup
                actions={[
                  {
                    key: "edit",
                    label: t("编辑"),
                    disabled: rowBusy,
                    onClick: () => startEditRole(role),
                  },
                  {
                    key: "delete",
                    label: t("删除"),
                    icon: <LpToolIcon name="delete" size={14} />,
                    danger: true,
                    disabled: rowBusy,
                    onClick: () => {
                      Modal.confirm({
                        title: `${t("确认删除角色")} ${role.code} ${t("吗？")}`,
                        content: t("删除后无法恢复，请谨慎操作。"),
                        okText: t("删除"),
                        cancelText: t("取消"),
                        okButtonProps: { danger: true, loading: isDeleting },
                        onOk: () => deleteRoleMutation.mutate(role.id),
                      });
                    },
                  },
                ]}
              />
            </Space>
          );
        },
      });
    }

    return base;
  }, [t, canManage, createRoleMutation.isPending, deletingRoleId, deleteRoleMutation, menuLabelById, savingRoleId, startEditRole, startEditPermissions, updateRoleMutation.isPending]);

  const renderRoleCard = (role: RoleItem) => {
    const isDeleting = deletingRoleId === role.id;
    const isSaving = savingRoleId === role.id;
    const rowBusy = isDeleting || isSaving || createRoleMutation.isPending || updateRoleMutation.isPending;
    const menuLabels = role.menu_ids.length > 0
      ? role.menu_ids.map((menuId) => menuLabelById.get(menuId) ?? String(menuId))
      : [];
    const separator = t("、");
    const fullText = menuLabels.length > 0 ? menuLabels.join(separator) : t("未绑定菜单");
    const moreMenuItems: MenuProps["items"] = [
      {
        key: "view-menus",
        label: t("查看菜单"),
        disabled: menuLabels.length === 0,
        onClick: (info) => {
          info.domEvent?.stopPropagation();
          Modal.info({
            title: `${t("角色菜单：")}${role.name}（${role.code}）`,
            content: (
              <Space direction="vertical" size={6} style={{ width: "100%" }}>
                {menuLabels.length > 0 ? (
                  menuLabels.map((label) => (
                    <Typography.Text key={label}>{label}</Typography.Text>
                  ))
                ) : (
                  <Typography.Text type="secondary">{t("未绑定菜单")}</Typography.Text>
                )}
              </Space>
            ),
            okText: t("知道了"),
          });
        },
      },
      {
        key: "delete",
        label: t("删除"),
        danger: true,
        disabled: rowBusy,
        onClick: (info) => {
          info.domEvent?.stopPropagation();
          Modal.confirm({
            title: `${t("确认删除角色")} ${role.code} ${t("吗？")}`,
            content: t("删除后无法恢复，请谨慎操作。"),
            okText: t("删除"),
            cancelText: t("取消"),
            okButtonProps: { danger: true, loading: isDeleting },
            onOk: () => deleteRoleMutation.mutate(role.id),
          });
        },
      },
    ];

    return (
      <AntCard
        key={role.id}
        className="admin-roles-role-card"
        size="small"
        hoverable
        onClick={() => startEditRole(role)}
        title={
          <Space className="min-w-0" size={8}>
            <Typography.Text strong ellipsis={{ tooltip: role.name }}>
              {role.name}
            </Typography.Text>
            <Typography.Text type="secondary" ellipsis={{ tooltip: role.code }}>
              {role.code}
            </Typography.Text>
          </Space>
        }
      >
        <Space direction="vertical" size={10} style={{ width: "100%" }} className="px-4 py-3">
          <div className="admin-roles-role-card-field">
            <Typography.Text type="secondary">{t("角色编码")}</Typography.Text>
            <Typography.Text ellipsis={{ tooltip: role.code }}>
              {role.code}
            </Typography.Text>
          </div>
          <div className="admin-roles-role-card-field">
            <Typography.Text type="secondary">{t("角色名称")}</Typography.Text>
            <Typography.Text ellipsis={{ tooltip: role.name }}>
              {role.name}
            </Typography.Text>
          </div>
          <div className="admin-roles-role-card-field">
            <Typography.Text type="secondary">{t("菜单")}</Typography.Text>
            <Typography.Text
              title={fullText}
              ellipsis={{ tooltip: fullText }}
            >
              {menuLabels.length > 5
                ? `${menuLabels.slice(0, 5).join(separator)} ${menuMoreText(menuLabels.length)}`
                : fullText}
            </Typography.Text>
          </div>
        </Space>
        <div className="admin-roles-role-card-actions flex items-center justify-between px-4 py-2 border-t border-gray-200">
          <div />
          <Space size="small" className="shrink-0">
            {canManage ? (
              <>
                <Tooltip title={t("编辑")}>
                  <Button
                    type="text"
                    size="small"
                    icon={<LpToolIcon name="edit" size={14} />}
                    disabled={rowBusy}
                    onClick={(event) => {
                      event.stopPropagation();
                      startEditRole(role);
                    }}
                  />
                </Tooltip>
                <Tooltip title={t("分配权限")}>
                  <Button
                    type="text"
                    size="small"
                    icon={<LpToolIcon name="key" size={14} />}
                    disabled={rowBusy}
                    onClick={(event) => {
                      event.stopPropagation();
                      startEditPermissions(role);
                    }}
                  />
                </Tooltip>
                <Dropdown menu={{ items: moreMenuItems }} trigger={["click"]}>
                  <Tooltip title={t("更多")}>
                    <Button
                      type="text"
                      size="small"
                      icon={<LpToolIcon name="more" size={14} />}
                      disabled={rowBusy}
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

  const updateTableScrollY = useCallback(() => {
    if (typeof window === "undefined") {
      return;
    }
    const anchor = tableScrollAnchorRef.current;
    if (!anchor) {
      return;
    }

    const anchorTop = anchor.getBoundingClientRect().top;
    let nextHeight = Math.floor(window.innerHeight - anchorTop - ROLE_TABLE_FALLBACK_RESERVE);
    // 站点级样式（globals.css）把表格锚点拉伸为撑满白卡的 flex 列，旧公式
    // wrapper.height - body.height 会把拉伸空白误算成外围高度，导致表体被钳在
    // 最小值、未占满剩余空间就出现纵向滚动条；改用统一测量工具按实际
    // chrome（表头+分页+边框）与滚动容器底边计算，两种布局都稳定收敛
    const measuredHeight = measureTableScrollY(anchor);
    if (measuredHeight !== null) {
      nextHeight = measuredHeight;
    }

    const clampedHeight = Math.max(ROLE_TABLE_MIN_SCROLL_Y, nextHeight);
    setTableScrollY((previous) => (Math.abs(previous - clampedHeight) <= 1 ? previous : clampedHeight));
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    window.requestAnimationFrame(updateTableScrollY);
  }, [apiError, paginationCurrent, paginationPageSize, roles.length, rolesQuery.isFetching, updateTableScrollY]);

  useEffect(() => {
    return () => {
      if (roleCodeCheckTimeoutRef.current) {
        clearTimeout(roleCodeCheckTimeoutRef.current);
      }
    };
  }, []);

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
        <p className="text-sm text-[var(--gray-11)]">{t("请先登录后再访问角色管理页面。")}</p>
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
        <p className="text-sm text-[var(--gray-11)]">{t("你没有访问该页面的权限（需要 `role.read`）。")}</p>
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
          canManage ? (
            <Button type="primary" onClick={startCreate}>
              {t("新建角色")}
            </Button>
          ) : null
        }
        items={[
          {
            key: "list",
            label: <>{t("角色管理")}</>,
            closable: false,
            children: (
              <div ref={pageCardRef} className="modo-page-card admin_roles_list_pane">
                {viewMode === "card" ? (
                  <div className="admin-filter-bar">
                    <Form layout="inline">
                      <Form.Item label={t("关键词")} className="admin-filter-keyword-item" style={{ marginBottom: 0 }}>
                        <Input
                          allowClear
                          placeholder={t("按角色编码/名称/菜单搜索")}
                          value={keywordInput}
                          onChange={(event) => handleKeywordChange(event.target.value)}
                          onPressEnter={handleSearch}
                        />
                      </Form.Item>
                      <Form.Item style={{ marginBottom: 0, marginRight: 8 }}>
                        <Button
                          icon={<LpToolIcon name="search" size={14} />}
                          onClick={handleSearch}
                          className="admin-search-btn" loading={rolesQuery.isFetching}
                        >
                          {t("查询")}
                        </Button>
                      </Form.Item>
                    </Form>
                  </div>
                ) : (
                  <div className="admin-filter-bar">
                    <Form layout="inline">
                      <Form.Item label={t("关键词")} className="admin-filter-keyword-item" style={{ marginBottom: 0 }}>
                        <Input
                          allowClear
                          placeholder={t("按角色编码/名称/菜单搜索")}
                          value={keywordInput}
                          onChange={(event) => handleKeywordChange(event.target.value)}
                          onPressEnter={handleSearch}
                        />
                      </Form.Item>
                      <Form.Item style={{ marginBottom: 0, marginRight: 8 }}>
                        <Button
                          htmlType="button"
                          icon={<LpToolIcon name="search" size={14} />}
                          onClick={handleSearch}
                          className="admin-search-btn" loading={rolesQuery.isFetching}
                        >
                          {t("查询")}
                        </Button>
                      </Form.Item>
                    </Form>
                  </div>
                )}

                {viewMode === "table" ? (
                  <div
                    ref={tableScrollAnchorRef}
                    className="admin-roles-table-anchor"
                    style={{ "--admin-roles-table-body-min-height": `${tableScrollY}px` } as CSSProperties}
                  >
                    <Table<RoleItem>
                      rowKey="id"
                      columns={columns}
                      dataSource={roles}
                      // 列表始终渲染：查询进行中仅叠加 antd Table 自带居中遮罩，保留现有行，
                      // 接口返回后再更新，避免查询开始时清空表格
                      loading={rolesQuery.isFetching}
                      tableLayout="fixed"
                      scroll={{ y: tableScrollY }}
                      pagination={modoTablePagination({
                        current: paginationCurrent,
                        pageSize: paginationPageSize,
                        total: Math.max(rolesQuery.data?.roles_total ?? 0, 1),
                        onChange: (page, pageSize) => {
                          setPagination({ current: page, pageSize });
                        },
                      })}
                      locale={{
                        emptyText: (
                          <Empty
                            image={Empty.PRESENTED_IMAGE_SIMPLE}
                            description={t("未找到符合筛选条件的角色。")}
                          />
                        ),
                      }}
                    />
                  </div>
                ) : (
                  <div className="admin-roles-card-view">
                    {rolesQuery.isFetching && roles.length === 0 ? (
                      <div className="admin-roles-card-view-state">
                        <Spin />
                      </div>
                    ) : roles.length === 0 ? (
                      <div className="admin-roles-card-view-state">
                        <Empty
                          image={Empty.PRESENTED_IMAGE_SIMPLE}
                          description={t("未找到符合筛选条件的角色。")}
                        />
                      </div>
                    ) : (
                      <div className="admin-roles-card-view-content">
                        {/* 查询/刷新期间不清空已有卡片，仅叠加 loading 遮罩，接口返回后再更新数据 */}
                        <Spin spinning={rolesQuery.isFetching} className="admin-card-view-spin">
                          <Row gutter={[12, 12]}>
                            {roles.map((role) => (
                              <Col key={role.id} xs={24} sm={24} md={12} lg={8} xl={6}>
                                {renderRoleCard(role)}
                              </Col>
                            ))}
                          </Row>
                        </Spin>
                      </div>
                    )}
                    <ModoPagination
                      current={paginationCurrent}
                      pageSize={paginationPageSize}
                      total={Math.max(rolesQuery.data?.roles_total ?? 0, 1)}
                      onChange={(page, pageSize) => {
                        setPagination({ current: page, pageSize });
                      }}
                      style={{ flexShrink: 0, marginTop: "auto" }}
                    />
                  </div>
                )}
              </div>
            ),
          },
        ]}
      />

      {canManage && (
        <Modal
          title={editingRole ? `${t("编辑角色")}：${editingRole.name}` : t("新建角色")}
          open={dialogOpen}
          forceRender
          destroyOnHidden
          okText={editingRole ? t("保存修改") : t("创建角色")}
          cancelText={t("取消")}
          confirmLoading={createRoleMutation.isPending || updateRoleMutation.isPending}
          onCancel={closeDialog}
          onOk={() => void submitRole()}
        >
          <Form<RoleFormValues>
            form={form}
            layout="vertical"
            initialValues={EMPTY_FORM}
            preserve={false}
          >
            <Row gutter={12}>
              <Col xs={24}>
                <Form.Item
                  label={t("角色编码")}
                  name="code"
                  validateStatus={roleCodeValidationError ? "error" : ""}
                  help={roleCodeValidationError}
                  rules={[
                    { required: true, message: t("请输入角色编码") },
                    { min: 2, message: t("角色编码至少 2 位") },
                    { max: 64, message: t("角色编码不能超过 64 位") },
                  ]}
                >
                  <Input
                    disabled={editingRole !== null}
                    placeholder="admin.operator"
                    onChange={(event) => handleRoleCodeChange(event.target.value)}
                  />
                </Form.Item>
              </Col>
              <Col xs={24}>
                <Form.Item
                  label={t("角色名称")}
                  name="name"
                  rules={[
                    { required: true, message: t("请输入角色名称") },
                    { max: 120, message: t("角色名称不能超过 120 位") },
                  ]}
                >
                  <Input placeholder={t("运营管理员")} />
                </Form.Item>
              </Col>
              {!editingRole && (
                <Col xs={24}>
                  <Typography.Text type="secondary">
                    {t("新角色默认无任何菜单，创建后请在「分配权限」中勾选菜单。")}
                  </Typography.Text>
                </Col>
              )}
            </Row>
          </Form>
        </Modal>
      )}

      {/* 分配权限：只保留菜单级（2026-11-09 权限策略调整），权限码按勾选菜单自动推导 */}
      {canManage && (
        <Modal
          title={editingPermissionRole ? `${t("分配权限")}：${editingPermissionRole.name}（${editingPermissionRole.code}）` : t("分配权限")}
          open={permissionDialogOpen}
          forceRender
          destroyOnHidden
          width={560}
          okText={t("保存权限")}
          cancelText={t("取消")}
          confirmLoading={updateRoleMutation.isPending}
          onCancel={closePermissionDialog}
          onOk={() => void submitPermissions()}
        >
          <Form<RolePermissionFormValues>
            form={permissionForm}
            layout="vertical"
            initialValues={EMPTY_PERMISSION_FORM}
            preserve={false}
          >
            <Form.Item
              name="menu_ids"
              label={
                <span className="inline-flex items-center gap-1 whitespace-nowrap">
                  {t("菜单权限")}
                  <Tooltip title={t("勾选菜单即授予该页面访问权限；页面下的操作按钮权限随菜单自动授予，无需单独配置。")}>
                    <LpToolIcon name="question" size={12} className="[color:#999] inline-block shrink-0" />
                  </Tooltip>
                </span>
              }
            >
              <TreeSelect
                allowClear
                showSearch
                treeCheckable
                showCheckedStrategy="SHOW_PARENT"
                treeData={menuTreeOptions}
                placeholder={t("请选择菜单")}
                maxTagCount={6}
                maxTagPlaceholder={(omitted) => `+${omitted.length} ${t("项")}`}
                style={{ width: "100%" }}
              />
            </Form.Item>
          </Form>
        </Modal>
      )}
    </div>
  );
}
