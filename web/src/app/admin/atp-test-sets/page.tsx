"use client";

/**
 * 测试集管理页面（仅「防雷测试」Tab）。
 *
 * 防雷测试：防雷计算/防雷改造测试用例集合，批量发起真实 fl_analysis
 * 任务并在页内查看（任务打 test_run_case_id 标记，
 * 防雷计算/改造页面默认不展示）。
 *
 * 布局对齐线路管理页：Tab 列表页 + 筛选栏 + 卡片/列表双视图 + 底部分页，
 * 测试集详情与执行详情在当前页以可关闭的动态选项卡打开。
 */
import { useAuth } from "@/components/auth-provider";
import { FlTestSetTab } from "@/components/fl-test-sets/fl-test-set-tab";
import { AdminPageLoading } from "@/components/admin-page-loading";
import { useI18n } from "@/lib/i18n";
import { Card, Empty, Typography } from "antd";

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
    <div className="flex min-h-0 flex-1 flex-col">
      <FlTestSetTab />
    </div>
  );
}
