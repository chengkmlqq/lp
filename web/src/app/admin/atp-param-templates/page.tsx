"use client";

import { LpToolIcon } from "@/lib/lp-tool-icons";

// ATP 参数模板管理页（2026-12-18 版式重做）。
//
// 业务模型是一棵继承树：全局参数模板 → 电压组 → 塔型节点 → 细分模板
// （细分维度：回路数 / 场景 / 避雷器组合）。旧版把树拍平成卡片/表格，
// 继承关系只能靠「覆盖路径」字符串辨认，详情与试算又分散在弹窗/抽屉里。
//
// 新版改为「左侧层级树 + 右侧模板详情」：
// - 左树按真实层级展示，节点直接标注「本级 / 继承 / 分组」与槽位数（本级/生效）；
// - 右栏就地展示模板维度、继承链、槽位定义（含参数来源）与试算，不再开弹窗看详情；
// - 新建/编辑仍用弹窗（维度表单 + 槽位编辑器），交互保持不变。
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Alert,
  App,
  Button,
  Card,
  Col,
  Dropdown,
  Empty,
  Form,
  Input,
  InputNumber,
  Modal,
  Row,
  Select,
  Space,
  Spin,
  Switch,
  Table,
  Tabs,
  Tag,
  Tooltip,
  Tree,
  Typography,
  type MenuProps,
} from "antd";
import type { ColumnsType } from "antd/es/table";
import type { DataNode } from "antd/es/tree";
import {
  ExperimentOutlined,
  FolderFilled,
  FunctionOutlined,
  GlobalOutlined,
} from "@ant-design/icons";

import { useI18n } from "@/lib/i18n";
import { ModoTabs } from "@/components/biz/modo-tabs";
import { useAuth } from "@/components/auth-provider";
import { useAssistantPageContext } from "@/components/assistant/assistant-context";
import { readApiError } from "@/lib/api";

type TreeNodeData = {
  key: string;
  label: string;
  node_type: "global" | "group" | "rule";
  dimension: string | null;
  // 匹配维度摘要（值 null = 通配）；右栏维度 chips 展示用
  dimensions?: {
    tower_type?: string | null;
    voltage_level?: string | null;
    circuit_count?: number | null;
    scene_type?: string | null;
    arrester_config?: string | null;
  };
  rule_id: string | null;
  has_template: boolean;
  defined_slots: number;
  effective_slots: number;
  status: "own" | "inherit";
  inherited_from: string | null;
  overridden_by: string[];
  children: TreeNodeData[];
};

type TreeResponse = { total: number; root: TreeNodeData };

type TemplateDetail = {
  id: string;
  name: string;
  marker: string | null;
  tower_type: string | null;
  voltage_level: string | null;
  circuit_count: number | null;
  scene_type: string | null;
  arrester_config: string | null;
  structure_kind: string | null;
  priority: number;
  mode: string;
  enabled: boolean;
  fallback_to: string | null;
  fallback_enabled: boolean;
  specificity: number;
  defined_slots: number;
  defined_defaults?: number;
  slots: Record<string, { expr?: string; value?: string; fmt?: number; enabled?: boolean; when?: string; else?: string; param?: string; default?: string | number }>;
  defaults?: Record<string, string | number>;
  updated_at: string | null;
  updated_by: string | null;
};

type ResolvedSlot = { slot: string; value: string; source: string; inherited: boolean };
type PreviewResponse = { chain: string[]; tower_kind: string | null; slots: ResolvedSlot[]; diff: ResolvedSlot[] };

type MetaResponse = {
  tower_types: { value: string; label: string }[];
  voltages: string[];
  scene_types: { value: string; label: string }[];
  arrester_configs: { value: string; label: string }[];
  slot_names: string[];
  variable_names?: string[];
};

type SlotRow = { key: string; slot: string; expr: string; fmt: number; enabled: boolean; value?: string; when?: string; param?: string; defaultValue?: string };
// 槽位引用的注册表参数（详情接口 slot_params 返回）
type SlotParamRef = { code: string; name: string; source_type: string; via: string };
type ParamSourceMap = Record<string, SlotParamRef>;

const { Text } = Typography;

const TOWER_TYPE_LABEL: Record<string, string> = {
  ganzi: "干字型",
  guxing: "鼓型",
  jiubei: "酒杯型",
  maotou: "猫头型",
  menxing: "门型",
  shangzi: "上字型",
  sihuita: "四回路型",
};

/** 树节点状态文案：rule=本级模板，group=纯分组，其余=继承节点。 */
function nodeStateMeta(node: TreeNodeData, t: (s: string) => string): { text: string; className: string } {
  if (node.rule_id) return { text: t("本级"), className: "is-own" };
  if (node.node_type === "global") return { text: t("全局"), className: "is-global" };
  if (node.node_type === "group") return { text: t("分组"), className: "is-inherit" };
  return { text: t("继承"), className: "is-inherit" };
}

/** 树行：状态点 + 名称 + 状态 + 槽位数（本级/生效）。 */
function TreeNodeTitle({ node, t }: { node: TreeNodeData; t: (s: string) => string }) {
  const state = nodeStateMeta(node, t);
  const icon = node.node_type === "global"
    ? <GlobalOutlined className="admin-atp-models-tree-node-icon" />
    : node.rule_id
      ? <FunctionOutlined className="admin-atp-models-tree-node-icon" />
      : <FolderFilled className="admin-atp-models-tree-node-icon" />;
  return (
    <span className="admin-atp-models-tree-node">
      {icon}
      <span className="admin-atp-models-tree-node-title" title={node.label}>{node.label}</span>
      <span className={`admin-tpl-tree-state ${state.className}`}>{state.text}</span>
      {node.rule_id || node.node_type === "global" ? (
        <span className="admin-atp-models-tree-node-count">
          {node.defined_slots}/{node.effective_slots}
        </span>
      ) : null}
    </span>
  );
}

function toTreeData(node: TreeNodeData, t: (s: string) => string): DataNode {
  return {
    key: node.key,
    isLeaf: !(node.children?.length),
    title: <TreeNodeTitle node={node} t={t} />,
    children: node.children?.map((child) => toTreeData(child, t)),
  };
}

