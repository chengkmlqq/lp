"use client";

// 后台外壳 —— 2026-10-30 UI 改造：参照 kb_compilation MODO 设计系统复刻。
// 结构：48px 顶栏（logo + 用户区）+ 双列 rail 侧边导航（80px 一级方块卡 + 160px 子菜单）
// + #EFF4F9 灰底内容区。菜单仍由后端 /api/v1/admin/me/menus 下发。
// 主题切换已移除（仅浅色 MODO 主题）。

import { useQuery, useQueryClient } from "@tanstack/react-query";

// 2026-10-02：消息触发时间格式统一 YYYY-MM-DD HH:mm:ss（横杠分隔，不用斜杠）
function formatMessageTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState, type ComponentType, type ReactNode } from "react";
import { usePathname, useRouter } from "next/navigation";
import {
  CaretDownOutlined,
  LogoutOutlined,
  MenuOutlined,
} from "@ant-design/icons";
import { resolveIcon } from "@/lib/icon-registry";
import {
  Avatar,
  Badge,
  Button,
  Drawer,
  Dropdown,
  Empty,
  Grid,
  Layout as AntLayout,
  List,
  Popover,
  Result,
  Space,
  Spin,
  Tooltip,
  Typography,
  type MenuProps,
  type ResultProps,
} from "antd";

import { useAuth } from "@/components/auth-provider";
import { LangSwitcher } from "@/components/lang-switcher";
import { AssistantProvider } from "@/components/assistant/assistant-context";
import GlobalAssistant, { AssistantHeaderButton } from "@/components/assistant/GlobalAssistant";
import { useI18n } from "@/lib/i18n";
import { useTopicSubscription } from "@/hooks/use-topic-subscription";
import { readApiError, getApiBaseUrl } from "@/lib/api";
import { normalizeAppRoutePath } from "@/lib/app-route-path";
import { findFirstMenuPath } from "@/lib/menu-tree-path";
import type { MenuTreeItem, SystemMessageListResponse, SystemMessageSummary } from "@/types/auth";
import { withBasePath } from "@/lib/base-path";
import { DESKTOP_MODE } from "@/lib/desktop";
import { LpToolIcon, type LpToolIconName } from "@/lib/lp-tool-icons";

const { Header, Content } = AntLayout;
const AntResult = Result as unknown as ComponentType<ResultProps>;
const ADMIN_ME_MENUS_QUERY_KEY = ["/api/v1/admin/me/menus"] as const;

function normalizeAdminPath(path: string | null): string | null {
  return normalizeAppRoutePath(path);
}

function normalizeMenuTreePaths(items: MenuTreeItem[]): MenuTreeItem[] {
  return items.map((item) => ({
    ...item,
    path: normalizeAdminPath(item.path),
    children: normalizeMenuTreePaths(item.children),
  }));
}

function isActivePath(pathname: string, menuPath: string | null): boolean {
  if (!menuPath) {
    return false;
  }
  return pathname === menuPath || pathname.startsWith(`${menuPath}/`);
}

// 旧入口重定向场景（如 /admin/platform-data → /admin/platform-data/export）：
// 当前路径本身没有独立菜单，但只要它是指向已授权菜单的父路径，就放行让其完成跳转。
function hasPermittedDescendantPath(items: MenuTreeItem[], pathname: string): boolean {
  return items.some((item) => {
    if (item.path && item.path !== pathname && item.path.startsWith(`${pathname}/`)) {
      return true;
    }
    return hasPermittedDescendantPath(item.children, pathname);
  });
}

const LEGACY_ICON_ALIASES: Record<string, string> = {
  Users: "TeamOutlined",
  ShieldCheck: "SafetyCertificateOutlined",
  MenuSquare: "AppstoreOutlined",
  Settings2: "SettingOutlined",
  Network: "NodeIndexOutlined",
  Zap: "ThunderboltOutlined",
  Map: "GlobalOutlined",
  RadarChart: "RadarChartOutlined",
  CalendarClock: "CalendarOutlined",
  Experiment: "ExperimentOutlined",
  Apartment: "ApartmentOutlined",
  FolderTree: "FolderOpenOutlined",
  Database: "DatabaseOutlined",
  FileText: "FileTextOutlined",
  Terminal: "ConsoleSqlOutlined",
  Bell: "BellOutlined",
};

