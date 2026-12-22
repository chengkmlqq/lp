"use client";

import { useQuery } from "@tanstack/react-query";
import { Alert, Empty, Spin } from "antd";
import { useEffect } from "react";

import { useAuth } from "@/components/auth-provider";
import { fetchWithAuth } from "@/lib/api";
import { useI18n } from "@/lib/i18n";

const API_BASE = "/api/v1/wind-farm-calc";

type MapImage = { url: string | null; pending: boolean };

/**
 * 风电场地图（静态 PNG）：GB/T 40621 八级地闪密度底图 + 按风险等级着色的风机点。
 * 由服务端在任务完成时渲染，带鉴权拉取并以 blob URL 展示；不加载 Cesium / 天地图。
 */
export function WindFarmCalcStaticMap({ jobId }: { jobId: string }) {
  const { user } = useAuth();
  const { t } = useI18n();

  const mapQuery = useQuery({
    queryKey: ["wind-farm-calc", "map", jobId],
    enabled: Boolean(user) && Boolean(jobId),
    gcTime: 0,
    staleTime: 0,
    queryFn: async (): Promise<MapImage> => {
      const response = await fetchWithAuth(`${API_BASE}/${jobId}/map`);
      // 任务未完成 / 旧任务未生成映射为「暂未生成」，不视作错误。
      if (response.status === 404 || response.status === 409) {
        return { url: null, pending: true };
      }
      if (!response.ok) {
        throw new Error(`${response.status} ${response.statusText}`);
      }
      const blob = await response.blob();
      if (blob.size === 0) {
        return { url: null, pending: true };
      }
      return { url: URL.createObjectURL(blob), pending: false };
    },
  });

  useEffect(() => {
    const objectUrl = mapQuery.data?.url;
    if (!objectUrl) return;
    return () => URL.revokeObjectURL(objectUrl);
  }, [mapQuery.data]);

  const loading = mapQuery.isLoading;
  const pending = mapQuery.data?.pending ?? false;
  const failed = mapQuery.isError;

  return (
    <div className="wind-farm-calc-static-map">
      {loading ? (
        <div className="wind-farm-calc-static-map-state">
          <Spin size="large" />
        </div>
      ) : null}
      {failed ? (
        <div className="wind-farm-calc-static-map-state">
          <Alert
            type="error"
            showIcon
            message={t("风电场地图加载失败")}
            description={mapQuery.error instanceof Error ? mapQuery.error.message : t("地图加载失败")}
          />
        </div>
      ) : null}
      {!loading && !failed && pending ? (
        <div className="wind-farm-calc-static-map-state">
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={t("地图暂未生成，任务完成后自动生成")}
          />
        </div>
      ) : null}
      {mapQuery.data?.url ? (
        <img
          className="wind-farm-calc-static-map-image"
          src={mapQuery.data.url}
          alt={t("地闪密度底图与风机风险分布")}
        />
      ) : null}
    </div>
  );
}

export default WindFarmCalcStaticMap;