/** 关键词过滤：命中自身或任一后代即保留（祖先链一并保留）。 */
function filterTreeByKeyword(node: TreeNodeData, keyword: string): TreeNodeData | null {
  const kw = keyword.trim().toLowerCase();
  if (!kw) return node;
  const dims = node.dimensions ?? {};
  const haystack = [
    node.label,
    dims.tower_type,
    dims.voltage_level,
    dims.circuit_count != null ? String(dims.circuit_count) : null,
    dims.scene_type,
    dims.arrester_config,
  ].filter(Boolean).join(" ").toLowerCase();
  const children = (node.children ?? [])
    .map((child) => filterTreeByKeyword(child, keyword))
    .filter((child): child is TreeNodeData => Boolean(child));
  if (haystack.includes(kw) || children.length > 0) {
    return { ...node, children };
  }
  return null;
}

function collectExpandableKeys(node: TreeNodeData, acc: string[] = []): string[] {
  if (node.children?.length) {
    acc.push(node.key);
    node.children.forEach((child) => collectExpandableKeys(child, acc));
  }
  return acc;
}

function findFirstRule(node: TreeNodeData): TreeNodeData | null {
  if (node.rule_id) return node;
  for (const child of node.children ?? []) {
    const found = findFirstRule(child);
    if (found) return found;
  }
  return null;
}

/** 模板 id → 树节点 key（塔型基模板的 key 是 tower:xxx，不是 rule:xxx）。 */
function findNodeKeyByRuleId(node: TreeNodeData, ruleId: string): string | null {
  if (node.rule_id === ruleId) return node.key;
  for (const child of node.children ?? []) {
    const found = findNodeKeyByRuleId(child, ruleId);
    if (found) return found;
  }
  return null;
}

/** 根 → 目标节点的链路（含自身），用于继承链展示。 */
function findNodePath(node: TreeNodeData, key: string, acc: TreeNodeData[] = []): TreeNodeData[] {
  const next = [...acc, node];
  if (node.key === key) return next;
  for (const child of node.children ?? []) {
    const found = findNodePath(child, key, next);
    if (found.length > 0) return found;
  }
  return [];
}

