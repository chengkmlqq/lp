"use client";

import { useMemo, useState, useEffect } from "react";
import { useParams } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { Button, Card, Space, Typography } from "antd";
import Link from "next/link";

import { useI18n } from "@/lib/i18n";
import { AdminPageLoading } from "@/components/admin-page-loading";
import { PowerLineMapPanel } from "@/components/power-line-map-panel";
import { useAuth } from "@/components/auth-provider";
import { useAssistantPageContext } from "@/components/assistant/assistant-context";
import { readApiError } from "@/lib/api";
import type { LineSummary, LineTowerListResponse, LineTowerSummary } from "@/types/auth";

const TOWER_MAP_QUERY_LIMIT = 500;
const MAP_HEADER_ESTIMATED_HEIGHT = 220;

export default function AdminPowerLineMapPage() {
  const { t } = useI18n();
  const { lineId } = useParams<{ lineId: string }>();
  const { user, initializing, fetchWithAuth, hasPermission, getAccessToken } = useAuth();

  const canLineRead = hasPermission("line.read") || hasPermission("line.manage");
  // 与后端 /lines/{id}/towers 契约一致：具备 line.read/line.manage 亦可读取杆塔
  const canTowerRead = hasPermission("tower.read") || hasPermission("tower.manage") || canLineRead;

  const [mapHeight, setMapHeight] = useState(560);

  useEffect(() => {
    const updateHeight = () => {
      setMapHeight(Math.max(480, Math.floor((window.innerHeight ?? 800) - MAP_HEADER_ESTIMATED_HEIGHT)));
    };
    updateHeight();
    window.addEventListener("resize", updateHeight);
    return () => {
      window.removeEventListener("resize", updateHeight);
    };
  }, []);

  const lineDetailQuery = useQuery({
    queryKey: ["line-detail-map", lineId],
    enabled: !!user && canLineRead,
    queryFn: async () => {
      const response = await fetchWithAuth(`/api/v1/lines/${lineId}`);
      if (!response.ok) {
        throw new Error(await readApiError(response));
      }
      return (await response.json()) as LineSummary;
    },
  });

  const mapTowersQuery = useQuery({
    queryKey: ["line-towers-map", lineId],
    enabled: !!user && canTowerRead && !!lineDetailQuery.data,
    queryFn: async () => {
      const params = new URLSearchParams();
      params.set("limit", String(TOWER_MAP_QUERY_LIMIT));
      params.set("offset", "0");
      const query = params.toString();
      const response = await fetchWithAuth(`/api/v1/lines/${lineId}/towers${query ? `?${query}` : ""}`);
      if (!response.ok) {
        throw new Error(await readApiError(response));
      }
      return (await response.json()) as LineTowerListResponse;
    },
  });

  const towers = useMemo(() => mapTowersQuery.data?.items ?? [], [mapTowersQuery.data?.items]);
  const lineDetail = lineDetailQuery.data;

  // 全局智能助手页面上下文：当前线路地图
  useAssistantPageContext({
    page_title: "线路地图",
    summary: lineDetail
      ? `正在查看线路「${lineDetail.name || lineDetail.code}」的地图（编码：${lineDetail.code}，电压等级：${lineDetail.voltage_kv ?? "-"} kV，杆塔数：${towers.length}）`
      : "线路地图页面，展示线路走向与杆塔分布",
    data: {
      line_id: lineId,
      line_code: lineDetail?.code,
      line_name: lineDetail?.name,
      voltage_kv: lineDetail?.voltage_kv,
      tower_count: towers.length,
    },
  });

  if (initializing) {
    return <AdminPageLoading minHeightClassName="min-h-[280px]" />;
  }
  if (!user) {
    return (
      <div className="modo-page-card admin-power-line-preview-pane">
        <Card size="small">
          <Space direction="vertical" size={12}>
            <Typography.Text type="secondary">{t("请先登录后再访问地图页面。")}</Typography.Text>
            <Button>
              <Link href="/">{t("返回首页")}</Link>
            </Button>
          </Space>
        </Card>
      </div>
    );
  }
  if (!canTowerRead) {
    return (
      <div className="modo-page-card admin-power-line-preview-pane">
        <Card size="small">
          <Space direction="vertical" size={12}>
            <Typography.Text type="secondary">{t("你没有访问该页面的权限（需要 `tower.read` 或 `line.read`）。")}</Typography.Text>
            <Button>
              <Link href="/admin/power-lines">{t("返回线路列表")}</Link>
            </Button>
          </Space>
        </Card>
      </div>
    );
  }

  return (
    <div className="modo-page-card admin-power-line-preview-pane">
      <div className="relative min-h-0 flex-1">
        <PowerLineMapPanel lineId={lineId} accessToken={getAccessToken() ?? ""} />
      </div>
    </div>
  );
}
