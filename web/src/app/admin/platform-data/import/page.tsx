"use client";

import { LpToolIcon } from "@/lib/lp-tool-icons";

/**
 * 基础数据包「导入」页（部署人员用）。
 *
 * LP-130：布局对齐线路管理页 —— ModoTabs（导入任务列表 Tab + 可关闭详情 Tab）+
 * 筛选栏 + 卡片/列表视图切换，导入表单收进右上角「导入数据包」弹窗。
 *
 * 端点（LP-14 既有）：
 *   POST /admin/platform-data/import        异步导入
 *   GET  /admin/platform-data/jobs?kind=export&status=success  复用来源
 */
import Link from "next/link";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { Alert, App, Button, Checkbox, Form, Input, Modal, Select, Space, Typography, Upload, type UploadFile } from "antd";
import { MonitorOutlined, WarningOutlined } from "@ant-design/icons";

import { useI18n } from "@/lib/i18n";
import { useAuth } from "@/components/auth-provider";
import { useAssistantPageContext } from "@/components/assistant/assistant-context";
import { ModoTabs } from "@/components/biz/modo-tabs";
import { readApiError } from "@/lib/api";
import { CATEGORY_OPTIONS, PlatformDataJobDetailPane, formatDateTime, type JobSummary } from "../shared";
import { PlatformDataJobsPanel, type PlatformDataJobsPanelHandle } from "../jobs-panel";

const { Text } = Typography;

const LIST_TAB_KEY = "list";

type DetailTabItem = {
  key: string;
  label: string;
  closable: boolean;
  jobId: string;
  children: ReactNode;
};