export default function AtpParamTemplatesPage() {
  const { t } = useI18n();
  const { message } = App.useApp();
  const { fetchWithAuth, hasPermission } = useAuth();
  const canManage = hasPermission("atp.manage");
  const [tree, setTree] = useState<TreeResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [detail, setDetail] = useState<TemplateDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [meta, setMeta] = useState<MetaResponse | null>(null);
  const [preview, setPreview] = useState<PreviewResponse | null>(null);
  const [previewCtx, setPreviewCtx] = useState<{ tower_type?: string; voltage_level?: string; circuit_count?: number; scene_type?: string; arrester_config?: string }>({});
  const [editing, setEditing] = useState(false);
  // creatingNew：弹窗是「新建」而非编辑（避免用 detail 是否存在判断，右侧面板不受影响）
  const [creatingNew, setCreatingNew] = useState(false);
  const [editingForChild, setEditingForChild] = useState(false);
  const [slotRows, setSlotRows] = useState<SlotRow[]>([]);
  const [form] = Form.useForm();
  const [slotOptions, setSlotOptions] = useState<string[]>([]);
  const [slotOptionsLoading, setSlotOptionsLoading] = useState(false);

  // 维度联动槽位并集：编辑态下按当前表单维度拉 /assets/slot-options
  const refreshSlotOptions = useCallback(async () => {
    const vals = form.getFieldsValue(["tower_type", "voltage_level", "scene_type", "arrester_config"]);
    const params = new URLSearchParams();
    if (vals.tower_type) params.set("tower_type", vals.tower_type);
    if (vals.voltage_level) params.set("voltage_level", String(vals.voltage_level));
    if (vals.scene_type) params.set("scene_type", vals.scene_type);
    if (vals.arrester_config) params.set("arrester_config", vals.arrester_config);
    setSlotOptionsLoading(true);
    try {
      const response = await fetchWithAuth(`/api/v1/atp/assets/slot-options?${params.toString()}`);
      if (!response.ok) throw new Error(await readApiError(response));
      const data = (await response.json()) as { slot_names: string[] };
      setSlotOptions(data.slot_names ?? []);
    } catch {
      setSlotOptions([]);
    } finally {
      setSlotOptionsLoading(false);
    }
  }, [fetchWithAuth, form]);
  // 参数注册表 code（槽位「参数引用」模式用）
  const [paramCodes, setParamCodes] = useState<string[]>([]);
  // 槽位引用参数解析（详情接口返回）: {槽位名: [参数...]}
  const [slotParams, setSlotParams] = useState<Record<string, SlotParamRef[]>>({});
  const [paramSources, setParamSources] = useState<ParamSourceMap>({});

  // 左树选择 / 搜索 / 展开
  const [treeKeyword, setTreeKeyword] = useState("");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [expandedKeys, setExpandedKeys] = useState<string[]>([]);
  // 右栏分区：槽位定义 / 试算
  const [detailTab, setDetailTab] = useState<"slots" | "preview">("slots");

  const loadTree = useCallback(async (): Promise<TreeResponse | null> => {
    setLoading(true);
    try {
      const response = await fetchWithAuth("/api/v1/atp/param-templates/tree");
      if (!response.ok) throw new Error(await readApiError(response));
      const data: TreeResponse = await response.json();
      setTree(data);
      return data;
    } catch (error) {
      message.error(error instanceof Error ? error.message : t("加载模板树失败"));
      return null;
    } finally {
      setLoading(false);
    }
  }, [fetchWithAuth, message, t]);

  const loadMeta = useCallback(async () => {
    try {
      const response = await fetchWithAuth("/api/v1/atp/param-templates/meta");
      if (!response.ok) return;
      setMeta((await response.json()) as MetaResponse);
    } catch {
      // meta 加载失败不阻塞页面
    }
  }, [fetchWithAuth]);

  const loadParamCodes = useCallback(async () => {
    try {
      const response = await fetchWithAuth("/api/v1/atp/param-definitions");
      if (!response.ok) return;
      const data: { items?: { code: string; enabled: boolean }[] } = await response.json();
      setParamCodes((data.items ?? []).filter((item) => item.enabled).map((item) => item.code));
    } catch {
      // 注册表加载失败不阻塞页面
    }
  }, [fetchWithAuth]);

  useEffect(() => {
    void loadTree();
    void loadMeta();
    void loadParamCodes();
  }, [loadTree, loadMeta, loadParamCodes]);

  const nodeMap = useMemo(() => {
    const map = new Map<string, TreeNodeData>();
    const walk = (node: TreeNodeData) => {
      map.set(node.key, node);
      node.children?.forEach(walk);
    };
    if (tree?.root) walk(tree.root);
    return map;
  }, [tree]);

  const loadDetail = useCallback(
    async (ruleId: string) => {
      setDetailLoading(true);
      try {
        const response = await fetchWithAuth(`/api/v1/atp/param-templates/${ruleId}`);
        if (!response.ok) throw new Error(await readApiError(response));
        const data = (await response.json()) as TemplateDetail & {
          slot_params?: Record<string, SlotParamRef[]>;
          param_sources?: ParamSourceMap;
        };
        setDetail(data);
        setSlotParams(data.slot_params ?? {});
        setParamSources(data.param_sources ?? {});
      } catch (error) {
        message.error(error instanceof Error ? error.message : t("加载模板失败"));
      } finally {
        setDetailLoading(false);
      }
    },
    [fetchWithAuth, message, t],
  );

  const runPreview = useCallback(async () => {
    try {
      const response = await fetchWithAuth("/api/v1/atp/param-templates/resolve-preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...previewCtx, rule_id: detail?.id }),
      });
      if (!response.ok) throw new Error(await readApiError(response));
      setPreview((await response.json()) as PreviewResponse);
    } catch (error) {
      message.error(error instanceof Error ? error.message : t("试算失败"));
    }
  }, [previewCtx, detail?.id, fetchWithAuth, message, t]);

  // 选中节点：有独立模板则加载详情；分组/继承节点清空详情
  const selectNode = useCallback((key: string) => {
    setSelectedKey(key);
    setPreview(null);
    setDetailTab("slots");
    const node = nodeMap.get(key);
    if (node?.rule_id) {
      void loadDetail(node.rule_id);
    } else {
      setDetail(null);
    }
  }, [nodeMap, loadDetail]);

  // 树加载/搜索变化后：无关键词时全展开，搜索态展开全部命中层级
  useEffect(() => {
    if (!tree?.root) return;
    if (!treeKeyword.trim()) {
      setExpandedKeys(collectExpandableKeys(tree.root));
      return;
    }
    const filtered = filterTreeByKeyword(tree.root, treeKeyword);
    if (filtered) setExpandedKeys(collectExpandableKeys(filtered));
  }, [tree, treeKeyword]);

  // 当前选择失效（首次进入 / 节点被删）时自动选第一个模板
  useEffect(() => {
    if (!tree?.root) return;
    const current = selectedKey ? nodeMap.get(selectedKey) : undefined;
    if (current) return;
    const first = findFirstRule(tree.root) ?? tree.root;
    setSelectedKey(first.key);
    setPreview(null);
    if (first.rule_id) {
      void loadDetail(first.rule_id);
    } else {
      setDetail(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tree, nodeMap, selectedKey]);

  const selectedNode = selectedKey ? nodeMap.get(selectedKey) : undefined;
  const detailReady = Boolean(detail && selectedNode?.rule_id === detail.id);

  // 全局智能助手页面上下文：当前选中的参数模板节点
  useAssistantPageContext({
    page_title: "ATP 参数模板",
    summary: selectedNode
      ? `正在查看参数模板节点「${selectedNode.label}」（类型：${selectedNode.node_type}，槽位：本级 ${selectedNode.defined_slots} / 生效 ${selectedNode.effective_slots}）`
      : "ATP 参数模板页面，可管理参数模板继承树、槽位定义与试算",
    data: selectedNode
      ? {
          node_key: selectedNode.key,
          label: selectedNode.label,
          node_type: selectedNode.node_type,
          rule_id: selectedNode.rule_id,
          defined_slots: selectedNode.defined_slots,
          effective_slots: selectedNode.effective_slots,
          status: selectedNode.status,
          inherited_from: selectedNode.inherited_from,
          dimensions: selectedNode.dimensions ?? null,
          template: detailReady && detail
            ? {
                id: detail.id,
                name: detail.name,
                tower_type: detail.tower_type,
                voltage_level: detail.voltage_level,
                circuit_count: detail.circuit_count,
                scene_type: detail.scene_type,
                arrester_config: detail.arrester_config,
                priority: detail.priority,
                enabled: detail.enabled,
              }
            : null,
        }
      : null,
  });
  const pathNodes = useMemo(
    () => (tree?.root && selectedKey ? findNodePath(tree.root, selectedKey) : []),
    [tree, selectedKey],
  );

  const displayRoot = useMemo(
    () => (tree?.root ? filterTreeByKeyword(tree.root, treeKeyword) : null),
    [tree, treeKeyword],
  );
  const treeData = useMemo(
    () => (displayRoot ? [toTreeData(displayRoot, t)] : []),
    [displayRoot, t],
  );

  const openDetailForRule = useCallback((ruleId: string) => {
    void loadDetail(ruleId);
  }, [loadDetail]);

  const disableTemplate = async () => {
    if (!detail) return;
    try {
      const response = await fetchWithAuth(`/api/v1/atp/param-templates/${detail.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...detail, enabled: !detail.enabled }),
      });
      if (!response.ok) throw new Error(await readApiError(response));
      message.success(detail.enabled ? t("已停用") : t("已启用"));
      await loadTree();
      openDetailForRule(detail.id);
    } catch (error) {
      message.error(error instanceof Error ? error.message : t("操作失败"));
    }
  };

  const removeTemplate = async () => {
    if (!detail) return;
    Modal.confirm({
      title: `${t("确认删除模板")}「${detail.name}」${t("？")}`,
      content: t("删除后该节点将回退到上层继承,不可恢复。"),
      okText: t("删除"),
      okButtonProps: { danger: true },
      cancelText: t("取消"),
      onOk: async () => {
        try {
          const response = await fetchWithAuth(`/api/v1/atp/param-templates/${detail.id}`, { method: "DELETE" });
          if (!response.ok) throw new Error(await readApiError(response));
          message.success(t("已删除"));
          setDetail(null);
          setPreview(null);
          setSelectedKey(null);
          await loadTree();
        } catch (error) {
          message.error(error instanceof Error ? error.message : t("删除失败"));
        }
      },
    });
  };

  const deriveChild = async () => {
    if (!detail) return;
    try {
      const response = await fetchWithAuth("/api/v1/atp/param-templates/derive", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ parent_id: detail.id }),
      });
      if (!response.ok) throw new Error(await readApiError(response));
      const derived = await response.json();
      setCreatingNew(true);
      setEditingForChild(true);
      form.setFieldsValue({
        name: derived.suggested_name,
        tower_type: derived.dimensions.tower_type ?? detail.tower_type,
        voltage_level: derived.dimensions.voltage_level ?? undefined,
        priority: 100,
        mode: "merge",
        fallback_to: undefined,
      });
      setSlotRows([]);
      openEditor(derived.inherited_slots);
    } catch (error) {
      message.error(error instanceof Error ? error.message : t("派生失败"));
    }
  };

  // 新建顶层模板（不带父级细分）
  const openCreate = () => {
    setCreatingNew(true);
    setEditingForChild(false);
    form.resetFields();
    form.setFieldsValue({ priority: 100, mode: "merge", fallback_enabled: true });
    setSlotRows([]);
    setEditing(true);
    void refreshSlotOptions();
  };

  const openEditor = (inherited?: Record<string, string>) => {
    if (!inherited) {
      // 编辑现有模板（细分入口会在调用前自行置 creatingNew/editingForChild）
      setCreatingNew(false);
      setEditingForChild(false);
    }
    if (detail && !inherited) {
      form.setFieldsValue({
        name: detail.name,
        tower_type: detail.tower_type,
        voltage_level: detail.voltage_level,
        circuit_count: detail.circuit_count,
        scene_type: detail.scene_type,
        arrester_config: detail.arrester_config,
        priority: detail.priority,
        mode: detail.mode,
        fallback_to: detail.fallback_to,
        fallback_enabled: detail.fallback_enabled,
      });
      setSlotRows(
        Object.entries(detail.slots ?? {}).map(([slot, spec]) => ({
          key: slot,
          slot,
          expr: spec.expr ?? spec.value ?? "",
          fmt: spec.fmt ?? 2,
          enabled: spec.enabled !== false,
          value: spec.value ?? "",
          when: spec.when ?? "",
          param: spec.param ?? undefined,
          // ZV 四变量等槽位靠 default 在「未注入」时兜底；保存时必须原样带回，
          // 否则一次「打开→保存」就会把 150/200/1350/2.5E8 退化成 "1."。
          defaultValue: spec.default !== undefined ? String(spec.default) : undefined,
        })),
      );
    }
    if (inherited) {
      form.setFieldsValue({ fallback_enabled: true, priority: 100 });
    }
    setEditing(true);
    void refreshSlotOptions();
  };

  const saveEditor = async () => {
    try {
      const values = await form.validateFields();
      const slots: Record<string, unknown> = {};
      slotRows.forEach((row) => {
        if (!row.slot) return;
        const spec: Record<string, unknown> = { fmt: row.fmt, enabled: row.enabled };
        if (row.param) spec.param = row.param;
        else if (row.value) spec.value = row.value;
        else spec.expr = row.expr;
        if (row.when) spec.when = row.when;
        if (row.defaultValue !== undefined && row.defaultValue !== "") spec.default = row.defaultValue;
        slots[row.slot] = spec;
      });
      // 「测试默认参数集」UI 已下线：不再提交 defaults 键 ——
      // 后端 update_template 是 `if "defaults" in payload` 才写入，故历史
      // defaults_json 原样保留，「无杆塔测试」路径仍可读取既有默认值。
      const payload = { ...values, slots };
      const url = creatingNew || !detail
        ? "/api/v1/atp/param-templates"
        : `/api/v1/atp/param-templates/${detail.id}`;
      const method = creatingNew || !detail ? "POST" : "PUT";
      const response = await fetchWithAuth(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      if (!response.ok) throw new Error(await readApiError(response));
      message.success(t("已保存（保存即生效）"));
      setEditing(false);
      setCreatingNew(false);
      setEditingForChild(false);
      const nextTree = await loadTree();
      const saved: TemplateDetail = await response.json();
      if (saved?.id) {
        // 塔型基模板的树 key 是 tower:xxx，细分模板是 rule:<id>；按 rule_id 反查最稳妥
        const targetKey = nextTree ? findNodeKeyByRuleId(nextTree.root, saved.id) : null;
        if (targetKey) setSelectedKey(targetKey);
        void loadDetail(saved.id);
      }
    } catch (error) {
      if (error instanceof Error && error.message) message.error(error.message);
    }
  };

  // 7 列宽度合计 100%：scroll.y 固定表头模式下 rc-table 依赖每列 width 生成 colgroup，
  // 未声明 width 的列会拿到 0 宽，导致表头文字逐字竖排把整行撑高。
  const slotColumns: ColumnsType<SlotRow> = [
    { title: t("槽位"), dataIndex: "slot", width: "13%", render: (v) => <Text code>{v}</Text> },
    {
      title: t("表达式 / 值 / 参数"),
      dataIndex: "expr",
      width: "26%",
      render: (v, row) =>
        row.param ? (
          <Space size={4}>
            <Tag color="purple">{t("参数")}</Tag>
            <Text code>{row.param}</Text>
          </Space>
        ) : row.value ? (
          <Text type="secondary">{t("字面量")} {row.value}</Text>
        ) : (
          <Text>{v}</Text>
        ),
    },
    {
      title: t("映射参数"),
      key: "ref_params",
      width: "16%",
      render: (_, row) => {
        const refs = slotParams[row.slot] ?? [];
        if (refs.length === 0) return <Text type="secondary" style={{ fontSize: 12 }}>—</Text>;
        return (
          <Space size={4} wrap>
            {refs.map((ref) => (
              <Tooltip
                key={ref.code}
                title={
                  ref.source_type === "line_binding"
                    ? `${t("线路导入绑定")}：${ref.via}`
                    : ref.source_type === "script"
                      ? `${ref.name}（${t("脚本计算")}）`
                      : t("字面量")
                }
              >
                <Tag color={ref.source_type === "line_binding" ? "geekblue" : "purple"} style={{ marginInlineEnd: 0 }}>
                  {ref.code}
                </Tag>
              </Tooltip>
            ))}
          </Space>
        );
      },
    },
    {
      title: t("参数来源"),
      key: "param_source",
      width: "20%",
      render: (_, row) => {
        const refs = slotParams[row.slot] ?? [];
        if (refs.length === 0) return <Text type="secondary" style={{ fontSize: 12 }}>—</Text>;
        return (
          <Space direction="vertical" size={2} style={{ width: "100%" }}>
            {refs.map((ref) => (
              <Tooltip key={ref.code} title={ref.via}>
                <Text style={{ fontSize: 12 }} ellipsis={{ tooltip: ref.via }}>
                  <Text code style={{ fontSize: 12 }}>{ref.code}</Text>{" "}
                  {ref.source_type === "line_binding" ? (
                    <Text type="secondary" style={{ fontSize: 12 }}>{ref.via}</Text>
                  ) : (
                    <Text type="secondary" style={{ fontSize: 12 }}>{t("脚本计算")}</Text>
                  )}
                </Text>
              </Tooltip>
            ))}
          </Space>
        );
      },
    },
    { title: t("格式"), dataIndex: "fmt", width: "7%", render: (v) => `${v} ${t("位")}` },
    {
      title: t("缺值兜底"),
      dataIndex: "defaultValue",
      width: "10%",
      render: (v: string | undefined) => (v ? <Text code>{v}</Text> : <Text type="secondary">—</Text>),
    },
    { title: t("启用"), dataIndex: "enabled", width: "8%", render: (v) => (v ? <Tag color="green">{t("启用")}</Tag> : <Tag>{t("关闭")}</Tag>) },
  ];

  const previewColumns: ColumnsType<ResolvedSlot> = [
    { title: t("槽位"), dataIndex: "slot", width: 130, render: (v) => <Text code>{v}</Text> },
    { title: t("值"), dataIndex: "value", width: 110 },
    {
      title: t("来源"),
      dataIndex: "source",
      render: (v, row) => (row.inherited ? <Tag color="orange">{t("继承")} · {v}</Tag> : <Tag color="blue">{t("本级")} · {v}</Tag>),
    },
    {
      title: "",
      width: 70,
      render: (_, row) => (preview?.diff.some((item) => item.slot === row.slot) ? <Tag color="red">{t("差异")}</Tag> : null),
    },
  ];

  // ── 右栏展示数据 ──
  const towerLabel = useCallback(
    (value: string | null | undefined) => {
      if (!value) return t("全部");
      return meta?.tower_types.find((item) => item.value === value)?.label
        ?? TOWER_TYPE_LABEL[value]
        ?? value;
    },
    [meta, t],
  );
  const optionLabel = useCallback(
    (options: { value: string; label: string }[] | undefined, value: string | null | undefined) =>
      value ? (options?.find((item) => item.value === value)?.label ?? value) : t("全部"),
    [t],
  );

  const dims = detailReady && detail
    ? {
        tower_type: detail.tower_type,
        voltage_level: detail.voltage_level,
        circuit_count: detail.circuit_count,
        scene_type: detail.scene_type,
        arrester_config: detail.arrester_config,
      }
    : (selectedNode?.dimensions ?? {});

  const dimensionChips = [
    { key: "tower", label: t("杆塔类型"), value: towerLabel(dims.tower_type), muted: !dims.tower_type },
    { key: "voltage", label: t("电压等级"), value: dims.voltage_level ? `${dims.voltage_level}kV` : t("全部"), muted: !dims.voltage_level },
    { key: "circuit", label: t("回路数量"), value: dims.circuit_count != null ? `${dims.circuit_count} ${t("回")}` : t("全部"), muted: dims.circuit_count == null },
    { key: "scene", label: t("场景"), value: optionLabel(meta?.scene_types, dims.scene_type), muted: !dims.scene_type },
    { key: "arrester", label: t("避雷器组合"), value: optionLabel(meta?.arrester_configs, dims.arrester_config), muted: !dims.arrester_config },
  ];

  const moreActions: MenuProps["items"] = detailReady && detail && canManage
    ? [
        { key: "derive", label: t("新建细分"), icon: <LpToolIcon name="plus" size={14} />, onClick: () => { setEditingForChild(true); void deriveChild(); } },
        { key: "toggle", label: detail.enabled ? t("停用") : t("启用"), onClick: () => void disableTemplate() },
        { key: "delete", label: t("删除"), icon: <LpToolIcon name="delete" size={14} />, danger: true, onClick: () => void removeTemplate() },
      ]
    : undefined;

  const switchDetailTab = (key: string) => {
    const next = key as "slots" | "preview";
    setDetailTab(next);
    if (next === "preview" && detail) {
      // 首次进入试算：用当前模板维度预填上下文，少点几次
      setPreviewCtx((ctx) => ({
        tower_type: ctx.tower_type ?? detail.tower_type ?? undefined,
        voltage_level: ctx.voltage_level ?? detail.voltage_level ?? undefined,
        circuit_count: ctx.circuit_count ?? detail.circuit_count ?? undefined,
        scene_type: ctx.scene_type ?? detail.scene_type ?? undefined,
        arrester_config: ctx.arrester_config ?? detail.arrester_config ?? undefined,
      }));
    }
  };

  // 非模板节点（全局 / 电压分组 / 继承塔型）的说明文案
  const nonRuleHint = (() => {
    if (!selectedNode || selectedNode.rule_id) return null;
    const isGlobal = selectedNode.node_type === "global";
    const hasChildren = Boolean(selectedNode.children?.length);
    return {
      message: isGlobal
        ? t("全局参数模板")
        : hasChildren
          ? t("该节点没有独立模板")
          : t("该电压下还没有任何模板"),
      description: isGlobal
        ? t("全局槽位由「ATP 计算参数管理」维护；下级模板默认继承这里的参数。")
        : selectedNode.inherited_from
          ? t("当前节点继承自「{name}」，可在其下新建细分模板或新建独立模板。").replace("{name}", selectedNode.inherited_from)
          : hasChildren
            ? t("该层是维度分组节点，请选择其下的模板节点查看槽位定义。")
            : t("可在其下新建模板，或选择其他节点查看槽位定义。"),
    };
  })();

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ModoTabs
        type="editable-card"
        hideAdd
        defaultActiveKey="list"
        className="modo-page-tabs"
        tabBarExtraContent={
          canManage ? (
            <Button type="primary" icon={<LpToolIcon name="plus" size={14} />} onClick={() => openCreate()}>
              {t("新建模板")}
            </Button>
          ) : null
        }
        items={[
          {
            key: "list",
            label: (
              <><FunctionOutlined /> {t("参数模板管理")}</>
            ),
            closable: false,
            children: (
              <div className="modo-page-card admin-atp-params-list-pane">
                <div className="admin-atp-models-page-body">
                  {/* 左：模板层级树 */}
                  <div className="admin-tpl-sider">
                    <Card
                      className="admin-atp-models-sider-card"
                      style={{ height: "100%", width: "100%", display: "flex", flexDirection: "column" }}
                      styles={{ body: { flex: 1, padding: 0, display: "flex", flexDirection: "column", minHeight: 0 } }}
                    >
                      <div className="admin-atp-models-sider-card-search">
                        <Input
                          className="admin-atp-models-search-input"
                          placeholder={t("搜索模板名称/塔型/电压/场景")}
                          prefix={<LpToolIcon name="search" size={14} />}
                          value={treeKeyword}
                          onChange={(event) => setTreeKeyword(event.target.value)}
                          allowClear
                        />
                      </div>
                      <div className="admin-atp-models-sider-menu">
                        {loading && !tree ? (
                          <div style={{ textAlign: "center", padding: 24 }}>
                            <Spin />
                          </div>
                        ) : treeData.length > 0 ? (
                          <Tree
                            blockNode
                            showLine={false}
                            treeData={treeData}
                            expandedKeys={expandedKeys}
                            selectedKeys={selectedKey ? [selectedKey] : []}
                            onExpand={(keys) => setExpandedKeys(keys.map(String))}
                            onSelect={(keys) => {
                              if (keys.length > 0) selectNode(String(keys[0]));
                            }}
                          />
                        ) : (
                          <Empty
                            image={Empty.PRESENTED_IMAGE_SIMPLE}
                            description={treeKeyword.trim() ? t("未找到匹配的模板节点") : t("暂无模板数据")}
                          />
                        )}
                      </div>
                    </Card>
                  </div>

                  {/* 右：模板详情 */}
                  <div className="admin-atp-models-main admin-tpl-main">
                    {!selectedNode ? (
                      <div className="admin-tpl-empty">
                        <Empty
                          image={Empty.PRESENTED_IMAGE_SIMPLE}
                          description={t("从左侧选择一个模板节点查看槽位定义")}
                        >
                          {canManage ? (
                            <Button type="primary" icon={<LpToolIcon name="plus" size={14} />} onClick={() => openCreate()}>
                              {t("新建模板")}
                            </Button>
                          ) : null}
                        </Empty>
                      </div>
                    ) : (
                      <div className="admin-tpl-detail">
                        <div className="admin-tpl-detail-head">
                          <div className="admin-tpl-detail-identity">
                            <span className="admin-tpl-detail-icon" aria-hidden>
                              {selectedNode.rule_id ? <FunctionOutlined /> : <FolderFilled />}
                            </span>
                            <div className="admin-tpl-detail-heading">
                              <div className="admin-tpl-detail-title-row">
                                <span className="admin-tpl-detail-title" title={selectedNode.label}>{selectedNode.label}</span>
                                <Tag
                                  color={selectedNode.rule_id ? "blue" : undefined}
                                  className="shrink-0"
                                  style={{ marginInlineEnd: 0 }}
                                >
                                  {nodeStateMeta(selectedNode, t).text}
                                </Tag>
                                {detailReady && detail && !detail.enabled ? <Tag color="red" className="shrink-0">{t("已停用")}</Tag> : null}
                              </div>
                              <div className="admin-tpl-detail-path">
                                {pathNodes.map((node, index) => (
                                  <span key={node.key}>
                                    {index > 0 ? <span className="admin-tpl-path-sep">/</span> : null}
                                    <span className={index === pathNodes.length - 1 ? "is-current" : undefined}>{node.label}</span>
                                  </span>
                                ))}
                                <span className="admin-tpl-path-note">
                                  {t("槽位")} {selectedNode.defined_slots}/{selectedNode.effective_slots}
                                </span>
                              </div>
                            </div>
                          </div>
                          <Space size={8} className="shrink-0">
                            {detailReady ? (
                              <>
                                {canManage ? (
                                  <Button icon={<LpToolIcon name="edit" size={14} />} onClick={() => openEditor()}>
                                    {t("编辑")}
                                  </Button>
                                ) : null}
                                <Button icon={<ExperimentOutlined />} onClick={() => switchDetailTab("preview")}>
                                  {t("试算")}
                                </Button>
                                {canManage && moreActions?.length ? (
                                  <Dropdown menu={{ items: moreActions }} trigger={["click"]}>
                                    <Button icon={<LpToolIcon name="more" size={14} />} aria-label={t("更多操作")} />
                                  </Dropdown>
                                ) : null}
                              </>
                            ) : canManage && !selectedNode.rule_id ? (
                              <Button type="primary" icon={<LpToolIcon name="plus" size={14} />} onClick={() => openCreate()}>
                                {t("新建模板")}
                              </Button>
                            ) : null}
                          </Space>
                        </div>

                        <div className="admin-tpl-chips">
                          {dimensionChips.map((chip) => (
                            <span key={chip.key} className={`admin-tpl-chip${chip.muted ? " is-muted" : ""}`}>
                              <span className="admin-tpl-chip-label">{chip.label}</span>
                              <span className="admin-tpl-chip-value">{chip.value}</span>
                            </span>
                          ))}
                          {detailReady && detail ? (
                            <>
                              <span className="admin-tpl-chip is-meta">
                                <span className="admin-tpl-chip-label">{t("优先级")}</span>
                                <span className="admin-tpl-chip-value">{detail.priority}</span>
                              </span>
                              <span className="admin-tpl-chip is-meta">
                                <span className="admin-tpl-chip-label">{t("特异性")}</span>
                                <span className="admin-tpl-chip-value">{detail.specificity}</span>
                              </span>
                              <span className="admin-tpl-chip is-meta">
                                <span className="admin-tpl-chip-label">{t("合并方式")}</span>
                                <span className="admin-tpl-chip-value">{detail.mode === "replace" ? t("整块替换") : t("逐槽位合并")}</span>
                              </span>
                              {detail.fallback_to ? (
                                <span className="admin-tpl-chip is-meta">
                                  <span className="admin-tpl-chip-label">{t("wine 回退")}</span>
                                  <span className="admin-tpl-chip-value">{towerLabel(detail.fallback_to)}</span>
                                </span>
                              ) : null}
                            </>
                          ) : null}
                        </div>

                        {nonRuleHint ? (
                          <Alert
                            type="info"
                            showIcon
                            message={nonRuleHint.message}
                            description={nonRuleHint.description}
                          />
                        ) : detailLoading && !detailReady ? (
                          <div style={{ textAlign: "center", padding: "48px 0" }}>
                            <Spin />
                          </div>
                        ) : detailReady && detail ? (
                          <Tabs
                            className="admin-tpl-tabs"
                            activeKey={detailTab}
                            onChange={switchDetailTab}
                            items={[
                              {
                                key: "slots",
                                label: `${t("槽位定义")} (${detail.defined_slots})`,
                                children: (
                                  <div className="admin-tpl-section">
                                    <Table
                                      size="small"
                                      rowKey="slot"
                                      pagination={false}
                                      scroll={{ y: 420 }}
                                      columns={slotColumns}
                                      dataSource={Object.entries(detail.slots ?? {}).map(([slot, spec]) => ({
                                        key: slot,
                                        slot,
                                        expr: spec.expr ?? "",
                                        fmt: spec.fmt ?? 2,
                                        enabled: spec.enabled !== false,
                                        value: spec.value ?? undefined,
                                        when: spec.when ?? undefined,
                                        param: spec.param ?? undefined,
                                        defaultValue: spec.default !== undefined ? String(spec.default) : undefined,
                                      }))}
                                      locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t("该模板没有定义槽位")} /> }}
                                    />
                                    <Text type="secondary" className="admin-tpl-note">
                                      {t("更新于")} {detail.updated_at ? new Date(detail.updated_at).toLocaleString() : "-"}
                                      {detail.updated_by ? ` · ${detail.updated_by}` : ""}
                                    </Text>
                                  </div>
                                ),
                              },
                              {
                                key: "preview",
                                label: t("试算"),
                                children: (
                                  <div className="admin-tpl-section">
                                    <div className="admin-tpl-preview-bar">
                                      <Space wrap size={8}>
                                        <Select
                                          style={{ width: 170 }}
                                          placeholder={t("杆塔类型")}
                                          allowClear
                                          value={previewCtx.tower_type}
                                          options={(meta?.tower_types ?? []).map((item) => ({ value: item.value, label: t(item.label) }))}
                                          onChange={(value) => setPreviewCtx((ctx) => ({ ...ctx, tower_type: value }))}
                                        />
                                        <Select
                                          style={{ width: 120 }}
                                          placeholder={t("电压等级")}
                                          allowClear
                                          value={previewCtx.voltage_level}
                                          options={(meta?.voltages ?? []).map((item) => ({ value: item, label: `${item}kV` }))}
                                          onChange={(value) => setPreviewCtx((ctx) => ({ ...ctx, voltage_level: value }))}
                                        />
                                        <Select
                                          style={{ width: 120 }}
                                          placeholder={t("回路数量")}
                                          allowClear
                                          value={previewCtx.circuit_count}
                                          options={[1, 2, 4].map((item) => ({ value: item, label: `${item} ${t("回")}` }))}
                                          onChange={(value) => setPreviewCtx((ctx) => ({ ...ctx, circuit_count: value }))}
                                        />
                                        <Select
                                          style={{ width: 140 }}
                                          placeholder={t("场景")}
                                          allowClear
                                          value={previewCtx.scene_type}
                                          options={(meta?.scene_types ?? []).map((item) => ({ value: item.value, label: t(item.label) }))}
                                          onChange={(value) => setPreviewCtx((ctx) => ({ ...ctx, scene_type: value }))}
                                        />
                                        <Select
                                          style={{ width: 160 }}
                                          placeholder={t("避雷器组合")}
                                          allowClear
                                          value={previewCtx.arrester_config}
                                          options={(meta?.arrester_configs ?? []).map((item) => ({ value: item.value, label: t(item.label) }))}
                                          onChange={(value) => setPreviewCtx((ctx) => ({ ...ctx, arrester_config: value }))}
                                        />
                                      </Space>
                                      <Button type="primary" ghost icon={<ExperimentOutlined />} onClick={() => void runPreview()}>
                                        {t("试算")}
                                      </Button>
                                    </div>
                                    {preview ? (
                                      <>
                                        <div className="admin-tpl-chain">
                                          <Text type="secondary">{t("命中链（粗 → 细）：")}</Text>{" "}
                                          {preview.chain.map((item, index) => (
                                            <Tag key={item} color={index === preview.chain.length - 1 ? "blue" : "default"}>
                                              {item}
                                            </Tag>
                                          ))}
                                          {preview.diff.length ? <Tag color="red">{t("本层定义/覆盖")} {preview.diff.length} {t("个槽位")}</Tag> : null}
                                        </div>
                                        <Table
                                          size="small"
                                          rowKey="slot"
                                          pagination={false}
                                          scroll={{ y: 360 }}
                                          columns={previewColumns}
                                          dataSource={preview.slots}
                                        />
                                      </>
                                    ) : (
                                      <Text type="secondary" className="admin-tpl-note">
                                        {t("选择上下文后点击「试算」，会显示命中链、每个槽位的最终值与来源、以及被本层覆盖的槽位。")}
                                      </Text>
                                    )}
                                  </div>
                                ),
                              },
                            ]}
                          />
                        ) : (
                          <div className="admin-tpl-empty">
                            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t("模板数据加载失败，请重新选择该节点")} />
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            ),
          },
        ]}
      />

      {/* ── 编辑 / 新建 / 新建细分弹窗（逻辑不变） ── */}
      <Modal
        open={editing}
        title={
          creatingNew
            ? (editingForChild ? t("新建细分模板") : t("新建模板"))
            : detail
              ? `${t("编辑")}：${detail.name}`
              : t("新建模板")
        }
        width={880}
        onCancel={() => setEditing(false)}
        onOk={() => void saveEditor()}
        okText={t("保存并生效")}
      >
        <Form form={form} layout="vertical">
          <Row gutter={16}>
            <Col span={12}>
              <Form.Item name="name" label={t("名称")} rules={[{ required: true }]} tooltip={t("模板名称，如：猫头型 · 220kV")}>
                <Input placeholder={t("如：猫头型 · 220kV")} />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="tower_type" label={t("杆塔类型")} tooltip={t("匹配条件；留空 = 通配所有塔型")}>
                <Select
                  allowClear
                  placeholder={t("选择杆塔类型")}
                  options={(meta?.tower_types ?? []).map((item) => ({ value: item.value, label: t(item.label) }))}
                  onChange={() => void refreshSlotOptions()}
                />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="voltage_level" label={t("电压等级")} tooltip={t("匹配条件；留空 = 通配所有电压等级")}>
                <Select allowClear placeholder={t("选择电压等级")} options={(meta?.voltages ?? []).map((item) => ({ value: item, label: `${item}kV` }))} onChange={() => void refreshSlotOptions()} />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="circuit_count" label={t("回路数量")} tooltip={t("匹配条件；留空 = 通配")}>
                <Select allowClear placeholder={t("选择回路数量")} options={[1, 2, 4].map((item) => ({ value: item, label: `${item} ${t("回")}` }))} />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="scene_type" label={t("场景")} tooltip={t("匹配条件；留空 = 通配")}>
                <Select allowClear placeholder={t("选择场景")} options={(meta?.scene_types ?? []).map((item) => ({ value: item.value, label: t(item.label) }))} onChange={() => void refreshSlotOptions()} />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="arrester_config" label={t("避雷器组合")} tooltip={t("匹配条件；留空 = 通配")}>
                <Select allowClear placeholder={t("选择避雷器组合")} options={(meta?.arrester_configs ?? []).map((item) => ({ value: item.value, label: t(item.label) }))} onChange={() => void refreshSlotOptions()} />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="priority" label={t("优先级")} initialValue={100} tooltip={t("数字越小越优先；条件越细的模板优先级更高，此值用于同级兜底排序")} rules={[{ type: "number", min: 0, max: 10000, message: t("优先级须在 0~10000 之间") }]}>
                <InputNumber style={{ width: "100%" }} min={0} max={9999} />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="mode" label={t("合并方式")} initialValue="merge" tooltip={t("逐槽位合并：只覆盖填了的槽位，未填继承上层；整块替换：整套槽位用自己的")}>
                <Select
                  options={[
                    { value: "merge", label: t("逐槽位合并") },
                    { value: "replace", label: t("整块替换") },
                  ]}
                />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="fallback_to" label={t("wine 回退到")} tooltip={t("槽位公式算不出来时回退到哪个塔型的模板继续算；留空 = 不回退")}>
                <Select allowClear placeholder={t("选择回退塔型")} options={(meta?.tower_types ?? []).map((item) => ({ value: item.value, label: t(item.label) }))} />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="fallback_enabled" label={t("启用回退")} valuePropName="checked" initialValue={true} tooltip={t("回退行为的总开关")}>
                <Switch />
              </Form.Item>
            </Col>
          </Row>
        </Form>

        <Table
          size="small"
          rowKey="key"
          pagination={false}
          dataSource={slotRows}
          columns={[
            {
              title: t("槽位"),
              dataIndex: "slot",
              width: 130,
              render: (value: string, row: SlotRow) => (
                <Select
                  showSearch
                  style={{ width: 120 }}
                  loading={slotOptionsLoading}
                  value={value || undefined}
                  options={(slotOptions.length > 0 ? slotOptions : meta?.slot_names ?? []).map((item) => ({ value: item, label: item }))}
                  onChange={(next) => setSlotRows((rows) => rows.map((item) => (item.key === row.key ? { ...item, slot: next, key: next } : item)))}
                />
              ),
            },
            {
              title: t("参数引用（可选）"),
              dataIndex: "param",
              width: 180,
              render: (value: string | undefined, row: SlotRow) => (
                <Select
                  showSearch
                  allowClear
                  style={{ width: 160 }}
                  value={value || undefined}
                  placeholder={t("选注册表参数（ATP计算参数管理）")}
                  options={paramCodes.map((item) => ({ value: item, label: item }))}
                  onChange={(next) =>
                    setSlotRows((rows) => rows.map((item) => (item.key === row.key ? { ...item, param: next, expr: next ? "" : item.expr, value: next ? "" : item.value } : item)))
                  }
                />
              ),
            },
            {
              title: t("表达式（或字面量）"),
              dataIndex: "expr",
              render: (value: string, row: SlotRow) => (
                <Input
                  value={value}
                  disabled={!!row.param}
                  placeholder={row.param ? t("已选参数引用") : t("如：abs(h_u - insul_m - v(10/3,1.5,10/3,14/3,14/3,8,14/3,0))")}
                  onChange={(event) => setSlotRows((rows) => rows.map((item) => (item.key === row.key ? { ...item, expr: event.target.value } : item)))}
                />
              ),
            },
            {
              title: t("引用参数"),
              key: "edit_ref_params",
              width: 190,
              render: (_, row: SlotRow) => {
                // 从表达式（或已选参数引用）里按词边界匹配注册表参数 code
                const source = row.param || row.expr || "";
                if (!source) return <Text type="secondary" style={{ fontSize: 12 }}>—</Text>;
                const refs = Object.values(paramSources).filter((ref) => {
                  if (!ref.code) return false;
                  const re = new RegExp(`\\b${ref.code}\\b`);
                  return re.test(source);
                });
                if (refs.length === 0) return <Text type="secondary" style={{ fontSize: 12 }}>—</Text>;
                return (
                  <Space size={4} wrap>
                    {refs.map((ref) => (
                      <Tooltip
                        key={ref.code}
                        title={
                          ref.source_type === "line_binding"
                            ? `${t("线路导入绑定")}：${ref.via}`
                            : ref.source_type === "script"
                              ? `${ref.name}（${t("脚本计算")}：${ref.via}）`
                              : `${t("字面量")}：${ref.via}`
                        }
                      >
                        <Tag color={ref.source_type === "line_binding" ? "geekblue" : "purple"} style={{ marginInlineEnd: 0 }}>
                          {ref.code}
                        </Tag>
                      </Tooltip>
                    ))}
                  </Space>
                );
              },
            },
            {
              title: t("格式"),
              dataIndex: "fmt",
              width: 90,
              render: (value: number, row: SlotRow) => (
                <InputNumber
                  min={0}
                  max={10}
                  value={value}
                  onChange={(next) => setSlotRows((rows) => rows.map((item) => (item.key === row.key ? { ...item, fmt: Number(next ?? 2) } : item)))}
                />
              ),
            },
            {
              title: t("缺值兜底（可选）"),
              dataIndex: "defaultValue",
              width: 140,
              render: (value: string | undefined, row: SlotRow) => (
                <Input
                  value={value ?? ""}
                  placeholder={t("如：150.")}
                  onChange={(event) =>
                    setSlotRows((rows) => rows.map((item) => (item.key === row.key ? { ...item, defaultValue: event.target.value } : item)))
                  }
                />
              ),
            },
            {
              title: t("启用"),
              dataIndex: "enabled",
              width: 70,
              render: (value: boolean, row: SlotRow) => (
                <Switch
                  checked={value}
                  onChange={(next) => setSlotRows((rows) => rows.map((item) => (item.key === row.key ? { ...item, enabled: next } : item)))}
                />
              ),
            },
          ]}
          footer={() => (
            <Space>
              <Button
                size="small"
                icon={<LpToolIcon name="plus" size={14} />}
                onClick={() =>
                  setSlotRows((rows) => [...rows, { key: `new-${rows.length}-${Date.now()}`, slot: "", expr: "", fmt: 2, enabled: true }])
                }
              >
                {t("添加槽位")}
              </Button>
              <Tooltip title={t("保存时后端会做表达式语法与变量校验")}>
                <Text type="secondary">{t("仅需填写与上层不同的槽位")}</Text>
              </Tooltip>
            </Space>
          )}
        />
      </Modal>
    </div>
  );
}
