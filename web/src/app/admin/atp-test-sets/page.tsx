"use client";

/**
 * 测试集管理页面（仅「防雷测试」Tab）。
 *
 * 防雷测试：防雷计算/防雷改造测试用例集合，批量发起真实 fl_analysis
 * 任务并在页内查看（任务打 test_run_case_id 标记，
 * 防雷计算/改造页面默认不展示）。
 *
 * 布局参照其它管理页：无侧栏分隔，直接渲染 Tab + 列表 + 抽屉。
 */
import { useAuth } from "@/components/auth-provider";
import { FlTestSetTab } from "@/components/fl-test-sets/fl-test-set-tab";
import { AdminPageLoading } from "@/components/admin-page-loading";
import { useI18n } from "@/lib/i18n";
import { Card, Empty, Tabs, Typography } from "antd";

export default function AtpTestSetsPage() {
  const { user, initializing, hasPermission } = useAuth();
  const { t } = useI18n();

  if (initializing) {
    return <AdminPageLoading minHeightClassName="min-h-[280px]" />;
  }

  const canRead =
    hasPermission("line.read") || hasPermission("line.manage") || hasPermission("atp.read") || hasPermission("atp.run") || hasPermission("atp.manage");

  if (!user || !canRead) {
    return (
      <Card>
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description={
            <Typography.Text type="secondary">
              {!user
                ? t("请先登录后再访问测试集管理。")
                : t("当前账号无防雷测试集权限（需要 line/atp 相关权限）。")}
            </Typography.Text>
          }
        />
      </Card>
    );
  }

  return (
    <div className="modo-page-card">
      <Tabs
        items={[
          {
            key: "fl",
            label: t("防雷测试"),
            children: <FlTestSetTab />,
          },
        ]}
      />
    </div>
  );
}