// ─── LP 工具广场图标接入（2026-12-31）：菜单名 → 专属图标 ───
const LP_MENU_ICON_BY_NAME: Record<string, LpToolIconName> = {
  系统总览: "overview",
  线路管理: "power-lines",
  数据导入: "data-import",
  地闪密度统计: "lightning-density",
  地闪密度·线路: "lightning-density",
  风电场机组雷击风险评估: "wind-lightning-density",
  故障分析: "fault-analysis",
  单机叶片雷击防护失效概率评估: "wind-turbine",
  防雷计算: "lightning-calc",
  防雷改造: "lightning-retrofit",
  雷电幅值统计: "lightning-currents",
  "ATP模型管理": "atp-simulation",
  高程数据管理: "elevation",
  任务监控: "task-monitor",
  模型配置: "atp-params",
  基础数据: "platform-data",
  系统监控: "workers",
  系统管理: "settings",
  系统调试: "matlab-engine",
  图标总览: "icon-library",
};

// 数据库图标名（AntD PascalCase）→ LP 图标兜底映射（新菜单未登记中文名时生效）
const LP_MENU_ICON_BY_ICON: Record<string, LpToolIconName> = {
  DashboardOutlined: "overview",
  NodeIndexOutlined: "power-lines",
  CloudUploadOutlined: "data-import",
  ThunderboltOutlined: "lightning-calc",
  AuditOutlined: "fault-analysis",
  BarChartOutlined: "lightning-calc",
  ToolOutlined: "lightning-retrofit",
  GlobalOutlined: "lightning-density",
  CloudOutlined: "lightning-density",
  UserOutlined: "wind-turbine",
  ClusterOutlined: "atp-simulation",
  DatabaseOutlined: "elevation",
  RadarChartOutlined: "task-monitor",
  RobotOutlined: "ai-assistant",
  FolderOutlined: "platform-data",
  SettingOutlined: "settings",
  BuildOutlined: "matlab-engine",
};

function resolveMenuIcon(icon: string | null, menuName?: string): ReactNode {
  if (!icon) return null;
  const name = icon.trim();
  // 1) 菜单名精确命中 LP 专属图标
  if (menuName && LP_MENU_ICON_BY_NAME[menuName]) {
    return <LpToolIcon name={LP_MENU_ICON_BY_NAME[menuName]} size={24} />;
  }
  const canonicalName = LEGACY_ICON_ALIASES[name] ?? name;
  // 2) icon 值本身就是 lp:xxx 前缀（图标选择器登记的新菜单）
  if (canonicalName.startsWith("lp:")) {
    return <LpToolIcon name={canonicalName.slice(3) as LpToolIconName} size={24} />;
  }
  // 3) AntD kebab 名兜底映射到 LP 图标
  const lpByIcon = LP_MENU_ICON_BY_ICON[canonicalName];
  if (lpByIcon) {
    return <LpToolIcon name={lpByIcon} size={24} />;
  }
  // 4) AntD kebab → Pascal 归一后查注册表
  const IconComponent = resolveIcon(canonicalName);
  if (IconComponent) {
    return <IconComponent />;
  }
  return null;
}

type ActiveMenuState = {
  selectedKeys: string[];
  openKeys: string[];
};

function findActiveMenuState(
  items: MenuTreeItem[],
  pathname: string,
  parentKeys: string[] = [],
): ActiveMenuState {
  for (const item of items) {
    const nextParents = [...parentKeys, item.id];
    if (isActivePath(pathname, item.path)) {
      return {
        selectedKeys: [item.id],
        openKeys: parentKeys,
      };
    }

    if (item.children.length > 0) {
      const childMatch = findActiveMenuState(item.children, pathname, nextParents);
      if (childMatch.selectedKeys.length > 0) {
        return childMatch;
      }
    }
  }

  return {
    selectedKeys: [],
    openKeys: [],
  };
}

