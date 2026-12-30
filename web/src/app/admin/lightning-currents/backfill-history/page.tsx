"use client";

import Link from "next/link";
import { Button, Space, Typography } from "antd";

import { useI18n } from "@/lib/i18n";
import { useAuth } from "@/components/auth-provider";
import { useAssistantPageContext } from "@/components/assistant/assistant-context";
import { AdminPageLoading } from "@/components/admin-page-loading";
import { Card } from "@/components/ui-antd";
import { LightningCurrentBackfillHistoryTable } from "@/components/lightning-current-backfill-history";

export default function AdminLightningCurrentsBackfillHistoryPage() {
  const { t } = useI18n();
  const { user, initializing, hasPermission } = useAuth();

  const canRead = hasPermission("lightning.read") || hasPermission("lightning.manage");

  useAssistantPageContext({
    page_title: "雷电流回填记录",
    summary: "雷电流幅值回填记录页面，展示各幅值记录的回填任务历史与结果",
  });

  if (initializing) {
    return (
      <AdminPageLoading minHeightClassName="min-h-[280px]"
      />
    );
  }

  if (!user) {
    return (
      <Card>
        <Space direction="vertical" size={12}>
          <Typography.Text type="secondary">
            {t("请先登录后再访问回填记录页面。")}
          </Typography.Text>
          <Button>
            <Link href="/">{t("返回首页")}</Link>
          </Button>
        </Space>
      </Card>
    );
  }

  if (!canRead) {
    return (
      <div className="modo-page-card">
        <Card>
          <Space direction="vertical" size={12}>
            <Typography.Text type="secondary">
              你没有访问该页面的权限（需要 `lightning.read`）。
            </Typography.Text>
            <Button>
              <Link href="/">{t("返回首页")}</Link>
            </Button>
          </Space>
        </Card>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <LightningCurrentBackfillHistoryTable />
    </div>
  );
}
