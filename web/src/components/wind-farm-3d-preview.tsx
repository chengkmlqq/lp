"use client";

// 风电场 3D 预览（LP-241）：把单风机低模缩小，在一个大场景里展示全风场风机位置与风险分布。
// 与单风机精细模型（wind-turbine-3d-preview）刻意解耦：这里只用塔筒/机舱/轮毂/叶片四类低模，
// 通过 InstancedMesh 批量绘制（全程 5~6 个 draw call），500 台以内保持流畅。
// 坐标系：以风电场中心为原点，经纬度换算成局部米制坐标，与「风电场地图」Tab 的相对布局一致。

import { AimOutlined } from "@ant-design/icons";
import { useQuery } from "@tanstack/react-query";
import { Alert, Button, Checkbox, Empty, Spin } from "antd";
import { useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";

import { getJson } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import {
  RISK_LABELS,
  type WindFarmCalcResultListResponse,
  type WindFarmCalcResultRow,
} from "@/types/wind-farm-calc";

const API_BASE = "/api/v1/wind-farm-calc";
/** 单次请求条数（与后端 limit 上限 500 对齐），超过时自动翻页取全量。 */
const RESULT_PAGE_LIMIT = 500;
/** 安全上限，避免异常数据把浏览器拖死。 */
const MAX_TURBINES = 5000;
/** 数据准备批次缺几何参数时的兜底值（与单风机参考模型一致）。 */
const DEFAULT_HUB_HEIGHT = 105.5;
const DEFAULT_BLADE_LENGTH = 82.6;
const MIN_TOWER_HEIGHT = 20;
const MAX_TOWER_HEIGHT = 240;
const MIN_BLADE_LENGTH = 10;
const MAX_BLADE_LENGTH = 140;
/** 风险四色（I 绿 / II 蓝 / III 橙 / IV 红），与地图 Tab 同源。 */
const RISK_HEX: Record<number, number> = {
  1: 0x22c55e,
  2: 0x3b82f6,
  3: 0xf59e0b,
  4: 0xef4444,
};
const FALLBACK_HEX = 0x94a3b8;
/**
 * 视觉放大系数：真实 100m 级风机在数公里尺度风场里只有几像素高，
 * 全量展示时几乎看不见。位置仍按真实经纬度布局，仅风机模型整体放大，
 * 台间相对大小仍严格由 height / blade 决定。
 */
const VISUAL_SCALE = 6;
const EMPTY_ROWS: WindFarmCalcResultRow[] = [];

function scaleOf(turbine: FarmTurbine): { k: number; towerH: number; bladeLen: number } {
  const k = clamp(turbine.height / DEFAULT_HUB_HEIGHT, 0.35, 2.2) * VISUAL_SCALE;
  return { k, towerH: turbine.height * VISUAL_SCALE, bladeLen: turbine.blade * VISUAL_SCALE };
}

type FarmTurbine = {
  seq: number;
  turbineNo: string;
  riskLevel: number;
  valueV: number;
  suggestion: string;
  lon: number;
  lat: number;
  /** 局部米制坐标（以风电场中心为原点）。 */
  x: number;
  z: number;
  height: number;
  blade: number;
};

function hasValidCoordinate(row: WindFarmCalcResultRow): boolean {
  const lon = Number(row.lon);
  const lat = Number(row.lat);
  return (
    Number.isFinite(lon) &&
    Number.isFinite(lat) &&
    Math.abs(lon) <= 180 &&
    Math.abs(lat) <= 90
  );
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

async function fetchAllResults(jobId: string): Promise<WindFarmCalcResultListResponse> {
  const items: WindFarmCalcResultRow[] = [];
  let total = 0;
  let offset = 0;
  for (let page = 0; page < Math.ceil(MAX_TURBINES / RESULT_PAGE_LIMIT) + 1; page++) {
    const query = new URLSearchParams();
    query.set("limit", String(RESULT_PAGE_LIMIT));
    query.set("offset", String(offset));
    query.set("sort_by", "seq");
    query.set("order", "asc");
    const chunk = await getJson<WindFarmCalcResultListResponse>(
      `${API_BASE}/${jobId}/results?${query.toString()}`,
    );
    total = chunk.total;
    items.push(...chunk.items);
    if (chunk.items.length === 0 || items.length >= total || items.length >= MAX_TURBINES) {
      break;
    }
    offset += chunk.items.length;
  }
  return { total, items };
}

/**
 * 把结果行换算成局部坐标：以有效风机经纬度均值为原点，
 * x 向东、z 向南（three 中 +z 朝屏幕外，取负纬度差保证与地图上下方向一致）。
 */
function buildTurbines(rows: WindFarmCalcResultRow[]): FarmTurbine[] {
  const valid = rows.filter(hasValidCoordinate);
  if (valid.length === 0) return [];
  const lon0 = valid.reduce((sum, row) => sum + Number(row.lon), 0) / valid.length;
  const lat0 = valid.reduce((sum, row) => sum + Number(row.lat), 0) / valid.length;
  const metersPerDegLon = 111320 * Math.cos((lat0 * Math.PI) / 180);
  const metersPerDegLat = 110540;
  return valid.map((row) => {
    const height = clamp(
      Number.isFinite(Number(row.height)) && Number(row.height) > 0
        ? Number(row.height)
        : DEFAULT_HUB_HEIGHT,
      MIN_TOWER_HEIGHT,
      MAX_TOWER_HEIGHT,
    );
    const blade = clamp(
      Number.isFinite(Number(row.blade)) && Number(row.blade) > 0
        ? Number(row.blade)
        : DEFAULT_BLADE_LENGTH,
      MIN_BLADE_LENGTH,
      MAX_BLADE_LENGTH,
    );
    return {
      seq: row.seq,
      turbineNo: row.turbine_no || `#${row.seq}`,
      riskLevel: Number(row.risk_level) || 1,
      valueV: Number(row.value_v) || 0,
      suggestion: row.suggestion_text || "-",
      lon: Number(row.lon),
      lat: Number(row.lat),
      x: (Number(row.lon) - lon0) * metersPerDegLon,
      z: -(Number(row.lat) - lat0) * metersPerDegLat,
      height,
      blade,
    };
  });
}

type SceneApi = {
  applyColorMode: (colorByRisk: boolean) => void;
  fit: () => void;
  clearSelection: () => void;
};

export function WindFarm3DPreview({ jobId }: { jobId: string }) {
  const { t } = useI18n();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const tooltipNoRef = useRef<HTMLDivElement | null>(null);
  const tooltipRiskRef = useRef<HTMLDivElement | null>(null);
  const tooltipValueRef = useRef<HTMLDivElement | null>(null);
  const tooltipSuggestionRef = useRef<HTMLDivElement | null>(null);
  const sceneApiRef = useRef<SceneApi | null>(null);
  const colorModeRef = useRef(true);
  const [initFailed, setInitFailed] = useState(false);
  const [colorByRisk, setColorByRisk] = useState(true);

  const resultsQuery = useQuery({
    queryKey: ["wind-farm-calc", "3d-results", jobId],
    enabled: Boolean(jobId),
    queryFn: () => fetchAllResults(jobId),
    staleTime: 60_000,
  });

  const rows = useMemo(() => resultsQuery.data?.items ?? EMPTY_ROWS, [resultsQuery.data]);
  const turbines = useMemo(() => buildTurbines(rows), [rows]);
  const skipped = rows.length - turbines.length;
  const total = resultsQuery.data?.total ?? 0;

  const riskCounts = useMemo(() => {
    const counts: Record<number, number> = { 1: 0, 2: 0, 3: 0, 4: 0 };
    for (const turbine of turbines) {
      if (counts[turbine.riskLevel] != null) counts[turbine.riskLevel] += 1;
    }
    return counts;
  }, [turbines]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || turbines.length === 0) return;

    let disposed = false;
    let frameId = 0;
    let controls: OrbitControls | null = null;
    let resizeObserver: ResizeObserver | null = null;
    let selectedIndex = -1;

    const renderer = (() => {
      try {
        return new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
      } catch {
        return null;
      }
    })();
    queueMicrotask(() => setInitFailed(renderer === null));
    if (!renderer) return;

    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.shadowMap.enabled = false;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.0;
    container.appendChild(renderer.domElement);

    /* ================= 场景范围与相机 ================= */
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    let maxHeight = 0;
    for (const turbine of turbines) {
      minX = Math.min(minX, turbine.x);
      maxX = Math.max(maxX, turbine.x);
      minZ = Math.min(minZ, turbine.z);
      maxZ = Math.max(maxZ, turbine.z);
      maxHeight = Math.max(maxHeight, turbine.height + turbine.blade);
    }
    maxHeight *= VISUAL_SCALE;
    const centerX = (minX + maxX) / 2;
    const centerZ = (minZ + maxZ) / 2;
    const spanX = Math.max(maxX - minX, 400);
    const spanZ = Math.max(maxZ - minZ, 400);
    const extent = Math.max(spanX, spanZ, maxHeight * 4);

    const scene = new THREE.Scene();
    const fogColor = 0xbcd6e3;
    scene.background = new THREE.Color(fogColor);
    scene.fog = new THREE.Fog(fogColor, extent * 2.5, extent * 7.5);

    const camera = new THREE.PerspectiveCamera(45, 1, 1, extent * 40);
    const viewDir = new THREE.Vector3(0.6, 0.36, 0.72).normalize();
    const fitRadius = Math.hypot(spanX, spanZ) / 2 + maxHeight * 0.5;
    const fitDistance = (fitRadius / Math.tan(THREE.MathUtils.degToRad(45 / 2))) * 0.85;

    controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.06;
    controls.minDistance = Math.max(maxHeight * 1.2, 60);
    controls.maxDistance = extent * 6;
    controls.maxPolarAngle = Math.PI * 0.495;
    controls.screenSpacePanning = false;

    const targetPoint = new THREE.Vector3(centerX, maxHeight * 0.2, centerZ);
    const fitView = () => {
      controls?.target.copy(targetPoint);
      camera.position.copy(targetPoint).addScaledVector(viewDir, fitDistance);
      camera.near = 1;
      camera.far = Math.max(fitDistance * 20, extent * 40);
      camera.updateProjectionMatrix();
      controls?.update();
    };
    fitView();

    /* ================= 天空 ================= */
    const skyMat = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      uniforms: {
        top: { value: new THREE.Color(0x1b66c4) },
        mid: { value: new THREE.Color(0x74b4e6) },
        bottom: { value: new THREE.Color(0xdceaf0) },
      },
      vertexShader: `varying vec3 vP; void main(){ vP=position; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0); }`,
      fragmentShader: `
        uniform vec3 top,mid,bottom; varying vec3 vP;
        void main(){
          float h = normalize(vP).y;
          vec3 c = h > 0.0 ? mix(mid, top, pow(h,0.55)) : mix(mid, bottom, pow(-h,0.5));
          gl_FragColor = vec4(c,1.0);
        }`,
    });
    const skyRadius = Math.max(extent * 20, 20000);
    const sky = new THREE.Mesh(new THREE.SphereGeometry(skyRadius, 32, 16), skyMat);
    scene.add(sky);

    /* ================= 光照（不投影，优先帧率） ================= */
    scene.add(new THREE.HemisphereLight(0xbfe0ff, 0x21404f, 1.15));
    const sun = new THREE.DirectionalLight(0xfff4de, 2.1);
    sun.position.set(extent * 0.7, extent * 0.9, -extent * 0.5);
    scene.add(sun);

    /* ================= 海面 ================= */
    // 海面收在天空球内，避免平面边缘穿出天空球形成一条突兀的深色带。
    const seaSize = skyRadius * 0.9;
    const sea = new THREE.Mesh(
      new THREE.PlaneGeometry(seaSize, seaSize),
      new THREE.MeshStandardMaterial({
        color: 0x2c7fa8,
        roughness: 0.32,
        metalness: 0.14,
      }),
    );
    sea.rotation.x = -Math.PI / 2;
    sea.position.set(centerX, 0, centerZ);
    scene.add(sea);

    /* ================= 风机低模（实例化） =================
       单位几何：塔筒/基础/机舱/轮毂/叶片各自一个 InstancedMesh，
       每台风机的位置、塔高、叶片长度、相位全部写进实例矩阵。 */
    const paint = new THREE.MeshStandardMaterial({ color: 0xf4f6f7, roughness: 0.55, metalness: 0.04 });
    const riskMaterial = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.5,
      metalness: 0.05,
    });
    const concrete = new THREE.MeshStandardMaterial({ color: 0x8f9aa3, roughness: 1 });

    const towerGeo = new THREE.CylinderGeometry(0.72, 1, 1, 8);
    const nacelleGeo = new THREE.BoxGeometry(1, 1, 1);
    const hubGeo = new THREE.SphereGeometry(0.5, 10, 8);
    const bladeGeo = new THREE.CylinderGeometry(0.06, 0.5, 1, 5);
    bladeGeo.translate(0, 0.5, 0);
    bladeGeo.scale(1, 1, 0.22);
    const baseGeo = new THREE.CylinderGeometry(1, 1.15, 1, 8);

    const count = turbines.length;
    const towers = new THREE.InstancedMesh(towerGeo, paint, count);
    const nacelles = new THREE.InstancedMesh(nacelleGeo, riskMaterial, count);
    const hubs = new THREE.InstancedMesh(hubGeo, riskMaterial, count);
    const blades = new THREE.InstancedMesh(bladeGeo, riskMaterial, count * 3);
    const bases = new THREE.InstancedMesh(baseGeo, concrete, count);
    const pickProxy = new THREE.InstancedMesh(
      new THREE.CylinderGeometry(1, 1, 1, 6),
      new THREE.MeshBasicMaterial({ visible: false }),
      count,
    );

    const dummy = new THREE.Object3D();
    const color = new THREE.Color();
    const riskColorAt = (turbine: FarmTurbine, byRisk: boolean) => {
      color.setHex(byRisk ? RISK_HEX[turbine.riskLevel] ?? FALLBACK_HEX : 0xffffff);
      return color;
    };

    for (let index = 0; index < count; index++) {
      const turbine = turbines[index];
      // 参考机型 105.5m 塔高 / 82.6m 叶片：k 统一缩放机体细节，塔高与叶片各自按实参。
      const { k, towerH, bladeLen } = scaleOf(turbine);
      const hubY = towerH + 2.1 * k;
      const hubZ = 5.2 * k;

      dummy.position.set(turbine.x, towerH / 2, turbine.z);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.set(2.3 * k, towerH, 2.3 * k);
      dummy.updateMatrix();
      towers.setMatrixAt(index, dummy.matrix);

      dummy.position.set(turbine.x, towerH + 2.1 * k, turbine.z - 0.8 * k);
      dummy.scale.set(4.4 * k, 4.2 * k, 10.5 * k);
      dummy.updateMatrix();
      nacelles.setMatrixAt(index, dummy.matrix);

      dummy.position.set(turbine.x, hubY, turbine.z + hubZ);
      dummy.scale.setScalar(2.7 * k);
      dummy.updateMatrix();
      hubs.setMatrixAt(index, dummy.matrix);

      // 叶片相位按 seq 错开，避免整场叶片完全同姿态；首版静态不转动。
      const phase = (turbine.seq % 12) * (Math.PI / 6);
      for (let bladeIndex = 0; bladeIndex < 3; bladeIndex++) {
        dummy.position.set(turbine.x, hubY, turbine.z + hubZ + 0.2 * k);
        dummy.rotation.set(0, 0, phase + (bladeIndex * Math.PI * 2) / 3);
        dummy.scale.set(3.1 * k, bladeLen, 3.1 * k);
        dummy.updateMatrix();
        blades.setMatrixAt(index * 3 + bladeIndex, dummy.matrix);
      }

      dummy.position.set(turbine.x, 1.1 * k, turbine.z);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.set(6.5 * k, 2.2 * k, 6.5 * k);
      dummy.updateMatrix();
      bases.setMatrixAt(index, dummy.matrix);

      dummy.position.set(turbine.x, (towerH + bladeLen) / 2, turbine.z);
      dummy.scale.set(16 * k, towerH + bladeLen, 16 * k);
      dummy.updateMatrix();
      pickProxy.setMatrixAt(index, dummy.matrix);

      const riskColor = riskColorAt(turbine, colorModeRef.current);
      nacelles.setColorAt(index, riskColor);
      hubs.setColorAt(index, riskColor);
      for (let bladeIndex = 0; bladeIndex < 3; bladeIndex++) {
        blades.setColorAt(index * 3 + bladeIndex, riskColor);
      }
    }

    towers.instanceMatrix.needsUpdate = true;
    nacelles.instanceMatrix.needsUpdate = true;
    hubs.instanceMatrix.needsUpdate = true;
    blades.instanceMatrix.needsUpdate = true;
    bases.instanceMatrix.needsUpdate = true;
    pickProxy.instanceMatrix.needsUpdate = true;
    for (const mesh of [nacelles, hubs, blades]) {
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    }
    towers.computeBoundingSphere();
    nacelles.computeBoundingSphere();
    hubs.computeBoundingSphere();
    blades.computeBoundingSphere();
    bases.computeBoundingSphere();
    scene.add(towers, nacelles, hubs, blades, bases, pickProxy);

    /* ================= 选中高亮 ================= */
    const marker = new THREE.Mesh(
      new THREE.RingGeometry(1, 1.35, 40),
      new THREE.MeshBasicMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0.9,
        side: THREE.DoubleSide,
        depthWrite: false,
      }),
    );
    marker.rotation.x = -Math.PI / 2;
    marker.visible = false;
    scene.add(marker);

    const tooltip = tooltipRef.current;
    const hideTooltip = () => {
      selectedIndex = -1;
      marker.visible = false;
      if (tooltip) tooltip.style.display = "none";
    };
    const showTooltip = (index: number) => {
      const turbine = turbines[index];
      if (!turbine || !tooltip) return;
      selectedIndex = index;
      const { k } = scaleOf(turbine);
      marker.position.set(turbine.x, 2.4 * k, turbine.z);
      marker.scale.setScalar(Math.max(11 * k, 14));
      marker.visible = true;
      if (tooltipNoRef.current) tooltipNoRef.current.textContent = turbine.turbineNo;
      if (tooltipRiskRef.current) {
        tooltipRiskRef.current.textContent = `${t("风险等级")} ${RISK_LABELS[turbine.riskLevel] ?? turbine.riskLevel}`;
      }
      if (tooltipValueRef.current) {
        tooltipValueRef.current.textContent = `${t("计算值 V")} ${turbine.valueV.toFixed(5)}`;
      }
      if (tooltipSuggestionRef.current) {
        tooltipSuggestionRef.current.textContent = `${t("停运建议")} ${turbine.suggestion}`;
      }
      tooltip.style.display = "block";
    };

    // 点击拾取：按下与抬起位移小于阈值才算点击，避免 OrbitControls 拖拽后误选。
    const raycaster = new THREE.Raycaster();
    const pointer = new THREE.Vector2();
    let downX = 0;
    let downY = 0;
    const onPointerDown = (event: PointerEvent) => {
      downX = event.clientX;
      downY = event.clientY;
    };
    const onPointerUp = (event: PointerEvent) => {
      if (Math.hypot(event.clientX - downX, event.clientY - downY) > 5) return;
      const rect = renderer.domElement.getBoundingClientRect();
      pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
      pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(pointer, camera);
      const hits = raycaster.intersectObject(pickProxy, false);
      const hit = hits.find((entry) => entry.instanceId != null);
      if (hit && hit.instanceId != null) {
        showTooltip(hit.instanceId);
      } else {
        hideTooltip();
      }
    };
    renderer.domElement.addEventListener("pointerdown", onPointerDown);
    renderer.domElement.addEventListener("pointerup", onPointerUp);

    /* ================= 自适应尺寸 ================= */
    const resize = () => {
      if (disposed) return;
      const width = container.clientWidth;
      const height = container.clientHeight;
      if (width <= 0 || height <= 0) return;
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
      renderer.setSize(width, height);
    };
    resize();
    resizeObserver = new ResizeObserver(resize);
    resizeObserver.observe(container);

    sceneApiRef.current = {
      applyColorMode: (nextColorByRisk) => {
        for (let index = 0; index < count; index++) {
          const riskColor = riskColorAt(turbines[index], nextColorByRisk);
          nacelles.setColorAt(index, riskColor);
          hubs.setColorAt(index, riskColor);
          for (let bladeIndex = 0; bladeIndex < 3; bladeIndex++) {
            blades.setColorAt(index * 3 + bladeIndex, riskColor);
          }
        }
        if (nacelles.instanceColor) nacelles.instanceColor.needsUpdate = true;
        if (hubs.instanceColor) hubs.instanceColor.needsUpdate = true;
        if (blades.instanceColor) blades.instanceColor.needsUpdate = true;
      },
      fit: () => {
        fitView();
      },
      clearSelection: hideTooltip,
    };

    /* ================= 动画循环 ================= */
    const projected = new THREE.Vector3();
    const animate = () => {
      if (disposed) return;
      frameId = requestAnimationFrame(animate);
      controls?.update();
      // 平移时不允许把观察点拖到海平面以下。
      if (controls && controls.target.y < 0) controls.target.y = 0;
      if (selectedIndex >= 0 && tooltip && tooltip.style.display === "block") {
        const turbine = turbines[selectedIndex];
        const { k, towerH } = scaleOf(turbine);
        projected.set(turbine.x, towerH + 2.1 * k, turbine.z);
        projected.project(camera);
        const rect = renderer.domElement.getBoundingClientRect();
        const left = (projected.x * 0.5 + 0.5) * rect.width;
        const top = (-projected.y * 0.5 + 0.5) * rect.height;
        tooltip.style.left = `${Math.min(Math.max(left, 120), rect.width - 20)}px`;
        tooltip.style.top = `${Math.max(top - 14, 90)}px`;
        tooltip.style.visibility = projected.z > 1 ? "hidden" : "visible";
      }
      renderer.render(scene, camera);
    };
    animate();

    const layoutFrame = requestAnimationFrame(resize);

    return () => {
      disposed = true;
      sceneApiRef.current = null;
      cancelAnimationFrame(frameId);
      cancelAnimationFrame(layoutFrame);
      resizeObserver?.disconnect();
      renderer.domElement.removeEventListener("pointerdown", onPointerDown);
      renderer.domElement.removeEventListener("pointerup", onPointerUp);
      controls?.dispose();
      hideTooltip();
      const geometries = new Set<THREE.BufferGeometry>();
      const materials = new Set<THREE.Material>();
      scene.traverse((object) => {
        const mesh = object as THREE.Mesh;
        if (mesh.geometry) geometries.add(mesh.geometry);
        if (mesh.material) {
          for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
            materials.add(material);
          }
        }
      });
      geometries.forEach((geometry) => geometry.dispose());
      materials.forEach((material) => material.dispose());
      renderer.dispose();
      renderer.forceContextLoss();
      if (renderer.domElement.parentNode === container) {
        container.removeChild(renderer.domElement);
      }
    };
    // turbines 变化时重建场景；颜色开关走 applyColorMode，不重建。
  }, [turbines, t]);

  useEffect(() => {
    colorModeRef.current = colorByRisk;
    sceneApiRef.current?.applyColorMode(colorByRisk);
  }, [colorByRisk]);

  const loading = resultsQuery.isLoading;
  const empty = !loading && turbines.length === 0;

  return (
    <div className="wind-farm-3d-preview">
      <div className="wind-farm-3d-stage" ref={containerRef} />

      <div className="wind-farm-3d-tip">
        <strong>{t("风电场三维预览")}</strong>
        <br />
        {t("左键拖拽旋转 · 滚轮缩放 · 右键平移")}
        <br />
        {t("点击风机查看风险详情")}
      </div>

      <div className="wind-farm-3d-panel">
        <div className="wind-farm-3d-panel-title">{t("风险分布")}</div>
        <div className="wind-farm-3d-count-row">
          <span>{t("风机总数")}</span>
          <strong>{turbines.length}</strong>
        </div>
        <div className="wind-farm-3d-count-row">
          <span>{t("结果总数")}</span>
          <strong>{total}</strong>
        </div>
        <div className="wind-farm-3d-legend">
          {[1, 2, 3, 4].map((level) => (
            <div className="wind-farm-3d-legend-row" key={level}>
              <span className="wind-farm-3d-legend-dot" style={{ background: `#${RISK_HEX[level].toString(16).padStart(6, "0")}` }} />
              <span className="wind-farm-3d-legend-label">{`${t("风险")} ${RISK_LABELS[level]}`}</span>
              <strong>{riskCounts[level]}</strong>
            </div>
          ))}
        </div>
        <Checkbox
          checked={colorByRisk}
          onChange={(event) => setColorByRisk(event.target.checked)}
        >
          <span className="wind-farm-3d-panel-text">{t("按风险着色")}</span>
        </Checkbox>
        <Button
          size="small"
          block
          icon={<AimOutlined />}
          disabled={turbines.length === 0}
          onClick={() => sceneApiRef.current?.fit()}
        >
          {t("居中全风场")}
        </Button>
        {skipped > 0 ? (
          <div className="wind-farm-3d-note">
            {t("已跳过")} {skipped} {t("台坐标无效的风机")}
          </div>
        ) : null}
        <div className="wind-farm-3d-note">
          <span className="wind-farm-3d-note-seg">{t("低模实例化渲染")}</span> ·{" "}
          <span className="wind-farm-3d-note-seg">{t("模型放大")} {VISUAL_SCALE}×</span>{" "}
          {t("便于观察")}
        </div>
      </div>

      <div ref={tooltipRef} className="wind-farm-3d-tooltip" style={{ display: "none" }}>
        <button
          type="button"
          className="wind-farm-3d-tooltip-close"
          aria-label={t("关闭")}
          onClick={() => sceneApiRef.current?.clearSelection()}
        >
          ×
        </button>
        <div ref={tooltipNoRef} className="wind-farm-3d-tooltip-title" />
        <div ref={tooltipRiskRef} />
        <div ref={tooltipValueRef} />
        <div ref={tooltipSuggestionRef} />
      </div>

      {loading ? (
        <div className="wind-farm-3d-overlay">
          <Spin size="large" />
        </div>
      ) : null}
      {empty ? (
        <div className="wind-farm-3d-overlay">
          <div className="wind-farm-3d-empty">
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t("暂无风机坐标数据")} />
          </div>
        </div>
      ) : null}
      {resultsQuery.isError ? (
        <div className="wind-farm-3d-overlay">
          <Alert
            type="error"
            showIcon
            message={t("风机结果加载失败")}
            description={resultsQuery.error instanceof Error ? resultsQuery.error.message : t("未知错误")}
          />
        </div>
      ) : null}
      {initFailed ? (
        <div className="wind-farm-3d-overlay">
          <div className="wind-farm-3d-error">
            {t("当前浏览器无法初始化 3D 预览，请检查 WebGL 是否可用。")}
          </div>
        </div>
      ) : null}
    </div>
  );
}

export default WindFarm3DPreview;