/** 找到目标菜单所属的一级分组 id（menu.id）。 */
function findTopLevelGroupId(items: MenuTreeItem[], targetId: string): string | null {
  for (const item of items) {
    if (item.id === targetId) {
      return item.id;
    }
    if (item.children.length > 0) {
      const hit = findTopLevelGroupId(item.children, targetId);
      if (hit) {
        return item.id;
      }
    }
  }
  return null;
}

/** 收集一个分组下的叶子菜单（用于二级子菜单列与「跳第一个页面」）。 */
function collectLeafMenus(items: MenuTreeItem[]): MenuTreeItem[] {
  const leaves: MenuTreeItem[] = [];
  for (const item of items) {
    if (item.children.length > 0) {
      leaves.push(...collectLeafMenus(item.children));
    } else if (item.path) {
      leaves.push(item);
    }
  }
  return leaves;
}

/** 二级子菜单的渲染模型：分组标题 + 叶子项。 */
type SubMenuSection = { title: string | null; leaves: MenuTreeItem[] };

function buildSubMenuSections(children: MenuTreeItem[]): SubMenuSection[] {
  const sections: SubMenuSection[] = [];
  for (const child of children) {
    if (child.children.length > 0) {
      sections.push({ title: child.name, leaves: collectLeafMenus(child.children) });
    } else {
      sections.push({ title: null, leaves: [child] });
    }
  }
  return sections.filter((s) => s.leaves.length > 0 || s.title);
}

/** 两个不同数据集在英文下都叫 Ground Flash Density Statistics，加短后缀消歧，避免重复入口。 */
const RAIL_DUPLICATE_LABELS: Record<string, { zh: string; en: string }> = {
  "admin.lightning_distribution": { zh: "地闪密度·线路", en: "Flash Density: Lines" },
  // 2026-12-21：风电地闪密度菜单名对齐需求方口径（DB 名称同为「地闪密度统计」）
  "admin.wind_lightning_density": { zh: "地闪密度统计", en: "Flash Density: Wind" },
};

function railLabel(
  item: MenuTreeItem,
  menuLabel: (code: string | null | undefined, zhName: string) => string,
  lang: string,
): string {
  const override = RAIL_DUPLICATE_LABELS[item.code];
  if (override) {
    return lang === "en" ? override.en : override.zh;
  }
  return menuLabel(item.code || item.id, item.name);
}

function AdminCenteredState({ children }: { children: ReactNode }) {
  return (
    <main className="flex min-h-screen items-center justify-center bg-[var(--ant-color-bg-layout)] px-6 py-20">
      {children}
    </main>
  );
}

