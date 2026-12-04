"use client";

import { AimOutlined, MinusOutlined, PlusOutlined } from "@ant-design/icons";
import { useQuery } from "@tanstack/react-query";
import { Alert, Button, Checkbox, Empty, Segmented, Space, Spin } from "antd";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useI18n } from "@/lib/i18n";
import { getJson } from "@/lib/api";
import { withBasePath } from "@/lib/base-path";
import { createCesiumViewer, formatCesiumInitError } from "@/lib/cesium-viewer";
import { reloadOnceOnChunkError } from "@/lib/chunk-error";
import { resolveTiandituUrl, useTiandituConfig } from "@/hooks/use-tianditu-config";
import {
  RISK_LABELS,
  type WindFarmCalcResultListResponse,
  type WindFarmCalcResultRow,
} from "@/types/wind-farm-calc";

const API_BASE = "/api/v1/wind-farm-calc";
/** 与后端 results 接口 limit 上限一致；超出时在地图下方提示已加载数量。 */
const MAP_RESULT_LIMIT = 500;
const MIN_CAMERA_RANGE = 1500;
const DEFAULT_POINT_COLOR = "#38bdf8";
/** 与风电场风险标签色（RISK_COLORS）对应：I 绿 / II 蓝 / III 橙 / IV 红。 */
const RISK_COLOR_BY_LEVEL: Record<number, string> = {
  1: "#22c55e",
  2: "#3b82f6",
  3: "#f59e0b",
  4: "#ef4444",
};

// 天地图底图类型与注记层严格配对：vec↔cva、img↔cia、ter↔cta（与线路地图一致）
const TIANDITU_BASE_LAYER_OPTIONS = [
  { label: "矢量", value: "vec" },
  { label: "影像", value: "img" },
  { label: "地形", value: "ter" },
] as const;
const TIANDITU_ANNOTATION_BY_BASE_LAYER: Record<string, string> = {
  vec: "cva",
  img: "cia",
  ter: "cta",
};

declare global {
  interface Window {
    CESIUM_BASE_URL?: string;
  }
}

type CesiumNamespace = typeof import("cesium");
type MapViewState = {
  boundingSphere: import("cesium").BoundingSphere;
  range: number;
};

function escapeHtml(value: unknown): string {
  return String(value ?? "-").replace(/[&<>"']/g, (char) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char] ?? char
  ));
}

function hasValidCoordinate(row: WindFarmCalcResultRow): boolean {
  const lon = Number(row.lon);
  const lat = Number(row.lat);
  return Number.isFinite(lon) && Number.isFinite(lat)
    && Math.abs(lon) <= 180 && Math.abs(lat) <= 90;
}

/**
 * 风电场地图：在天地图底图上展示当前计算任务的全部风机点位，按风险等级着色。
 * 复用线路地图同一套 Cesium / 天地图配置与工具函数，不重复造轮子。
 */