export default function PlatformDataImportPage() {
  const { t } = useI18n();
  const { user, initializing, hasPermission, fetchWithAuth } = useAuth();
  const { message } = App.useApp();

  const canManage = hasPermission("platform_data.manage");
  // 清空初始化数据为破坏性操作：仅管理员角色可用（与后端角色码校验一致）
  const isAdmin = !!user && user.role_codes.includes("admin");

  const [detailTabs, setDetailTabs] = useState<DetailTabItem[]>([]);
  const [activeTabKey, setActiveTabKey] = useState<string>(LIST_TAB_KEY);
  // 详情 Tab 对应的任务记录（供全局智能助手读取当前查看的数据）
  const [detailRecordMap, setDetailRecordMap] = useState<Record<string, JobSummary>>({});

  const handleTabsEdit = useCallback(
    (targetKey: ReactMouseEvent | ReactKeyboardEvent | string, action: "add" | "remove") => {
      if (action !== "remove") return;
      const key = String(targetKey);
      const removedIndex = detailTabs.findIndex((tab) => tab.key === key);
      const next = detailTabs.filter((tab) => tab.key !== key);
      setDetailTabs(next);
      setDetailRecordMap((prev) => {
        if (!(key in prev)) return prev;
        const copy = { ...prev };
        delete copy[key];
        return copy;
      });
      if (activeTabKey === key) {
        setActiveTabKey(next[Math.max(0, removedIndex - 1)]?.key ?? next[0]?.key ?? LIST_TAB_KEY);
      }
    },
    [detailTabs, activeTabKey],
  );

  // 全局智能助手页面上下文：当前查看的基础数据包导入任务
  const activeRecord = detailRecordMap[activeTabKey] ?? null;
  useAssistantPageContext({
    page_title: "基础数据包导入",
    summary: activeRecord
      ? `正在查看基础数据包导入任务（任务 ID：${activeRecord.id.slice(0, 8)}，状态：${activeRecord.status}，来源站点：${activeRecord.source_site || "-"}）`
      : "基础数据包导入页面，可导入基础数据包并查看导入任务",
    data: activeRecord
      ? {
          job_id: activeRecord.id,
          kind: activeRecord.kind,
          status: activeRecord.status,
          categories: activeRecord.categories,
          schema_version: activeRecord.schema_version,
          source_site: activeRecord.source_site,
          error_message: activeRecord.error_message,
        }
      : null,
  });

  const openDetail = useCallback(
    (job: JobSummary) => {
      const key = job.id;
      setDetailTabs((previous) => {
        if (previous.some((tab) => tab.key === key)) return previous;
        return [
          ...previous,
          {
            key,
            label: `${t("任务详情")} - ${job.id.slice(0, 8)}`,
            closable: true,
            jobId: job.id,
            children: <PlatformDataJobDetailPane jobId={job.id} />,
          },
        ];
      });
      setDetailRecordMap((prev) => ({ ...prev, [key]: job }));
      setActiveTabKey(key);
    },
    [t],
  );

  const jobsPanelRef = useRef<PlatformDataJobsPanelHandle | null>(null);

  // 任务被删除后关闭它的详情 Tab（若正打开）
  const handleJobDeleted = useCallback(
    (jobId: string) => {
      const removedIndex = detailTabs.findIndex((tab) => tab.key === jobId);
      if (removedIndex < 0) return;
      const next = detailTabs.filter((tab) => tab.key !== jobId);
      setDetailTabs(next);
      setDetailRecordMap((prev) => {
        if (!(jobId in prev)) return prev;
        const copy = { ...prev };
        delete copy[jobId];
        return copy;
      });
      if (activeTabKey === jobId) {
        setActiveTabKey(next[Math.max(0, removedIndex - 1)]?.key ?? next[0]?.key ?? LIST_TAB_KEY);
      }
    },
    [detailTabs, activeTabKey],
  );

  // ── 导入弹窗 ─────────────────────────────────────────────────────
  const [importOpen, setImportOpen] = useState(false);
  const [importFile, setImportFile] = useState<File | null>(null);
  const [sourceJobId, setSourceJobId] = useState<string | null>(null);
  const [importLoading, setImportLoading] = useState(false);
  const [reuseJobs, setReuseJobs] = useState<JobSummary[]>([]);

  // 复用来源：已完成的历史导出任务
  const loadReuseJobs = useCallback(async () => {
    try {
      const response = await fetchWithAuth(
        `/api/v1/admin/platform-data/jobs?kind=export&status=success&limit=100&offset=0`,
      );
      if (!response.ok) return;
      const data = (await response.json()) as { items: JobSummary[] };
      setReuseJobs(data.items ?? []);
    } catch {
      /* 复用来源加载失败不应阻断主流程 */
    }
  }, [fetchWithAuth]);

  useEffect(() => {
    if (!canManage) return;
    void loadReuseJobs();
  }, [canManage, loadReuseJobs]);

  const resetImportForm = () => {
    setImportFile(null);
    setSourceJobId(null);
  };

  const openImportModal = () => {
    resetImportForm();
    setImportOpen(true);
  };

  const handleImport = async () => {
    if (!importFile && !sourceJobId) {
      message.warning(t("请上传数据包 ZIP，或选择复用某次历史导出"));
      return;
    }
    setImportLoading(true);
    try {
      const formData = new FormData();
      if (importFile) formData.append("file", importFile);
      if (sourceJobId) formData.append("source_job_id", sourceJobId);
      const response = await fetchWithAuth(`/api/v1/admin/platform-data/import`, {
        method: "POST",
        body: formData,
      });
      if (!response.ok) throw new Error(await readApiError(response));
      message.success(t("已创建导入任务，正在写入…可在「任务监控」页查看结果"));
      setImportOpen(false);
      resetImportForm();
      jobsPanelRef.current?.reload({ resetPage: true });
      void loadReuseJobs();
    } catch (caught) {
      // 失败留在弹窗内提示，不关闭弹窗
      message.error(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setImportLoading(false);
    }
  };

  // ── 清空初始化数据弹窗（LP-355，破坏性操作） ──────────────────────
  const [resetOpen, setResetOpen] = useState(false);
  const [resetCategories, setResetCategories] = useState<string[]>([]);
  const [resetConfirmText, setResetConfirmText] = useState("");
  const [resetLoading, setResetLoading] = useState(false);

  const resetResetForm = () => {
    setResetCategories([]);
    setResetConfirmText("");
  };

  const openResetModal = () => {
    resetResetForm();
    setResetOpen(true);
  };

  const handleReset = async () => {
    if (!resetCategories.length) {
      message.warning(t("请至少勾选一个要清空的类别"));
      return;
    }
    if (resetConfirmText.trim() !== "清空") {
      message.warning(t("请输入「清空」以确认执行"));
      return;
    }
    setResetLoading(true);
    try {
      const response = await fetchWithAuth(`/api/v1/admin/platform-data/reset`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ categories: resetCategories, confirm_text: resetConfirmText.trim() }),
      });
      if (!response.ok) throw new Error(await readApiError(response));
      message.success(t("已创建清空任务，正在执行…可在「任务监控」页查看结果"));
      setResetOpen(false);
      resetResetForm();
      jobsPanelRef.current?.reload({ resetPage: true });
    } catch (caught) {
      message.error(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setResetLoading(false);
    }
  };

  if (!initializing && !canManage) {
    return (
      <div className="modo-page-card">
        <Alert
          type="warning"
          showIcon
          message={t("无访问权限")}
          description={
            <Text type="secondary">
              {!user
                ? t("请先登录后再访问基础数据包工具。")
                : t("当前账号无 platform_data.manage 权限，菜单与接口均不可用。")}
            </Text>
          }
        />
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ModoTabs
        type="editable-card"
        hideAdd
        className="modo-page-tabs"
        activeKey={activeTabKey}
        onChange={setActiveTabKey}
        onEdit={handleTabsEdit}
        tabBarExtraContent={
          <Space size={8}>
            <Link href="/admin/task-monitor">
              <Button icon={<MonitorOutlined />}>{t("任务监控")}</Button>
            </Link>
            {isAdmin ? (
              <Button danger icon={<WarningOutlined />} onClick={openResetModal}>
                {t("清空初始化数据")}
              </Button>
            ) : null}
            <Button type="primary" icon={<LpToolIcon name="data-import" size={14} />} onClick={openImportModal}>
              {t("导入数据包")}
            </Button>
          </Space>
        }
        items={[
          {
            key: LIST_TAB_KEY,
            label: t("导入任务列表"),
            closable: false,
            children: (
              <div className="modo-page-card admin-platform-data-list-pane">
                <PlatformDataJobsPanel
                  ref={jobsPanelRef}
                  fixedKind={["import", "reset"]}
                  onOpenDetail={openDetail}
                  onJobDeleted={handleJobDeleted}
                  emptyHint={t("导入基础数据包 ZIP 后可在此查看导入任务")}
                  emptyAction={{
                    label: t("导入数据包"),
                    icon: <LpToolIcon name="data-import" size={14} />,
                    onClick: openImportModal,
                  }}
                />
              </div>
            ),
          },
          ...detailTabs,
        ]}
      />

      <Modal
        title={t("导入数据包")}
        open={importOpen}
        forceRender
        width={560}
        okText={t("导入")}
        cancelText={t("取消")}
        confirmLoading={importLoading}
        okButtonProps={{ disabled: !importFile && !sourceJobId }}
        onCancel={() => {
          if (importLoading) return;
          setImportOpen(false);
        }}
        onOk={() => void handleImport()}
      >
        <Form layout="vertical">
          <Form.Item
            label={t("上传包")}
            extra={t("支持点击选择或拖拽 .zip 文件；也可改用下方「复用历史导出」，二选一。")}
          >
            <Upload.Dragger
              name="file"
              accept=".zip,application/zip"
              maxCount={1}
              beforeUpload={(file) => {
                const isZip =
                  file.type === "application/zip" ||
                  file.name.toLowerCase().endsWith(".zip");
                if (!isZip) {
                  message.warning(t("仅支持 .zip 文件"));
                  return Upload.LIST_IGNORE;
                }
                setImportFile(file as unknown as File);
                return false;
              }}
              onRemove={() => setImportFile(null)}
              fileList={
                importFile ? ([{ uid: "-1", name: importFile.name, status: "done" }] as UploadFile[]) : []
              }
            >
              <p className="ant-upload-drag-icon">
                <LpToolIcon name="data-import" size={14} />
              </p>
              <p className="ant-upload-text">{t("点击或拖拽 ZIP 文件到此处")}</p>
              <p className="ant-upload-hint">{t("仅支持 .zip 格式，一次上传一个包")}</p>
            </Upload.Dragger>
          </Form.Item>
          <Form.Item label={t("复用历史导出")}>
            <Select
              allowClear
              style={{ width: "100%" }}
              placeholder={t("或选择某次已完成导出任务")}
              value={sourceJobId}
              onChange={(value) => setSourceJobId(value ?? null)}
              options={reuseJobs.map((job) => ({
                value: job.id,
                label: `${job.id.slice(0, 8)} · ${formatDateTime(job.finish_date)}`,
              }))}
            />
          </Form.Item>
          <div style={{ color: "var(--gray-9)", fontSize: 12 }}>
            {t("导入为异步任务，提交后请到「任务监控」页查看执行结果与各分类计数。")}
          </div>
        </Form>
      </Modal>

      <Modal
        title={t("清空初始化数据")}
        open={resetOpen}
        forceRender
        width={560}
        okText={t("清空")}
        okButtonProps={{
          danger: true,
          disabled: !resetCategories.length || resetConfirmText.trim() !== "清空",
        }}
        cancelText={t("取消")}
        confirmLoading={resetLoading}
        onCancel={() => {
          if (resetLoading) return;
          setResetOpen(false);
        }}
        onOk={() => void handleReset()}
      >
        <Space direction="vertical" size="middle" style={{ width: "100%" }}>
          <Alert
            type="warning"
            showIcon
            message={t("清空初始化数据为高危操作，仅管理员可用。")}
            description={t("清空后将永久删除所选类别的全部数据且不可恢复，建议先到「数据导出」页导出一份全量包作为备份，再执行清空并重新导入最新包。")}
          />
          <Form layout="vertical">
            <Form.Item label={t("选择要清空的类别")} required>
              <Checkbox.Group
                value={resetCategories}
                onChange={(values) => setResetCategories(values as string[])}
                options={CATEGORY_OPTIONS.map((option) => ({
                  value: option.value,
                  label: t(option.label),
                }))}
              />
              <div style={{ color: "var(--gray-9)", fontSize: 12, marginTop: 4 }}>
                {t("系统参数可能包含站点本地配置，请谨慎勾选；未勾选的类别不受影响。")}
              </div>
            </Form.Item>
            <Form.Item
              label={t("二次确认")}
              required
              extra={t("输入「清空」以确认执行")}
            >
              <Input
                value={resetConfirmText}
                onChange={(event) => setResetConfirmText(event.target.value)}
                placeholder={t("输入「清空」以确认执行")}
                maxLength={10}
                allowClear
              />
            </Form.Item>
            <div style={{ color: "var(--gray-9)", fontSize: 12 }}>
              {t("清空为异步任务，提交后请到「任务监控」页查看执行结果与各类别删除数量。")}
            </div>
          </Form>
        </Space>
      </Modal>
    </div>
  );
}