export default function AdminLayout({ children }: { children: ReactNode }) {
  const rawPathname = usePathname();
  const pathname = normalizeAppRoutePath(rawPathname) ?? rawPathname;
  const router = useRouter();
  const screens = Grid.useBreakpoint();
  const isDesktop = screens.md === true;
  const queryClient = useQueryClient();
  const { user, initializing, fetchWithAuth, logout } = useAuth();
  const { t, lang, setLang, menuLabel } = useI18n();
  const [subCollapsed, setSubCollapsed] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [unreadMessageCount, setUnreadMessageCount] = useState(0);
  const [groupOverride, setGroupOverride] = useState<string | null>(null);
  const emptyMenuTree = useMemo<MenuTreeItem[]>(() => [], []);
  const menusQueryKey = useMemo(
    () => [...ADMIN_ME_MENUS_QUERY_KEY, user?.id ?? "anonymous"] as const,
    [user?.id],
  );

  const loadMenus = useCallback(async () => {
    const response = await fetchWithAuth("/api/v1/admin/me/menus");
    if (!response.ok) {
      throw new Error(await readApiError(response));
    }

    const payload = (await response.json()) as MenuTreeItem[];
    return normalizeMenuTreePaths(payload);
  }, [fetchWithAuth]);

  const menusQuery = useQuery({
    queryKey: menusQueryKey,
    queryFn: loadMenus,
    enabled: !!user && !DESKTOP_MODE,
  });

  useTopicSubscription("admin.menus", useCallback(() => {
    if (user) {
      void queryClient.invalidateQueries({ queryKey: ADMIN_ME_MENUS_QUERY_KEY });
    }
  }, [queryClient, user]));

  useTopicSubscription("auth", useCallback(() => {
    if (user) {
      void queryClient.invalidateQueries({ queryKey: ADMIN_ME_MENUS_QUERY_KEY });
    }
  }, [queryClient, user]));

  const menuTree = menusQuery.data ?? emptyMenuTree;
  const firstMenuPath = useMemo(() => findFirstMenuPath(menuTree), [menuTree]);
  const activeMenuState = useMemo(() => findActiveMenuState(menuTree, pathname), [menuTree, pathname]);
  const routeAllowed = useMemo(() => {
    if (pathname === "/admin") {
      return true;
    }
    return activeMenuState.selectedKeys.length > 0 || hasPermittedDescendantPath(menuTree, pathname);
  }, [activeMenuState.selectedKeys.length, menuTree, pathname]);

  const activeItemId = activeMenuState.selectedKeys[0] ?? null;
  // 当前路由所属的一级分组（无命中时默认第一组）
  const activeGroupId = useMemo(() => {
    if (activeItemId) {
      const hit = findTopLevelGroupId(menuTree, activeItemId);
      if (hit) return hit;
    }
    return menuTree[0]?.id ?? null;
  }, [menuTree, activeItemId]);

  const groupId = groupOverride ?? activeGroupId;
  const currentGroup = menuTree.find((m) => m.id === groupId) ?? null;
  const hasSub = (currentGroup?.children.length ?? 0) > 0;
  const subSections = useMemo(
    () => (hasSub && currentGroup ? buildSubMenuSections(currentGroup.children) : []),
    [currentGroup, hasSub],
  );
  const handleGroupClick = (item: MenuTreeItem) => {
    setGroupOverride(item.id);
    const leaves = collectLeafMenus(item.children);
    const target = leaves[0]?.path ?? item.path;
    if (target) {
      router.push(target);
    }
    setMobileMenuOpen(false);
  };

  const handleSubClick = (item: MenuTreeItem) => {
    if (item.path) {
      router.push(item.path);
      setMobileMenuOpen(false);
    }
  };

  const accountMenuItems = useMemo<NonNullable<MenuProps["items"]>>(
    () => [
      {
        key: "account",
        icon: <LpToolIcon name="users" size={14} />,
        disabled: true,
        label: (
          <Space direction="vertical" size={0}>
            <Typography.Text strong>{user?.username}</Typography.Text>
            <Typography.Text type="secondary">
              {t("角色")}: {user?.role_codes.join(", ") || "-"}
            </Typography.Text>
          </Space>
        ),
      },
      { type: "divider" },
      {
        key: "logout",
        danger: true,
        icon: <LogoutOutlined />,
        label: t("退出登录"),
      },
    ],
    [t, user?.role_codes, user?.username],
  );

  const onAccountMenuClick = useCallback(
    ({ key }: Parameters<NonNullable<MenuProps["onClick"]>>[0]) => {
      if (key === "logout") {
        void logout();
      }
    },
    [logout],
  );

  const [messagePopoverOpen, setMessagePopoverOpen] = useState(false);
  const [messages, setMessages] = useState<SystemMessageSummary[]>([]);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [avatarError, setAvatarError] = useState(false);

  const loadMessages = useCallback(async () => {
    setLoadingMessages(true);
    try {
      // 让后端按未读过滤，避免只取最近 50 条里已读占满导致下拉空、角标仍有数
      const response = await fetchWithAuth("/api/v1/system-messages/me?read_status=unread&limit=50");
      if (!response.ok) {
        return;
      }
      const data = (await response.json()) as SystemMessageListResponse;
      // 2026-10-02：已读消息从铃铛列表移除（管理页 /admin/system-messages 保留全部历史）
      setMessages((data.items || []).filter((item) => !item.is_read));
      setUnreadMessageCount(data.unread_count || 0);
    } catch (error) {
      console.error("Failed to load messages:", error);
    } finally {
      setLoadingMessages(false);
    }
  }, [fetchWithAuth]);

  const loadUnreadCount = useCallback(async () => {
    try {
      const response = await fetchWithAuth("/api/v1/system-messages/me/unread-count");
      if (!response.ok) {
        return;
      }
      const data = (await response.json()) as { unread_count: number };
      setUnreadMessageCount(data.unread_count || 0);
    } catch (error) {
      console.error("Failed to load unread count:", error);
    }
  }, [fetchWithAuth]);

  useEffect(() => {
    if (user && !DESKTOP_MODE) {
      void loadUnreadCount();
    }
  }, [loadUnreadCount, user]);

  // 2026-09-30：任务完成通知（WS 实时推送）——收到新消息立即刷新铃铛角标与列表
  useTopicSubscription("user.messages", useCallback(() => {
    if (user) {
      void loadUnreadCount();
      void loadMessages();
    }
  }, [user, loadUnreadCount, loadMessages]));

  // Reset avatar error state when user changes
  useEffect(() => {
    setAvatarError(false);
  }, [user?.avatar_url]);

  const markAsRead = useCallback(async (messageIds: string[]) => {
    try {
      const response = await fetchWithAuth("/api/v1/system-messages/me/mark-read", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message_ids: messageIds }),
      });
      if (response.ok) {
        await loadMessages();
        void loadUnreadCount();
      }
    } catch (error) {
      console.error("Failed to mark messages as read:", error);
    }
  }, [fetchWithAuth, loadMessages, loadUnreadCount]);

  // 「全部已读」不依赖当前加载的 50 条：由后端一次性标全量未读（含广播）
  const markAllAsRead = useCallback(async () => {
    try {
      const response = await fetchWithAuth("/api/v1/system-messages/me/mark-all-read", {
        method: "POST",
      });
      if (response.ok) {
        await loadMessages();
        void loadUnreadCount();
      }
    } catch (error) {
      console.error("Failed to mark all messages as read:", error);
    }
  }, [fetchWithAuth, loadMessages, loadUnreadCount]);

  /** 双列 rail 导航（桌面侧栏与移动端 Drawer 共用）。 */
  const renderKbNav = () => (
    <div className="kb-nav">
      {/* 第一列：一级菜单方块卡片（顺序沿用后端 menuTree，不做重排或过滤） */}
      <div className="kb-nav-rail">
        {menuTree.map((item) => {
          const selected = item.id === groupId;
          const label = railLabel(item, menuLabel, lang);
          return (
            <Tooltip key={item.id} title={label} placement="right">
              <div
                className={`kb-nav-card${selected ? " is-active" : ""}`}
                aria-label={label}
                onClick={() => handleGroupClick(item)}
              >
                <span className="kb-nav-card-icon">
                  {resolveMenuIcon(item.icon, item.name) ?? <LpToolIcon name="users" size={24} />}
                </span>
                <span className="kb-nav-card-label">{label}</span>
              </div>
            </Tooltip>
          );
        })}
      </div>
      {/* 第二列：当前一级分组下的子菜单（无二级菜单时不渲染整列） */}
      {isDesktop && !subCollapsed && hasSub && (
        <div className="kb-nav-sub">
          {subSections.map((section, sectionIdx) => (
            <div key={section.title ?? `section-${sectionIdx}`}>
              {section.title && (
                <div className="kb-nav-sub-title">{section.title}</div>
              )}
              {section.leaves.map((leaf) => {
                const selected = leaf.id === activeItemId;
                const label = menuLabel(leaf.code || leaf.id, leaf.name);
                return (
                  <div key={leaf.id}>
                    <Tooltip title={label} placement="right">
                      <div
                        className={`kb-nav-sub-item${selected ? " is-active" : ""}`}
                        aria-label={label}
                        onClick={() => handleSubClick(leaf)}
                      >
                        {label}
                      </div>
                    </Tooltip>
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      )}
      {!isDesktop && hasSub && (
        <div className="kb-nav-sub">
          {subSections.map((section, sectionIdx) => (
            <div key={section.title ?? `section-${sectionIdx}`}>
              {section.title && <div className="kb-nav-sub-title">{section.title}</div>}
              {section.leaves.map((leaf) => {
                const selected = leaf.id === activeItemId;
                const label = menuLabel(leaf.code || leaf.id, leaf.name);
                return (
                  <div key={leaf.id}>
                    <Tooltip title={label} placement="right">
                      <div
                        className={`kb-nav-sub-item${selected ? " is-active" : ""}`}
                        aria-label={label}
                        onClick={() => handleSubClick(leaf)}
                      >
                        {label}
                      </div>
                    </Tooltip>
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </div>
  );

  if (DESKTOP_MODE) {
    // 离线单机版：不渲染后台菜单外壳，直接承载业务页
    return (
      <div className="flex min-h-screen flex-col bg-[var(--ant-color-bg-layout)]">
        {children}
      </div>
    );
  }

  if (initializing || (user && menusQuery.isLoading)) {
    return (
      <AdminCenteredState>
        <Space align="center" direction="vertical" size={12}>
          <Spin size="large" />
          <Typography.Text type="secondary">{t("正在加载后台工作台...")}</Typography.Text>
        </Space>
      </AdminCenteredState>
    );
  }

  if (!user) {
    return (
      <AdminCenteredState>
        <AntResult
          status="403"
          title={t("请先登录")}
          subTitle={t("登录后才能访问后台工作台。")}
          extra={(
            <Button type="primary">
              <Link href="/login">{t("前往登录")}</Link>
            </Button>
          )}
        />
      </AdminCenteredState>
    );
  }

  if (menusQuery.isError || !routeAllowed) {
    const subTitle = menusQuery.isError
      ? menusQuery.error instanceof Error
        ? menusQuery.error.message
        : t("菜单加载失败，请检查网络连接或后端服务。")
      : t("该菜单已禁用或你没有访问该菜单的权限。");

    return (
      <AdminCenteredState>
        <AntResult
          status="403"
          title={t("无法访问")}
          subTitle={subTitle}
          extra={(
            <Button type="primary">
              <Link href="/admin">{t("返回后台首页")}</Link>
            </Button>
          )}
        />
      </AdminCenteredState>
    );
  }

  return (
    <AssistantProvider>
      <AntLayout className="admin-design-shell">
      <Header className="admin-design-header">
        <div className="admin-design-header-left">
          {!isDesktop && (
            <Button
              aria-label={t("打开菜单")}
              icon={<MenuOutlined />}
              type="text"
              onClick={() => setMobileMenuOpen(true)}
            />
          )}

          <Link
            href={firstMenuPath ?? "/admin"}
            className="admin-design-header-brand"
          >
            <img
              src={withBasePath("/favicon.ico")}
              alt={t("高压电塔图标")}
              width={24}
              height={24}
              className="h-6 w-6"
            />
            <span className="admin-design-header-title">{t("防雷计算")}</span>
          </Link>
        </div>

        <div className="admin-design-header-right">
          <AssistantHeaderButton />
          <LangSwitcher lang={lang} onChange={setLang} />

          <Tooltip title={t("系统消息")}>
            <Popover
              title={(
                <div className="admin-design-header-msg-title">
                  <span>{t("系统消息")}</span>
                  {messages.length > 0 && (
                    <Button
                      type="link"
                      size="small"
                      className="admin-design-header-mark-all"
                      onClick={() => void markAllAsRead()}
                    >
                      {lang === "en" ? "Mark all as read" : "全部已读"}
                    </Button>
                  )}
                </div>
              )}
              trigger="click"
              open={messagePopoverOpen}
              onOpenChange={(open) => {
                setMessagePopoverOpen(open);
                if (open) {
                  void loadMessages();
                }
              }}
              content={
                <div className="admin-msg-popover">
                  {loadingMessages ? (
                    <div style={{ textAlign: "center", padding: "40px 0" }}>
                      <Spin />
                    </div>
                  ) : messages.length === 0 ? (
                    <Empty description={t("暂无消息")} />
                  ) : (
                    <List<SystemMessageSummary>
                      dataSource={messages}
                      renderItem={(item) => (
                        <List.Item className="admin-msg-popover-item">
                          <div
                            className={`admin-msg-popover-card ${item.is_read ? "is-read" : "is-unread"} ${item.link_url ? "is-clickable" : ""}`}
                            onClick={() => {
                              if (!item.link_url) return;
                              void markAsRead([item.id]);
                              setMessagePopoverOpen(false);
                              if (/^https?:\/\//i.test(item.link_url)) {
                                window.location.href = item.link_url; // 外链兜底
                              } else {
                                router.push(item.link_url);
                              }
                            }}
                          >
                            <span
                              className={`admin-msg-popover-strip admin-msg-popover-strip-${item.message_type}`}
                            />
                            <div className="admin-msg-popover-body">
                              <div className="admin-msg-popover-title-row">
                                {!item.is_read && <span className="admin-msg-popover-unread-dot" />}
                                <span className="admin-msg-popover-title">{item.title}</span>
                              </div>
                              <div className="admin-msg-popover-content">{item.content}</div>
                              <div className="admin-msg-popover-footer">
                                <span className="admin-msg-popover-time">
                                  {formatMessageTime(item.created_at)}
                                </span>
                                {!item.is_read && (
                                  <Button
                                    type="link"
                                    size="small"
                                    className="admin-msg-popover-mark-read"
                                    onClick={(event) => {
                                      event.stopPropagation();
                                      markAsRead([item.id]);
                                    }}
                                  >
                                    {t("标记已读")}
                                  </Button>
                                )}
                              </div>
                            </div>
                          </div>
                        </List.Item>
                      )}
                    />
                  )}
                </div>
              }
              placement="bottomRight"
            >
              <Badge count={unreadMessageCount} size="small">
                <Button
                  type="text"
                  icon={<LpToolIcon name="system-messages" size={18} />}
                  aria-label={
                    unreadMessageCount > 0
                      ? (lang === "en"
                        ? `System messages, ${unreadMessageCount} unread`
                        : `系统消息，未读 ${unreadMessageCount} 条`)
                      : t("系统消息")
                  }
                />
              </Badge>
            </Popover>
          </Tooltip>

          <Dropdown
            menu={{ items: accountMenuItems, onClick: onAccountMenuClick }}
            arrow={{ pointAtCenter: true }}
            placement="bottomRight"
            trigger={["click"]}
          >
            <div className="admin-design-header-user">
              {user.avatar_url && !avatarError ? (
                <Avatar
                  size={28}
                  src={`${getApiBaseUrl()}${user.avatar_url}?t=${encodeURIComponent(user.updated_at ?? "")}`}
                  style={{ backgroundColor: "var(--ant-color-primary)" }}
                  onError={() => {
                    setAvatarError(true);
                    return false;
                  }}
                />
              ) : (
                <Avatar size={28} style={{ backgroundColor: "var(--ant-color-primary)" }}>
                  {user.username.trim().charAt(0).toUpperCase() || "U"}
                </Avatar>
              )}
              <span className="admin-design-header-username">{user.username}</span>
              <CaretDownOutlined style={{ fontSize: 12, color: "rgba(255, 255, 255, 0.7)" }} />
            </div>
          </Dropdown>
        </div>
      </Header>

      <AntLayout hasSider style={{ flex: 1, minHeight: 0 }}>
        {isDesktop && (
          <div
            className={`admin-design-sider${!subCollapsed && hasSub ? " is-sub-open" : ""}`}
          >
            {renderKbNav()}
            {hasSub && (
              <div
                className="admin-design-sider-collapse"
                onClick={() => setSubCollapsed((v) => !v)}
                title={subCollapsed ? t("展开子菜单") : t("收起子菜单")}
              >
                <CaretDownOutlined
                  style={{ fontSize: 12, color: "rgba(255, 255, 255, 0.85)", transform: "rotate(90deg)" }}
                />
              </div>
            )}
          </div>
        )}

        {!isDesktop && (
          <Drawer
            title={null}
            placement="left"
            open={mobileMenuOpen}
            width={300}
            onClose={() => setMobileMenuOpen(false)}
            styles={{ body: { padding: 0 } }}
          >
            {renderKbNav()}
          </Drawer>
        )}

        <AntLayout className="admin-design-main">
          <Content className="admin-design-content">
            <div className="admin-design-page-body">
              {children}
            </div>
          </Content>
        </AntLayout>
        <GlobalAssistant />
      </AntLayout>
      </AntLayout>
    </AssistantProvider>
  );
}
