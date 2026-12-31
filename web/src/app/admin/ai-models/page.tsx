"use client";

import { LpToolIcon } from "@/lib/lp-tool-icons";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  App,
  Button,
  Form,
  Input,
  InputNumber,
  Modal,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
} from "antd";
import type { ColumnsType } from "antd/es/table";
import {
  ApiOutlined,
  StarOutlined,
} from "@ant-design/icons";

import { useAuth } from "@/components/auth-provider";
import { useAssistantPageContext } from "@/components/assistant/assistant-context";
import {
  apiCopyModel,
  apiCreateModel,
  apiDebugModel,
  apiDeleteModel,
  apiGetAssistantConfig,
  apiListModelProviders,
  apiListModels,
  apiSetModelDefault,
  apiTestModel,
  apiUpdateAssistantConfig,
  apiUpdateModel,
  type ModelPayload,
} from "@/lib/ai-chat-api";
import type { ModelDebugResult, ModelItem, ModelProvider } from "@/types/ai-chat";

const { Text } = Typography;

const TYPE_LABELS: Record<string, string> = {
  chat: "对话",
  embedding: "向量",
  rerank: "重排",
  vllm: "视觉",
  asr: "语音",
};

const SCOPE_LABELS: Record<string, string> = {
  personal: "个人",
  system: "系统",
};