export function WindFarmCalcMap({ jobId }: { jobId: string }) {
  const { t } = useI18n();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const viewerRef = useRef<import("cesium").Viewer | null>(null);
  const cesiumRef = useRef<CesiumNamespace | null>(null);
  const mapViewRef = useRef<MapViewState | null>(null);
  const [initError, setInitError] = useState("");
  const [retryKey, setRetryKey] = useState(0);
  const [ready, setReady] = useState(false);
  const [colorByRisk, setColorByRisk] = useState(true);
  const [showLabels, setShowLabels] = useState(true);
  const [baseLayerOverride, setBaseLayerOverride] = useState<string | null>(null);
  const tianditu = useTiandituConfig();
  const tiandituEnabled = tianditu.config.enabled;
  const effectiveBaseLayer = baseLayerOverride ?? tianditu.config.baseLayer;
  const effectiveAnnotationLayer = baseLayerOverride
    ? TIANDITU_ANNOTATION_BY_BASE_LAYER[baseLayerOverride] ?? tianditu.config.annotationLayer
    : tianditu.config.annotationLayer;

  const resultsQuery = useQuery({
    queryKey: ["wind-farm-calc", "map-results", jobId],
    enabled: Boolean(jobId),
    queryFn: () => getJson<WindFarmCalcResultListResponse>(
      `${API_BASE}/${jobId}/results?limit=${MAP_RESULT_LIMIT}&offset=0&sort_by=seq&order=asc`,
    ),
  });

  const points = useMemo(
    () => (resultsQuery.data?.items ?? []).filter(hasValidCoordinate),
    [resultsQuery.data?.items],
  );
  const controlsDisabled = !ready || points.length === 0;

  const focusFarm = useCallback(() => {
    const viewer = viewerRef.current;
    const Cesium = cesiumRef.current;
    const view = mapViewRef.current;
    if (!viewer || !Cesium || !view) {
      return;
    }
    viewer.camera.flyToBoundingSphere(view.boundingSphere, {
      duration: 0.75,
      offset: new Cesium.HeadingPitchRange(0, -0.65, view.range),
    });
  }, []);

  const resolveZoomDistance = useCallback((): number => {
    const viewer = viewerRef.current;
    if (!viewer) {
      return MIN_CAMERA_RANGE * 0.25;
    }
    const cameraHeight = viewer.camera.positionCartographic?.height;
    if (Number.isFinite(cameraHeight)) {
      return Math.max(Number(cameraHeight) * 0.25, MIN_CAMERA_RANGE * 0.2);
    }
    return Math.max((mapViewRef.current?.range ?? MIN_CAMERA_RANGE) * 0.2, MIN_CAMERA_RANGE * 0.2);
  }, []);

  const zoomInFarm = useCallback(() => {
    viewerRef.current?.camera.zoomIn(resolveZoomDistance());
  }, [resolveZoomDistance]);

  const zoomOutFarm = useCallback(() => {
    viewerRef.current?.camera.zoomOut(resolveZoomDistance());
  }, [resolveZoomDistance]);

  const handleRetry = useCallback(() => {
    if (viewerRef.current && !viewerRef.current.isDestroyed()) {
      viewerRef.current.destroy();
    }
    viewerRef.current = null;
    cesiumRef.current = null;
    mapViewRef.current = null;
    setInitError("");
    setReady(false);
    setRetryKey((key) => key + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    let resizeObserver: ResizeObserver | null = null;

    async function initViewer() {
      if (viewerRef.current || !containerRef.current) {
        return;
      }
      try {
        window.CESIUM_BASE_URL = withBasePath("/cesium");
        const Cesium = await import("cesium");
        if (cancelled || !containerRef.current) {
          return;
        }
        cesiumRef.current = Cesium;
        const viewer = createCesiumViewer(Cesium, containerRef.current, {
          animation: false,
          baseLayer: false,
          baseLayerPicker: false,
          fullscreenButton: false,
          geocoder: false,
          homeButton: false,
          infoBox: true,
          navigationHelpButton: false,
          sceneModePicker: false,
          selectionIndicator: true,
          skyBox: false,
          skyAtmosphere: false,
          timeline: false,
          shouldAnimate: false,
        });
        viewer.scene.globe.depthTestAgainstTerrain = false;
        viewer.scene.globe.showGroundAtmosphere = false;
        viewer.scene.globe.baseColor = Cesium.Color.fromCssColorString("#0f172a");
        viewer.scene.backgroundColor = Cesium.Color.fromCssColorString("#020617");
        viewer.scene.screenSpaceCameraController.enableCollisionDetection = true;
        const creditContainer = viewer.cesiumWidget.creditContainer as HTMLElement | null;
        if (creditContainer) {
          creditContainer.style.display = "none";
        }
        viewerRef.current = viewer;
        viewer.resize();

        const canvas = viewer.scene.canvas as HTMLCanvasElement;
        if (canvas) {
          canvas.style.position = "absolute";
          canvas.style.top = "0";
          canvas.style.left = "0";
          canvas.style.width = "100%";
          canvas.style.height = "100%";
        }

        resizeObserver = new ResizeObserver(() => {
          if (viewerRef.current && !viewerRef.current.isDestroyed()) {
            viewerRef.current.resize();
          }
        });
        resizeObserver.observe(containerRef.current);

        setInitError("");
        setReady(true);
      } catch (error) {
        if (!cancelled) {
          if (reloadOnceOnChunkError(error)) {
            return;
          }
          setInitError(formatCesiumInitError(error, t));
          setReady(false);
        }
      }
    }

    void initViewer();
    return () => {
      cancelled = true;
      resizeObserver?.disconnect();
      if (viewerRef.current && !viewerRef.current.isDestroyed()) {
        viewerRef.current.destroy();
      }
      viewerRef.current = null;
      cesiumRef.current = null;
      mapViewRef.current = null;
      setReady(false);
    };
  }, [retryKey, t]);

  // Tab 切换后布局才定型，下一帧再 resize 一次，确保画布填满容器
  useEffect(() => {
    if (!ready) {
      return;
    }
    const raf = requestAnimationFrame(() => {
      if (viewerRef.current && !viewerRef.current.isDestroyed()) {
        viewerRef.current.resize();
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [ready]);

  // 天地图底图 + 注记层（配置来自系统参数，关闭时维持深色背景兜底）
  useEffect(() => {
    const viewer = viewerRef.current;
    const Cesium = cesiumRef.current;
    const cfg = tianditu.config;
    if (!ready || !viewer || !Cesium || !tiandituEnabled) {
      return;
    }

    const addedLayers: import("cesium").ImageryLayer[] = [];
    const baseUrl = resolveTiandituUrl(cfg.urlTemplate, effectiveBaseLayer, cfg.tk);
    if (baseUrl) {
      addedLayers.push(viewer.imageryLayers.addImageryProvider(new Cesium.UrlTemplateImageryProvider({
        url: baseUrl,
        subdomains: cfg.subdomains,
        maximumLevel: cfg.maxLevel,
        tileWidth: 256,
        tileHeight: 256,
        enablePickFeatures: false,
        credit: "天地图",
      })));
    }
    if (effectiveAnnotationLayer) {
      const annotationUrl = resolveTiandituUrl(cfg.urlTemplate, effectiveAnnotationLayer, cfg.tk);
      if (annotationUrl) {
        addedLayers.push(viewer.imageryLayers.addImageryProvider(new Cesium.UrlTemplateImageryProvider({
          url: annotationUrl,
          subdomains: cfg.subdomains,
          maximumLevel: cfg.maxLevel,
          tileWidth: 256,
          tileHeight: 256,
          enablePickFeatures: false,
          credit: "天地图",
        })));
      }
    }

    return () => {
      addedLayers.forEach((layer) => {
        if (!viewer.isDestroyed()) {
          viewer.imageryLayers.remove(layer, true);
        }
      });
    };
  }, [ready, tianditu.config, tiandituEnabled, effectiveBaseLayer, effectiveAnnotationLayer]);

  // 风机点位：按风险等级着色，点击由 Cesium InfoBox 展示编号/风险/计算值
  useEffect(() => {
    const viewer = viewerRef.current;
    const Cesium = cesiumRef.current;
    if (!ready || !viewer || !Cesium) {
      return;
    }

    viewer.entities.removeAll();
    mapViewRef.current = null;
    if (points.length === 0) {
      return;
    }

    const positions = points.map((row) => Cesium.Cartesian3.fromDegrees(Number(row.lon), Number(row.lat), 0));
    const shouldShowAllLabels = points.length <= 40;

    points.forEach((row, index) => {
      const color = colorByRisk
        ? RISK_COLOR_BY_LEVEL[row.risk_level] ?? DEFAULT_POINT_COLOR
        : DEFAULT_POINT_COLOR;
      viewer.entities.add({
        id: `turbine-${row.seq}`,
        position: positions[index],
        point: {
          pixelSize: 11,
          color: Cesium.Color.fromCssColorString(color),
          outlineColor: Cesium.Color.WHITE,
          outlineWidth: 1.5,
        },
        label: showLabels && shouldShowAllLabels
          ? {
              text: row.turbine_no || `#${row.seq}`,
              font: "13px sans-serif",
              style: Cesium.LabelStyle.FILL_AND_OUTLINE,
              fillColor: Cesium.Color.WHITE,
              outlineColor: Cesium.Color.BLACK,
              outlineWidth: 2,
              pixelOffset: new Cesium.Cartesian2(0, -18),
              disableDepthTestDistance: Number.POSITIVE_INFINITY,
            }
          : undefined,
        description: `
          <div style="line-height:1.7;">
            <div><strong>${escapeHtml(t("风机编号"))}：</strong>${escapeHtml(row.turbine_no)}</div>
            <div><strong>${escapeHtml(t("风险等级"))}：</strong>${escapeHtml(RISK_LABELS[row.risk_level] ?? row.risk_level)}</div>
            <div><strong>${escapeHtml(t("计算值 V"))}：</strong>${Number(row.value_v).toFixed(5)}</div>
            <div><strong>${escapeHtml(t("经纬度"))}：</strong>${Number(row.lon).toFixed(6)}, ${Number(row.lat).toFixed(6)}</div>
            <div><strong>${escapeHtml(t("停运建议"))}：</strong>${escapeHtml(row.suggestion_text)}</div>
            <div><strong>${escapeHtml(t("回路号"))}：</strong>${escapeHtml(row.circuit_no ?? "-")}</div>
          </div>
        `,
      });
    });

    const boundingSphere = Cesium.BoundingSphere.fromPoints(positions);
    mapViewRef.current = {
      boundingSphere,
      range: Math.max(boundingSphere.radius * 2.4, MIN_CAMERA_RANGE),
    };
    focusFarm();
  }, [ready, points, colorByRisk, showLabels, focusFarm, t]);

  const loading = resultsQuery.isLoading || !ready;

  return (
    <div className="flex h-full min-h-0 flex-col gap-3">
      {!tianditu.isLoading && !tiandituEnabled ? (
        <Alert
          type="info"
          showIcon
          message={t("天地图未配置或未启用，当前使用纯色底图。可在系统参数中开启。")}
        />
      ) : null}
      {resultsQuery.isError ? (
        <Alert
          type="error"
          showIcon
          message={t("风机结果加载失败")}
          description={resultsQuery.error instanceof Error ? resultsQuery.error.message : t("未知错误")}
        />
      ) : null}
      {initError ? (
        <Space>
          <Alert type="error" showIcon message={t("地图加载失败")} description={initError} />
          <Button onClick={handleRetry}>{t("重试")}</Button>
        </Space>
      ) : null}

      <div className="relative min-h-0 w-full flex-1 overflow-hidden rounded-lg border border-slate-200 bg-slate-900/90">
        <div ref={containerRef} className="h-full w-full" />

        <div className="absolute right-3 top-16 z-10 flex flex-col gap-2 rounded-md border border-slate-700/80 bg-slate-950/70 p-1.5 shadow-lg backdrop-blur-sm">
          <Button size="small" shape="circle" icon={<PlusOutlined />} aria-label={t("放大")} title={t("放大")} onClick={zoomInFarm} disabled={controlsDisabled} />
          <Button size="small" shape="circle" icon={<MinusOutlined />} aria-label={t("缩小")} title={t("缩小")} onClick={zoomOutFarm} disabled={controlsDisabled} />
          <Button size="small" shape="circle" icon={<AimOutlined />} aria-label={t("居中重置")} title={t("居中重置")} onClick={focusFarm} disabled={controlsDisabled} />
        </div>

        <div className="pointer-events-none absolute left-3 top-3 rounded bg-slate-950/75 px-2 py-1 text-xs text-slate-200">
          {t("风电场风机分布")}
        </div>
        <div className="absolute right-3 top-3 z-10 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-slate-700/80 bg-slate-950/70 px-2.5 py-1.5 shadow-lg backdrop-blur-sm">
          <Checkbox checked={colorByRisk} onChange={(event) => setColorByRisk(event.target.checked)}>
            <span className="text-xs text-slate-200">{t("按风险着色")}</span>
          </Checkbox>
          <Checkbox checked={showLabels} onChange={(event) => setShowLabels(event.target.checked)}>
            <span className="text-xs text-slate-200">{t("显示风机编号")}</span>
          </Checkbox>
          <Segmented
            size="small"
            value={effectiveBaseLayer}
            options={[...TIANDITU_BASE_LAYER_OPTIONS.map((opt) => ({ ...opt, label: t(opt.label) }))]}
            onChange={setBaseLayerOverride}
            disabled={!tiandituEnabled}
          />
        </div>

        {loading && !initError ? (
          <div className="absolute inset-0 flex items-center justify-center bg-black/25">
            <Spin size="large" />
          </div>
        ) : null}
        {points.length === 0 && !loading ? (
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center px-6 text-center">
            <div className="rounded-md bg-slate-950/80 px-4 py-3">
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={t("暂无风机坐标数据")}
              />
            </div>
          </div>
        ) : null}
      </div>

      {resultsQuery.data && resultsQuery.data.total > resultsQuery.data.items.length ? (
        <div className="text-xs text-slate-500">
          {t("当前加载")} {points.length} / {resultsQuery.data.total} {t("台风机")}（{t("上限")} {MAP_RESULT_LIMIT}）
        </div>
      ) : null}
    </div>
  );
}

export default WindFarmCalcMap;