export default function AiModelsPage() {
  const { message: toast } = App.useApp();
  const { user, initializing } = useAuth();
  const [form] = Form.useForm();

  const [models, setModels] = useState<ModelItem[]>([]);
  const [providers, setProviders] = useState<ModelProvider[]>([]);
  const [isAdmin, setIsAdmin] = useState(false);
  const [loading, setLoading] = useState(false);
  const [typeFilter, setTypeFilter] = useState<string>("");
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<ModelItem | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);

  const [debugTarget, setDebugTarget] = useState<ModelItem | null>(null);
  const [debugInput, setDebugInput] = useState("你好，请介绍一下你自己");
  const [debugResult, setDebugResult] = useState<ModelDebugResult | null>(null);
  const [debugLoading, setDebugLoading] = useState(false);

  const [assistantEnabled, setAssistantEnabled] = useState(true);
  const [assistantSaving, setAssistantSaving] = useState(false);

  // 全局智能助手页面上下文：AI 模型管理
  const activeModel = editing ?? debugTarget;
  useAssistantPageContext({
    page_title: "AI 模型管理",
    summary: activeModel
      ? `正在查看 AI 模型「${activeModel.display_name || activeModel.name}」（类型：${TYPE_LABELS[activeModel.type] || activeModel.type}，范围：${SCOPE_LABELS[activeModel.scope] || activeModel.scope}，状态：${activeModel.status}）`
      : `AI 模型管理页面，共 ${models.length} 个模型，可管理对话/向量/重排/视觉/语音模型及全局智能助手开关`,
    data: activeModel
      ? {
          model_id: activeModel.id,
          name: activeModel.name,
          display_name: activeModel.display_name,
          type: activeModel.type,
          scope: activeModel.scope,
          provider: activeModel.provider,
          status: activeModel.status,
          is_default: activeModel.is_default,
          base_url: activeModel.base_url,
        }
      : { total: models.length, assistant_enabled: assistantEnabled },
  });

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiListModels(typeFilter ? { type: typeFilter } : undefined);
      if (res.success) {
        setModels(res.data?.items || []);
        setIsAdmin(!!res.data?.is_admin);
      }
    } catch (e) {
      toast.error((e as Error)?.message || "加载模型失败");
    } finally {
      setLoading(false);
    }
  }, [toast, typeFilter]);

  useEffect(() => {
    if (!user) return;
    void load();
    void (async () => {
      try {
        const res = await apiListModelProviders();
        if (res.success) setProviders(res.data?.items || []);
      } catch {
        // ignore
      }
    })();
    void (async () => {
      try {
        const res = await apiGetAssistantConfig();
        if (res.success) setAssistantEnabled(!!res.data?.enabled);
      } catch {
        // ignore
      }
    })();
  }, [user, load]);

  const toggleAssistant = useCallback(
    async (checked: boolean) => {
      setAssistantSaving(true);
      try {
        const res = await apiUpdateAssistantConfig(checked);
        if (res.success) {
          setAssistantEnabled(!!res.data?.enabled);
          toast.success(checked ? "全局智能助手已开启" : "全局智能助手已关闭");
        }
      } catch (e) {
        toast.error((e as Error)?.message || "更新全局智能助手开关失败");
      } finally {
        setAssistantSaving(false);
      }
    },
    [toast],
  );

  const openCreate = useCallback(() => {
    setEditing(null);
    form.resetFields();
    form.setFieldsValue({
      scope: "personal",
      type: "chat",
      source: "remote",
      interface_type: "openai",
      supports_vision: false,
      is_default: false,
      thinking_control: "",
    });
    setModalOpen(true);
  }, [form]);

  const openEdit = useCallback(
    (m: ModelItem) => {
      setEditing(m);
      form.setFieldsValue({
        scope: m.scope,
        type: m.type,
        provider: m.provider || undefined,
        name: m.name,
        display_name: m.display_name,
        base_url: m.base_url,
        api_key: "",
        interface_type: m.interface_type || "openai",
        dimension: m.dimension ?? undefined,
        supports_vision: m.supports_vision,
        thinking_control: m.thinking_control || "",
        max_tokens: m.max_tokens ?? undefined,
        context_window_tokens: m.context_window_tokens ?? undefined,
        max_concurrency: m.max_concurrency ?? undefined,
        min_interval_s: m.min_interval_s ?? undefined,
        description: m.description,
        is_default: m.is_default,
      });
      setModalOpen(true);
    },
    [form],
  );

  const handleProviderChange = useCallback(
    (provider: string) => {
      const type = form.getFieldValue("type") as string;
      const hit = providers.find((p) => p.value === provider);
      const url = hit?.defaultUrls?.[type];
      if (url && !form.getFieldValue("base_url")) {
        form.setFieldValue("base_url", url);
      }
    },
    [form, providers],
  );

  const submit = useCallback(async () => {
    try {
      const values = await form.validateFields();
      const payload: ModelPayload = {
        scope: values.scope,
        type: values.type,
        name: values.name,
        display_name: values.display_name || null,
        provider: values.provider || null,
        base_url: values.base_url || null,
        api_key: values.api_key || undefined,
        interface_type: values.interface_type || "openai",
        dimension: values.dimension ?? null,
        supports_vision: !!values.supports_vision,
        thinking_control: values.thinking_control || null,
        max_tokens: values.max_tokens ?? null,
        context_window_tokens: values.context_window_tokens ?? null,
        max_concurrency: values.max_concurrency ?? null,
        min_interval_s: values.min_interval_s ?? null,
        description: values.description || null,
        is_default: !!values.is_default,
      };
      setSaving(true);
      if (editing) {
        await apiUpdateModel(editing.id, payload);
        toast.success("模型已更新");
      } else {
        await apiCreateModel(payload);
        toast.success("模型已创建");
      }
      setModalOpen(false);
      await load();
    } catch (e) {
      if ((e as { errorFields?: unknown })?.errorFields) return;
      toast.error((e as Error)?.message || "保存失败");
    } finally {
      setSaving(false);
    }
  }, [editing, form, load, toast]);

  const testConnection = useCallback(async () => {
    try {
      const values = await form.validateFields(["base_url", "api_key", "name"]);
      setTesting(true);
      const res = await apiTestModel({
        base_url: values.base_url || "",
        api_key: values.api_key || "",
        model: values.name || "",
      });
      if (res.success && res.data?.ok) {
        toast.success(
          res.data.model_matches === false
            ? "连接成功，但模型列表中未找到该模型名"
            : "连接成功",
        );
      } else {
        toast.error(res.data?.error || "连接失败");
      }
    } catch (e) {
      if ((e as { errorFields?: unknown })?.errorFields) return;
      toast.error((e as Error)?.message || "连接测试失败");
    } finally {
      setTesting(false);
    }
  }, [form, toast]);

  const runDebug = useCallback(async () => {
    if (!debugTarget) return;
    setDebugLoading(true);
    setDebugResult(null);
    try {
      const res = await apiDebugModel(debugTarget.id, {
        input: debugInput,
        options: { temperature: 0.7, max_tokens: 512 },
      });
      setDebugResult(res.data || null);
    } catch (e) {
      setDebugResult({ ok: false, error: (e as Error)?.message || "调试失败" });
    } finally {
      setDebugLoading(false);
    }
  }, [debugInput, debugTarget]);

  const columns: ColumnsType<ModelItem> = useMemo(
    () => [
      {
        title: "模型",
        dataIndex: "display_name",
        key: "name",
        render: (_, m) => (
          <div>
            <div style={{ fontWeight: 600 }}>
              {m.display_name || m.name}{" "}
              {m.is_default && <Tag color="gold">默认</Tag>}
            </div>
            <Text type="secondary" style={{ fontSize: 12 }}>
              {m.name}
            </Text>
          </div>
        ),
      },
      {
        title: "类型",
        dataIndex: "type",
        key: "type",
        width: 90,
        render: (v: string) => <Tag>{TYPE_LABELS[v] || v}</Tag>,
      },
      {
        title: "级别",
        dataIndex: "scope",
        key: "scope",
        width: 90,
        render: (v: string) => <Tag color={v === "system" ? "blue" : "default"}>{SCOPE_LABELS[v] || v}</Tag>,
      },
      {
        title: "厂商",
        dataIndex: "provider",
        key: "provider",
        width: 110,
        render: (v: string) => v || "-",
      },
      {
        title: "接口地址",
        dataIndex: "base_url",
        key: "base_url",
        ellipsis: true,
        render: (v: string) => v || "-",
      },
      {
        title: "密钥",
        dataIndex: "api_key_configured",
        key: "api_key",
        width: 110,
        render: (v: boolean, m) =>
          v ? <Text type="secondary">{m.api_key_masked || "已配置"}</Text> : <Text type="danger">未配置</Text>,
      },
      {
        title: "操作",
        key: "actions",
        width: 260,
        render: (_, m) => (
          <Space size={4}>
            {!m.is_default && (
              <Tooltip title="设为默认">
                <Button
                  type="text"
                  size="small"
                  icon={<StarOutlined />}
                  onClick={async () => {
                    try {
                      await apiSetModelDefault(m.id);
                      toast.success("已设为默认模型");
                      await load();
                    } catch (e) {
                      toast.error((e as Error)?.message || "操作失败");
                    }
                  }}
                />
              </Tooltip>
            )}
            <Tooltip title="调试">
              <Button
                type="text"
                size="small"
                icon={<ApiOutlined />}
                onClick={() => {
                  setDebugTarget(m);
                  setDebugResult(null);
                }}
              />
            </Tooltip>
            <Tooltip title="复制">
              <Button
                type="text"
                size="small"
                icon={<LpToolIcon name="copy" size={14} />}
                onClick={async () => {
                  try {
                    await apiCopyModel(m.id);
                    toast.success("已复制模型");
                    await load();
                  } catch (e) {
                    toast.error((e as Error)?.message || "复制失败");
                  }
                }}
              />
            </Tooltip>
            <Tooltip title="编辑">
              <Button type="text" size="small" icon={<LpToolIcon name="edit" size={14} />} onClick={() => openEdit(m)} />
            </Tooltip>
            <Tooltip title="删除">
              <Button
                type="text"
                size="small"
                danger
                icon={<LpToolIcon name="delete" size={14} />}
                onClick={() => {
                  Modal.confirm({
                    title: "删除模型",
                    content: `确认删除模型「${m.display_name || m.name}」？`,
                    okText: "删除",
                    okButtonProps: { danger: true },
                    cancelText: "取消",
                    onOk: async () => {
                      try {
                        await apiDeleteModel(m.id);
                        toast.success("已删除");
                        await load();
                      } catch (e) {
                        toast.error((e as Error)?.message || "删除失败");
                      }
                    },
                  });
                }}
              />
            </Tooltip>
          </Space>
        ),
      },
    ],
    [load, openEdit, toast],
  );

  if (initializing) return null;

  return (
    <div className="modo-page-card ai-models-page">
      <div className="ai-models-toolbar">
        <div>
          <h2 style={{ margin: 0 }}>模型配置</h2>
          <Text type="secondary">
            配置智能问答使用的模型（OpenAI 兼容接口）。系统级模型由管理员维护，个人级模型仅自己可见。
          </Text>
        </div>
        <Space>
          <Select
            value={typeFilter}
            onChange={(v) => setTypeFilter(v)}
            style={{ width: 140 }}
            options={[
              { value: "", label: "全部类型" },
              ...Object.entries(TYPE_LABELS).map(([value, label]) => ({ value, label })),
            ]}
          />
          <Button icon={<LpToolIcon name="refresh" size={14} />} onClick={() => void load()}>
            刷新
          </Button>
          <Button type="primary" icon={<LpToolIcon name="plus" size={14} />} onClick={openCreate}>
            新建模型
          </Button>
        </Space>
      </div>

      {isAdmin && (
        <div className="ai-models-assistant-switch">
          <Switch
            checked={assistantEnabled}
            loading={assistantSaving}
            onChange={(checked) => void toggleAssistant(checked)}
          />
          <div>
            <Text strong>全局智能助手</Text>
            <div>
              <Text type="secondary" style={{ fontSize: 12 }}>
                开启后任意页面右下角可唤起智能助手；关闭后全局隐藏入口并拒绝助手请求。
              </Text>
            </div>
          </div>
        </div>
      )}

      <Table<ModelItem>
        rowKey="id"
        loading={loading}
        columns={columns}
        dataSource={models}
        pagination={{ pageSize: 20, showSizeChanger: false }}
        size="middle"
      />

      <Modal
        open={modalOpen}
        title={editing ? "编辑模型" : "新建模型"}
        onOk={() => void submit()}
        onCancel={() => setModalOpen(false)}
        confirmLoading={saving}
        okText="保存"
        cancelText="取消"
        width={680}
        destroyOnHidden
      >
        <Form form={form} layout="vertical" style={{ marginTop: 12 }}>
          <div className="ai-models-form-grid">
            <Form.Item name="scope" label="级别" rules={[{ required: true }]}>
              <Select
                options={[
                  { value: "personal", label: "个人（仅自己可见）" },
                  ...(isAdmin ? [{ value: "system", label: "系统（全平台共享）" }] : []),
                ]}
              />
            </Form.Item>
            <Form.Item name="type" label="类型" rules={[{ required: true }]}>
              <Select
                options={Object.entries(TYPE_LABELS).map(([value, label]) => ({ value, label }))}
              />
            </Form.Item>
            <Form.Item name="provider" label="厂商">
              <Select
                allowClear
                placeholder="选择厂商自动填充地址"
                onChange={handleProviderChange}
                options={providers.map((p) => ({ value: p.value, label: p.label }))}
              />
            </Form.Item>
            <Form.Item name="interface_type" label="接口协议">
              <Select
                options={[
                  { value: "openai", label: "OpenAI 兼容（/v1）" },
                  { value: "oip", label: "OIP（暂不支持）" },
                ]}
              />
            </Form.Item>
          </div>
          <Form.Item
            name="name"
            label="模型名（调用时传给接口的 model 字段）"
            rules={[{ required: true, message: "请输入模型名" }]}
          >
            <Input placeholder="如 deepseek-chat / gpt-4o-mini" />
          </Form.Item>
          <Form.Item name="display_name" label="显示名称">
            <Input placeholder="可选，列表中展示的名称" />
          </Form.Item>
          <Form.Item
            name="base_url"
            label="接口地址"
            rules={[{ required: true, message: "请输入接口地址" }]}
          >
            <Input placeholder="如 https://api.deepseek.com/v1" />
          </Form.Item>
          <Form.Item
            name="api_key"
            label="API Key"
            extra={editing?.api_key_configured ? `已配置：${editing.api_key_masked}（留空保持不变）` : undefined}
          >
            <Input.Password placeholder="sk-..." autoComplete="new-password" />
          </Form.Item>
          <div className="ai-models-form-grid">
            <Form.Item name="dimension" label="向量维度（向量模型）">
              <InputNumber min={1} style={{ width: "100%" }} placeholder="如 1024" />
            </Form.Item>
            <Form.Item name="thinking_control" label="深度思考控制">
              <Select
                options={[
                  { value: "", label: "跟随模型默认" },
                  { value: "on", label: "开启" },
                  { value: "off", label: "关闭" },
                ]}
              />
            </Form.Item>
            <Form.Item name="max_tokens" label="最大输出 token">
              <InputNumber min={1} style={{ width: "100%" }} placeholder="默认 4096" />
            </Form.Item>
            <Form.Item name="context_window_tokens" label="上下文窗口 token">
              <InputNumber min={1} style={{ width: "100%" }} placeholder="可选" />
            </Form.Item>
            <Form.Item name="max_concurrency" label="并发上限">
              <InputNumber min={1} style={{ width: "100%" }} placeholder="可选" />
            </Form.Item>
            <Form.Item name="min_interval_s" label="最小请求间隔（秒）">
              <InputNumber min={0} step={0.1} style={{ width: "100%" }} placeholder="可选" />
            </Form.Item>
          </div>
          <div className="ai-models-form-switches">
            <Form.Item name="supports_vision" label="支持视觉（图片输入）" valuePropName="checked">
              <Switch />
            </Form.Item>
            <Form.Item name="is_default" label="设为默认模型" valuePropName="checked">
              <Switch />
            </Form.Item>
          </div>
          <Form.Item name="description" label="描述">
            <Input.TextArea rows={2} placeholder="可选" />
          </Form.Item>
          <Button icon={<ApiOutlined />} loading={testing} onClick={() => void testConnection()}>
            测试连接
          </Button>
        </Form>
      </Modal>

      <Modal
        open={!!debugTarget}
        title={`调试模型：${debugTarget?.display_name || debugTarget?.name || ""}`}
        footer={null}
        width={720}
        onCancel={() => setDebugTarget(null)}
      >
        <Space direction="vertical" style={{ width: "100%" }} size={12}>
          <Input.TextArea
            rows={3}
            value={debugInput}
            onChange={(e) => setDebugInput(e.target.value)}
            placeholder="输入测试问题"
          />
          <Button type="primary" loading={debugLoading} onClick={() => void runDebug()}>
            发送调试请求
          </Button>
          {debugResult && (
            <div className="ai-models-debug-result">
              <div>
                <Tag color={debugResult.ok ? "success" : "error"}>
                  {debugResult.ok ? "成功" : "失败"}
                </Tag>
                {debugResult.elapsed_ms != null && (
                  <Text type="secondary">耗时 {debugResult.elapsed_ms} ms</Text>
                )}
              </div>
              {debugResult.error ? (
                <pre className="ai-models-debug-pre">{debugResult.error}</pre>
              ) : (
                <pre className="ai-models-debug-pre">
                  {JSON.stringify(debugResult.raw_response, null, 2)}
                </pre>
              )}
            </div>
          )}
        </Space>
      </Modal>
    </div>
  );
}
