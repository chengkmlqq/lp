"use client";

// 单风机 3D 预览（LP-168 + LP-173）：参考「单风机.html」精细模型改写为 React 组件。
// 使用项目本地 three 依赖（不依赖 CDN），仅在 Tab 激活时挂载，卸载时完整释放 WebGL 资源。
//
// LP-173 在轮毂处叠加「风险玫瑰环」，把逐旋转角屏蔽失效率映射到 3D：
// - θ 是「第一片叶片与竖直向上的夹角」，三片叶片互差 120°，θ / θ+120° / θ+240°
//   描述同一风轮姿态。因此风险是「风轮姿态」级别：三片叶片必须同色，玫瑰环按
//   120° 对称重复三次，绝不能给三片叶片分别染不同角度的颜色（物理错误）。
// - 风速滑块只控制视觉转速；角度滑块才控制定格姿态，避免「风大=风险高」的误读。
//
// LP-240 把场景从陆上改为海上单风机：去掉起伏地形与云杉林，改为正弦波海面
// （顶点位移 + 逐像素细波纹高光，仍走 MeshStandardMaterial 以保留雾与投影），
// 基础改为单桩 + 飞溅区 + 过渡段 + 靠船平台，水线处加一圈径向渐变白沫。

import { Button, Checkbox, Segmented, Slider, Tooltip } from "antd";
import { useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";

import { useI18n } from "@/lib/i18n";

export type WindTurbineRatePoint = { theta: number; rate: number };

export type WindTurbine3DPreviewProps = {
  /** 任务轮毂高度（m），驱动塔筒高度；缺失时用参考模型的默认值。 */
  hubHeight?: number | null;
  /** 任务叶片长度（m），驱动三片叶片长度；缺失时用参考模型的默认值。 */
  bladeLength?: number | null;
  /** 接闪器径向位置 r_list（m，接闪点到叶根距离）；空/无效时回退默认表现。 */
  receptorRadii?: number[] | null;
  /** 逐旋转角屏蔽失效率，来自详情页 resultsQuery。 */
  points?: WindTurbineRatePoint[];
  /** 详情页汇总指标（失效率为小数，如 0.00684）。 */
  minRate?: number | null;
  maxRate?: number | null;
  minTheta?: number | null;
  maxTheta?: number | null;
};

type RiskData = {
  points: WindTurbineRatePoint[];
  minRate: number | null;
  maxRate: number | null;
  minTheta: number | null;
  maxTheta: number | null;
};

type Mode = "freeze" | "scan";

const DEFAULT_TOWER_H = 60;
const DEFAULT_BLADE_LEN = 42;
/** 参考模型中轮毂中心比塔筒顶端高约 2.8m。 */
const HUB_OFFSET = 2.8;
/** θ 以 120° 为周期（三片叶片互差 120°）。 */
const PERIOD = 120;
const BIN_DEG = 10;
const BIN_COUNT = PERIOD / BIN_DEG;
/** 接闪器展向位置比例（0=叶根，1=叶尖），按机型参数化，便于以后调整。 */
const RECEPTOR_TIP_RATIO = 1.0;
const RECEPTOR_BLADE_RATIO = 0.72;
/** 叶片接闪器在翼型弦向的落点（0=前缘，1=后缘），取最大厚度附近。 */
const RECEPTOR_CHORD_FRACTION = 0.3;
/** 叶片接闪器沿上表面外法线抬升量（相对场景缩放 s），避免被叶片吞掉。 */
const RECEPTOR_SURFACE_OFFSET = 0.22;
/** 接闪器引线终点相对标识点沿法线的延伸长度（相对 s）。 */
const RECEPTOR_LEADER_LEN = 1.7;
/** 三片叶片的相位标签。 */
const BLADE_PHASES = ["A", "B", "C"] as const;
type ReceptorSelection = { blade: number; index: number } | null;
type ReceptorLabelKind = "tip" | "blade" | "indexed";
type ReceptorSpot = { ratio: number; isTip: boolean; label: ReceptorLabelKind; labelIndex: number };
const EMPTY_POINTS: WindTurbineRatePoint[] = [];
const EMPTY_RISK_DATA: RiskData = {
  points: EMPTY_POINTS,
  minRate: null,
  maxRate: null,
  minTheta: null,
  maxTheta: null,
};

/** 绿 → 黄 → 橙 → 红 连续色阶，与风电场风险色（绿/蓝/橙/红）中的绿橙红一脉相承。 */
const COLOR_STOPS: Array<[number, number]> = [
  [0, 0x22c55e],
  [0.35, 0xeab308],
  [0.7, 0xf97316],
  [1, 0xef4444],
];
const STOP_COLORS = COLOR_STOPS.map(([, hex]) => new THREE.Color(hex));

const CURVE_W = 240;
const CURVE_H = 84;
const CURVE_PAD_L = 6;
const CURVE_PAD_R = 6;
const CURVE_PAD_T = 8;
const CURVE_PAD_B = 16;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** 过滤非有限/非正的接闪器径向位置并升序排列。 */
function normalizeReceptorRadii(radii: number[] | null | undefined): number[] {
  if (!Array.isArray(radii)) return [];
  return radii
    .filter((r) => typeof r === "number" && Number.isFinite(r) && r > 0)
    .sort((a, b) => a - b);
}

/**
 * 把接闪器径向位置 r（m，到叶根距离）换算为叶片展向 ratio，与 bladeSectionAt 同口径：
 * r = rootR + ratio * (bladeLen - rootR)。r ≥ R 时落在叶尖。
 * 无效/空输入回退旧默认表现（叶尖 + 0.72 展向）。
 */
function buildReceptorSpots(radii: number[], s: number, bladeLen: number): ReceptorSpot[] {
  if (!radii.length) {
    return [
      { ratio: RECEPTOR_BLADE_RATIO, isTip: false, label: "blade", labelIndex: 0 },
      { ratio: RECEPTOR_TIP_RATIO, isTip: true, label: "tip", labelIndex: 0 },
    ];
  }
  const rootR = 1.45 * s;
  return radii.map((r, index) => {
    const isTip = r >= bladeLen - 1e-6;
    const ratio = isTip ? 1 : clamp((r - rootR) / (bladeLen - rootR), 0, 1);
    return {
      ratio,
      isTip,
      label: isTip ? "tip" : "indexed",
      labelIndex: index + 1,
    };
  });
}

/** 把任意角度归一到 [0, 120)，用于姿态等价与环形距离计算。 */
function normalizeTheta(theta: number): number {
  if (!Number.isFinite(theta)) return 0;
  return ((theta % PERIOD) + PERIOD) % PERIOD;
}

/** θ 落在两档之间时定格到最近的计算档（按 120° 周期取环形距离），不伪造中间结果。 */
function nearestPoint(points: WindTurbineRatePoint[], theta: number): WindTurbineRatePoint | null {
  const target = normalizeTheta(theta);
  let best: WindTurbineRatePoint | null = null;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const point of points) {
    const diff = Math.abs(target - normalizeTheta(point.theta));
    const dist = Math.min(diff, PERIOD - diff);
    if (dist < bestDist) {
      bestDist = dist;
      best = point;
    }
  }
  return best;
}

/** 把失效率按 [lo, hi] 线性映射到色阶，写入 target 避免每帧分配 Color。 */
function riskColorInto(target: THREE.Color, rate: number, lo: number, hi: number): THREE.Color {
  const t = hi > lo ? clamp((rate - lo) / (hi - lo), 0, 1) : 0.5;
  for (let i = 1; i < COLOR_STOPS.length; i++) {
    const [stop] = COLOR_STOPS[i];
    if (t <= stop || i === COLOR_STOPS.length - 1) {
      const [prevStop] = COLOR_STOPS[i - 1];
      const local = stop > prevStop ? (t - prevStop) / (stop - prevStop) : 0;
      return target.copy(STOP_COLORS[i - 1]).lerp(STOP_COLORS[i], clamp(local, 0, 1));
    }
  }
  return target.copy(STOP_COLORS[0]);
}

function formatPct(rate: number | null | undefined): string {
  if (rate == null || !Number.isFinite(rate)) return "-";
  return `${(rate * 100).toFixed(4)}%`;
}

/** θ 在 mini 曲线 SVG 中的横坐标（与数据无关，动画循环可直接调用）。 */
function thetaToX(value: number): number {
  return CURVE_PAD_L + (normalizeTheta(value) / PERIOD) * (CURVE_W - CURVE_PAD_L - CURVE_PAD_R);
}

/** NACA 四位数翼型（18% 厚度 + 弯度线），返回上下表面点列。 */
function airfoil(n = 24): { upper: Array<[number, number]>; lower: Array<[number, number]> } {
  const upper: Array<[number, number]> = [];
  const lower: Array<[number, number]> = [];
  for (let i = 0; i <= n; i++) {
    const beta = (Math.PI * i) / n;
    const x = 0.5 * (1 - Math.cos(beta));
    const yt =
      5 *
      0.18 *
      (0.2969 * Math.sqrt(x) - 0.126 * x - 0.3516 * x * x + 0.2843 * x ** 3 - 0.1015 * x ** 4);
    const yc =
      x < 0.4
        ? (0.08 / 0.16) * (2 * 0.4 * x - x * x)
        : (0.08 / 0.36) * (1 - 2 * 0.4 + 2 * 0.4 * x - x * x);
    upper.push([x, yc + yt]);
    lower.push([x, yc - yt]);
  }
  return { upper, lower };
}

/** 叶片展向 ratio 处的截面参数，与叶片网格生成共用同一套公式，保证接闪器锚点贴合真实表面。 */
function bladeSectionAt(ratio: number, s: number, bladeLen: number) {
  const rootR = 1.45 * s;
  const r = rootR + ratio * (bladeLen - rootR);
  let chord: number;
  if (ratio < 0.06) {
    chord = (2.9 * Math.sqrt(ratio / 0.06) * 0.8 + (1.6 * ratio) / 0.06) * s;
  } else {
    const u = (ratio - 0.06) / 0.94;
    chord = (3.6 * (1 - Math.pow(u, 1.5)) + 0.25) * (1 - 0.35 * Math.pow(u, 4)) * s;
  }
  const thick = ratio < 0.06 ? 1 : 0.18 + 0.1 * Math.pow((ratio - 0.06) / 0.94, 0.7);
  const twist = THREE.MathUtils.degToRad(32 * Math.pow(1 - ratio, 1.3) + 2);
  const prebend = 2.6 * s * (bladeLen / DEFAULT_BLADE_LEN) * ratio ** 2.3;
  return { r, chord, thick, twist, prebend };
}

/**
 * 翼型上表面锚点（叶片局部坐标：X=弦向+预弯，Y=展向，Z=厚度）。
 * 沿上表面外法线抬升 offset，避免标识被叶片表面吞掉。
 */
function bladeUpperSurface(
  ratio: number,
  chordFraction: number,
  af: ReturnType<typeof airfoil>,
  s: number,
  bladeLen: number,
  offset: number,
): THREE.Vector3 {
  const { r, chord, thick, twist, prebend } = bladeSectionAt(ratio, s, bladeLen);
  const upper = af.upper;
  let idx = 0;
  for (let i = 1; i < upper.length; i++) {
    if (Math.abs(upper[i][0] - chordFraction) < Math.abs(upper[idx][0] - chordFraction)) idx = i;
  }
  // 与叶片网格一致的 2D 翼型 → 3D 截面映射。
  const toLocal = ([ax, ay]: [number, number]): [number, number] => [
    (ax - 0.32) * chord,
    ay * chord * (thick / 0.18),
  ];
  const [x, y] = toLocal(upper[idx]);
  const [x0, y0] = toLocal(upper[Math.max(0, idx - 1)]);
  const [x1, y1] = toLocal(upper[Math.min(upper.length - 1, idx + 1)]);
  const len = Math.hypot(x1 - x0, y1 - y0) || 1;
  // 上表面外法线 = 切线逆时针旋转 90°，并始终指向厚度正侧。
  let nx = -(y1 - y0) / len;
  let ny = (x1 - x0) / len;
  if (ny < 0) {
    nx = -nx;
    ny = -ny;
  }
  const c = Math.cos(twist);
  const sn = Math.sin(twist);
  return new THREE.Vector3(
    x * c - y * sn + prebend + (nx * c - ny * sn) * offset,
    r,
    x * sn + y * c + (nx * sn + ny * c) * offset,
  );
}

/** 在 canvas 上绘制接闪器标签纹理（3D 精灵随叶片运动，始终朝向相机）。 */
function drawReceptorLabel(canvas: HTMLCanvasElement, text: string): void {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = "rgba(8, 18, 32, 0.82)";
  ctx.fillRect(6, 8, w - 12, h - 16);
  ctx.strokeStyle = "rgba(255, 170, 80, 0.95)";
  ctx.lineWidth = 3;
  ctx.strokeRect(6, 8, w - 12, h - 16);
  ctx.fillStyle = "#ffffff";
  ctx.font = "600 30px sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, w / 2, h / 2);
}

/**
 * 单风机 3D 预览画布。
 * 模型比例由任务参数驱动：塔高 = 轮毂高度 - 2.8m，叶片长度直接取任务值，
 * 其余尺寸按参考模型（60m / 42m）等比缩放，保证构图与细节一致。
 */
export function WindTurbine3DPreview({
  hubHeight,
  bladeLength,
  receptorRadii = null,
  points = EMPTY_POINTS,
  minRate = null,
  maxRate = null,
  minTheta = null,
  maxTheta = null,
}: WindTurbine3DPreviewProps) {
  const { t } = useI18n();
  const containerRef = useRef<HTMLDivElement>(null);
  const cursorLineRef = useRef<SVGLineElement>(null);
  const liveThetaRef = useRef<HTMLSpanElement>(null);
  const liveRateRef = useRef<HTMLSpanElement>(null);
  // 控制面板状态放 ref，避免改变模式/角度/风速时重建整个 Three.js 场景。
  const controlRef = useRef<{ mode: Mode; theta: number; speed: number; paused: boolean }>({
    mode: "freeze",
    theta: 0,
    speed: 1,
    paused: false,
  });
  const [mode, setMode] = useState<Mode>("freeze");
  const [theta, setTheta] = useState(0);
  const [speed, setSpeed] = useState(1);
  const [paused, setPaused] = useState(false);
  const [initFailed, setInitFailed] = useState(false);
  const [showReceptors, setShowReceptors] = useState(true);
  const [activeReceptor, setActiveReceptor] = useState<ReceptorSelection>(null);
  // 接闪器状态放 ref，开关/高亮/语言切换只更新已建场景，不重建 WebGL 上下文。
  const showReceptorsRef = useRef(true);
  const activeReceptorRef = useRef<ReceptorSelection>(null);

  const riskData = useMemo<RiskData>(
    () => ({ points, minRate, maxRate, minTheta, maxTheta }),
    [points, minRate, maxRate, minTheta, maxTheta],
  );
  const riskDataRef = useRef<RiskData>(EMPTY_RISK_DATA);
  const receptorLabels = useMemo(
    () => ({ tip: t("叶尖接闪器"), blade: t("叶片接闪器"), indexed: t("接闪器 {n}") }),
    [t],
  );
  const receptorLabelsRef = useRef(receptorLabels);
  const sceneApiRef = useRef<{
    applyRiskData: (data: RiskData) => void;
    setReceptorsVisible: (visible: boolean) => void;
    setHighlightedReceptor: (blade: number | null, index: number | null) => void;
    setReceptorLabels: (labels: { tip: string; blade: string; indexed: string }) => void;
  } | null>(null);

  const towerH = clamp(
    hubHeight != null && Number.isFinite(hubHeight) && hubHeight > 10
      ? hubHeight - HUB_OFFSET
      : DEFAULT_TOWER_H,
    20,
    140,
  );
  const bladeLen = clamp(
    bladeLength != null && Number.isFinite(bladeLength) && bladeLength > 5
      ? bladeLength
      : DEFAULT_BLADE_LEN,
    10,
    90,
  );

  // 接闪器点位按输入 r_list 换算到展向 ratio；无效/空输入回退旧默认（叶尖 + 0.72）。
  const receptorSpotsMeta = useMemo(() => {
    const s = (towerH + bladeLen) / (DEFAULT_TOWER_H + DEFAULT_BLADE_LEN);
    return buildReceptorSpots(normalizeReceptorRadii(receptorRadii), s, bladeLen);
  }, [receptorRadii, towerH, bladeLen]);

  // 色阶范围、mini 曲线坐标与角度→失效率查询（与结果表/曲线 Tab 同源）。
  const display = useMemo(() => {
    const sorted = [...points].sort((a, b) => a.theta - b.theta);
    const lo = minRate ?? (sorted.length ? Math.min(...sorted.map((p) => p.rate)) : 0);
    const hi = maxRate ?? (sorted.length ? Math.max(...sorted.map((p) => p.rate)) : 1);
    const span = hi - lo || 1;
    const xFor = thetaToX;
    const yFor = (rate: number) =>
      CURVE_PAD_T + (1 - (rate - lo) / span) * (CURVE_H - CURVE_PAD_T - CURVE_PAD_B);
    const path = sorted
      .map((p, i) => `${i === 0 ? "M" : "L"}${xFor(p.theta).toFixed(1)},${yFor(p.rate).toFixed(1)}`)
      .join(" ");
    const minHit = minTheta != null ? nearestPoint(sorted, minTheta) : null;
    const maxHit = maxTheta != null ? nearestPoint(sorted, maxTheta) : null;
    return {
      lo,
      hi,
      path,
      xFor,
      yFor,
      minX: minHit ? xFor(minHit.theta) : 0,
      minY: minHit ? yFor(minHit.rate) : 0,
      maxX: maxHit ? xFor(maxHit.theta) : 0,
      maxY: maxHit ? yFor(maxHit.rate) : 0,
      hasData: sorted.length > 0,
    };
  }, [points, minRate, maxRate, minTheta, maxTheta]);

  const currentHit = useMemo(
    () => nearestPoint(points, normalizeTheta(theta)),
    [points, theta],
  );

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    // 参考模型整体缩放系数（60m 塔 + 42m 叶时为 1）。
    const s = (towerH + bladeLen) / (DEFAULT_TOWER_H + DEFAULT_BLADE_LEN);
    const tv = towerH / DEFAULT_TOWER_H;
    let disposed = false;
    let frameId = 0;
    let controls: OrbitControls | null = null;
    let resizeObserver: ResizeObserver | null = null;

    const renderer = (() => {
      try {
        return new THREE.WebGLRenderer({ antialias: true });
      } catch {
        return null;
      }
    })();
    // 异步上报初始化结果，避免在 effect 内同步 setState 触发级联渲染。
    queueMicrotask(() => setInitFailed(renderer === null));
    if (!renderer) return;

    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.0;
    container.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    // LP-240：海雾蓝，保证海面远端与天空底部自然融合。
    scene.fog = new THREE.FogExp2(0x9cc6dc, 0.0017 / s);

    const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 2000 * s);
    camera.position.set(-45 * s, 42 * s, 62 * s);

    controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.05;
    controls.target.set(0, 40 * s, 0);
    controls.minDistance = 20 * s;
    controls.maxDistance = 200 * s;
    controls.maxPolarAngle = Math.PI * 0.495;

    /* ================= 天空 ================= */
    const skyMat = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      uniforms: {
        top: { value: new THREE.Color(0x1b66c4) },
        mid: { value: new THREE.Color(0x9cc6dc) },
        bottom: { value: new THREE.Color(0xb8d2e0) },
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
    const sky = new THREE.Mesh(new THREE.SphereGeometry(900 * s, 32, 16), skyMat);
    scene.add(sky);

    /* ================= 光照 ================= */
    // 半球光地面色改为海面反射蓝（原陆上草绿 0x4e6b2c）。
    scene.add(new THREE.HemisphereLight(0xbfe0ff, 0x0a3550, 1.0));
    const sun = new THREE.DirectionalLight(0xfff4de, 2.4);
    sun.position.set(70 * s, 100 * s, -50 * s);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    Object.assign(sun.shadow.camera, {
      left: -90 * s,
      right: 90 * s,
      top: 110 * s,
      bottom: -120 * s,
      near: 1,
      far: 320 * s,
    });
    sun.shadow.bias = -0.0004;
    sun.shadow.normalBias = 0.4;
    // 改了正交视锥必须重算投影矩阵，否则阴影仍按默认 ±5 的小盒子计算（塔筒/机舱投不到海面）。
    sun.shadow.camera.updateProjectionMatrix();
    scene.add(sun);

    /* ================= 海面（LP-240：海上单风机） =================
       用一块极坐标圆盘海面替换原陆上起伏地形与云杉林：
       - 顶点着色器叠加四组正弦波（解析导数求法线），不引入新依赖；
       - 仍用 MeshStandardMaterial，因此自动保留方向光高光、FogExp2 雾与
         receiveShadow（塔筒/机舱在海上仍有真实投影）；
       - 片元着色器再叠一层很淡的菲涅尔天光，避免海面成为纯色板；
       - prefers-reduced-motion 下时间不推进，波浪静止。 */
    const reducedMotion =
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
    const oceanUniforms = {
      time: { value: 0 },
      amp: { value: 0.6 * s },
      pileR: { value: 10 * s },
      tint: { value: new THREE.Color(0x86b6cd) },
    };
    // 圆盘半径 780s 远大于验收要求的 500×500，边缘已被雾完全吞掉，看不到海面尽头。
    const oceanGeo = new THREE.RingGeometry(1.5 * s, 780 * s, 128, 96);
    oceanGeo.rotateX(-Math.PI / 2);
    const oceanMat = new THREE.MeshStandardMaterial({
      color: 0x1b5a78,
      roughness: 0.16,
      metalness: 0.1,
    });
    oceanMat.onBeforeCompile = (shader) => {
      shader.uniforms.uTime = oceanUniforms.time;
      shader.uniforms.uAmp = oceanUniforms.amp;
      shader.uniforms.uPileR = oceanUniforms.pileR;
      shader.uniforms.uTint = oceanUniforms.tint;
      shader.vertexShader = shader.vertexShader
        .replace(
          "#include <common>",
          `#include <common>
          varying vec2 vOceanXZ;
          uniform float uTime;
          uniform float uAmp;
          uniform float uPileR;
          float oceanWave(vec2 p, float t) {
            float h = 0.0;
            h += sin(p.x * 0.075 + t * 0.85) * 0.55;
            h += sin(p.y * 0.115 - t * 1.05) * 0.34;
            h += sin((p.x + p.y) * 0.062 + t * 0.62) * 0.26;
            h += sin((p.x - p.y) * 0.165 - t * 1.45) * 0.12;
            // 单桩附近波高收敛，水线才不会淹没白沫环。
            float damp = mix(0.18, 1.0, smoothstep(0.25 * uPileR, uPileR, length(p)));
            return h * uAmp * damp;
          }
          vec2 oceanSlope(vec2 p, float t) {
            float dx = 0.075 * cos(p.x * 0.075 + t * 0.85) * 0.55
                     + 0.062 * cos((p.x + p.y) * 0.062 + t * 0.62) * 0.26
                     + 0.165 * cos((p.x - p.y) * 0.165 - t * 1.45) * 0.12;
            float dz = 0.115 * cos(p.y * 0.115 - t * 1.05) * 0.34
                     + 0.062 * cos((p.x + p.y) * 0.062 + t * 0.62) * 0.26
                     - 0.165 * cos((p.x - p.y) * 0.165 - t * 1.45) * 0.12;
            float dampS = mix(0.18, 1.0, smoothstep(0.25 * uPileR, uPileR, length(p)));
            return vec2(dx, dz) * uAmp * dampS;
          }`,
        )
        .replace(
          "#include <beginnormal_vertex>",
          `#include <beginnormal_vertex>
          vec2 oceanSlopeXZ = oceanSlope(position.xz, uTime);
          objectNormal = normalize(vec3(-oceanSlopeXZ.x, 1.0, -oceanSlopeXZ.y));`,
        )
        .replace(
          "#include <begin_vertex>",
          `#include <begin_vertex>
          vOceanXZ = position.xz;
          transformed.y += oceanWave(position.xz, uTime);`,
        );
      shader.fragmentShader = shader.fragmentShader
        .replace(
          "#include <common>",
          `#include <common>
          uniform vec3 uTint;
          uniform float uTime;
          uniform float uAmp;
          uniform float uPileR;
          varying vec2 vOceanXZ;`,
        )
        .replace(
          "#include <normal_fragment_begin>",
          `#include <normal_fragment_begin>
          {
            // 逐像素细波纹：只扰动法线制造碎光，不改变几何，避免顶点不足导致锯齿。
            vec2 rp = vOceanXZ;
            float rt = uTime;
            float rc = cos((rp.x + rp.y) * 0.62 - rt * 1.7) * 0.5;
            vec2 rslope = vec2(
              0.8 * cos(rp.x * 0.82 + rt * 2.1) + rc,
              0.9 * cos(rp.y * 0.94 - rt * 2.4) + rc
            ) * uAmp * 0.13;
            vec3 worldNormal = normalize(vec3(-rslope.x, 1.0, -rslope.y));
            normal = normalize(
              normal + (viewMatrix * vec4(worldNormal - vec3(0.0, 1.0, 0.0), 0.0)).xyz
            );
          }`,
        )
        .replace(
          "#include <dithering_fragment>",
          `#include <dithering_fragment>
          float oceanFresnel = pow(
            1.0 - clamp(abs(dot(normalize(vNormal), normalize(vViewPosition))), 0.0, 1.0),
            3.0
          );
          gl_FragColor.rgb = mix(gl_FragColor.rgb, uTint, oceanFresnel * 0.26);`,
        );
    };
    const ocean = new THREE.Mesh(oceanGeo, oceanMat);
    ocean.position.y = 0;
    ocean.receiveShadow = true;
    scene.add(ocean);

    /* ================= 桩基水线白沫 =================
       径向渐变的 CanvasTexture（不引入依赖），中心透明、桩边最亮、向外淡出，
       形成一圈贴在水线上的白沫；动画里做极轻微呼吸缩放。 */
    let foamTexture: THREE.CanvasTexture | null = null;
    let foam: THREE.Mesh | null = null;
    const foamCanvas = document.createElement("canvas");
    foamCanvas.width = foamCanvas.height = 128;
    const foamCtx = foamCanvas.getContext("2d");
    if (foamCtx) {
      // 平面半宽 5.5s、桩半径 2s → 高亮环落在 0.36 处，正好贴住单桩外壁。
      const grad = foamCtx.createRadialGradient(64, 64, 0, 64, 64, 64);
      grad.addColorStop(0, "rgba(255,255,255,0)");
      grad.addColorStop(0.3, "rgba(255,255,255,0)");
      grad.addColorStop(0.36, "rgba(255,255,255,0.9)");
      grad.addColorStop(0.44, "rgba(232,246,255,0.45)");
      grad.addColorStop(0.62, "rgba(232,246,255,0.12)");
      grad.addColorStop(1, "rgba(232,246,255,0)");
      foamCtx.fillStyle = grad;
      foamCtx.fillRect(0, 0, 128, 128);
      foamTexture = new THREE.CanvasTexture(foamCanvas);
      foamTexture.colorSpace = THREE.SRGBColorSpace;
      const foamGeo = new THREE.PlaneGeometry(11 * s, 11 * s);
      foamGeo.rotateX(-Math.PI / 2);
      foam = new THREE.Mesh(
        foamGeo,
        new THREE.MeshBasicMaterial({
          map: foamTexture,
          transparent: true,
          opacity: 0.9,
          depthWrite: false,
          fog: true,
        }),
      );
      foam.position.y = 0.32 * s;
      foam.renderOrder = 1;
      scene.add(foam);
    }

    /* ================= 漂移云朵 ================= */
    const cloudMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.9,
      roughness: 1,
    });
    const clouds: THREE.Group[] = [];
    for (let i = 0; i < 16; i++) {
      const group = new THREE.Group();
      for (let j = 0; j < 3 + Math.floor(Math.random() * 3); j++) {
        const puff = new THREE.Mesh(
          new THREE.SphereGeometry((4 + Math.random() * 5) * s, 8, 6),
          cloudMat,
        );
        puff.position.set(
          (Math.random() - 0.5) * 14 * s,
          (Math.random() - 0.5) * 2 * s,
          (Math.random() - 0.5) * 7 * s,
        );
        puff.scale.y = 0.55;
        group.add(puff);
      }
      group.position.set(
        (Math.random() - 0.5) * 500 * s,
        (90 + Math.random() * 50) * s,
        (Math.random() - 0.5) * 400 * s,
      );
      group.userData.speed = 0.5 + Math.random() * 0.7;
      scene.add(group);
      clouds.push(group);
    }

    /* ================= 风机建模 ================= */
    const turbine = new THREE.Group();
    scene.add(turbine);

    const paint = new THREE.MeshStandardMaterial({ color: 0xf4f6f7, roughness: 0.5, metalness: 0.04 });
    const metal = new THREE.MeshStandardMaterial({ color: 0x3c4147, roughness: 0.65, metalness: 0.5 });

    // 1. 海上基础：单桩 + 飞溅区防腐段 + 过渡段（原陆上混凝土圆台/防雨裙已移除）
    const steel = new THREE.MeshStandardMaterial({ color: 0x76858e, roughness: 0.52, metalness: 0.6 });
    const splashPaint = new THREE.MeshStandardMaterial({ color: 0x2f4f5c, roughness: 0.85, metalness: 0.15 });
    // 单桩：从水下 -13.7s 一直伸到水面以上 1.35s，半径约 2s（原混凝土台宽 5s）。
    const monopile = new THREE.Mesh(
      new THREE.CylinderGeometry(2 * s, 2.05 * s, 15 * s, 32),
      steel,
    );
    monopile.position.y = -6.15 * s;
    monopile.castShadow = monopile.receiveShadow = true;
    turbine.add(monopile);
    // 飞溅区（潮差段）深色防腐涂层，让水线位置有层次。
    const splashZone = new THREE.Mesh(
      new THREE.CylinderGeometry(2.04 * s, 2.07 * s, 2.6 * s, 32),
      splashPaint,
    );
    splashZone.position.y = -0.1 * s;
    splashZone.castShadow = true;
    turbine.add(splashZone);
    // 过渡段：单桩顶部收分到塔筒底径（2.6s），顶面与塔筒起点 2.9s 对齐。
    const transition = new THREE.Mesh(
      new THREE.CylinderGeometry(2.6 * s, 2.15 * s, 1.7 * s, 32),
      steel,
    );
    transition.position.y = 2.05 * s;
    transition.castShadow = transition.receiveShadow = true;
    turbine.add(transition);
    // 靠船平台：过渡段外侧一圈格栅（用环而不是圆盘，避免从上方挡住水线白沫）。
    const boatLandingGeo = new THREE.RingGeometry(2.62 * s, 3.45 * s, 32);
    boatLandingGeo.rotateX(-Math.PI / 2);
    const boatLanding = new THREE.Mesh(
      boatLandingGeo,
      new THREE.MeshStandardMaterial({
        color: 0xc3c9cc,
        roughness: 0.75,
        metalness: 0.3,
        side: THREE.DoubleSide,
      }),
    );
    boatLanding.position.y = 1.55 * s;
    boatLanding.castShadow = true;
    turbine.add(boatLanding);

    // 2. 塔筒：三段锥管 + 法兰环缝 + 爬梯/防坠笼 + 检修平台 + 航空警示灯
    const radiusAt = (y: number) => 2.6 * s + (1.5 * s - 2.6 * s) * (y / towerH);
    const towerBaseY = 2.9 * s;
    const segs = 3;
    const segH = towerH / segs;
    for (let i = 0; i < segs; i++) {
      const segment = new THREE.Mesh(
        new THREE.CylinderGeometry(radiusAt((i + 1) * segH), radiusAt(i * segH), segH, 36, 1, false),
        paint,
      );
      segment.position.y = towerBaseY + i * segH + segH / 2;
      segment.castShadow = segment.receiveShadow = true;
      turbine.add(segment);
    }
    for (let i = 1; i <= segs; i++) {
      const ring = new THREE.Mesh(
        new THREE.TorusGeometry(radiusAt(i * segH) + 0.03 * s, 0.07 * s, 8, 36),
        metal,
      );
      ring.rotation.x = Math.PI / 2;
      ring.position.y = towerBaseY + i * segH;
      turbine.add(ring);
    }
    const ladderX = (2.6 - 0.35) * s;
    const ladderZ = 0.55 * s;
    const ladder = new THREE.Group();
    for (const dx of [-0.28 * s, 0.28 * s]) {
      const bar = new THREE.Mesh(
        new THREE.BoxGeometry(0.08 * s, (towerH - 3 * s), 0.08 * s),
        metal,
      );
      bar.position.set(ladderX + dx, towerH / 2 + 1.5 * s, ladderZ);
      ladder.add(bar);
    }
    for (let y = 3 * s; y < towerH - s; y += 0.6 * s) {
      const rung = new THREE.Mesh(new THREE.BoxGeometry(0.64 * s, 0.05 * s, 0.05 * s), metal);
      rung.position.set(ladderX, y, ladderZ);
      ladder.add(rung);
    }
    for (let y = 6 * s; y < towerH; y += 2.4 * s) {
      const cage = new THREE.Mesh(
        new THREE.TorusGeometry(0.45 * s, 0.025 * s, 5, 10, Math.PI),
        metal,
      );
      cage.position.set(ladderX, y, ladderZ);
      ladder.add(cage);
    }
    ladder.traverse((object) => {
      object.castShadow = true;
    });
    turbine.add(ladder);
    [18, 38, 56].forEach((level) => {
      const y = level * tv;
      const platform = new THREE.Mesh(
        new THREE.CylinderGeometry(radiusAt(y) + 0.5 * s, radiusAt(y) + 0.5 * s, 0.15 * s, 20),
        new THREE.MeshStandardMaterial({
          color: 0xc9ccce,
          roughness: 0.8,
          transparent: true,
          opacity: 0.55,
        }),
      );
      platform.position.y = y;
      turbine.add(platform);
    });
    const beaconMat = new THREE.MeshStandardMaterial({
      color: 0xff3b30,
      emissive: 0xff2a1a,
      emissiveIntensity: 1.5,
      roughness: 0.4,
    });
    const beacon = new THREE.Mesh(new THREE.SphereGeometry(0.22 * s, 10, 8), beaconMat);
    beacon.position.set(0, towerH + 1.6 * s, 0);
    turbine.add(beacon);

    // 3. 偏航系统：齿圈 + 可整体偏航的组件
    const yawBase = new THREE.Mesh(
      new THREE.CylinderGeometry(2.3 * s, 2.3 * s, 0.5 * s, 28),
      metal,
    );
    yawBase.position.y = towerH + 0.4 * s;
    yawBase.castShadow = true;
    turbine.add(yawBase);
    const yawRing = new THREE.Mesh(
      new THREE.TorusGeometry(2 * s, 0.12 * s, 8, 36),
      new THREE.MeshStandardMaterial({ color: 0xff8a00, roughness: 0.6, metalness: 0.4 }),
    );
    yawRing.rotation.x = Math.PI / 2;
    yawRing.position.y = towerH + 0.7 * s;
    turbine.add(yawRing);
    const yaw = new THREE.Group();
    yaw.position.y = towerH + 0.9 * s;
    turbine.add(yaw);

    // 4. 机舱：车削外壳 + 整流罩 + 散热百叶/检修门 + 气象仪
    const nacelle = new THREE.Group();
    nacelle.position.y = 1.9 * s;
    yaw.add(nacelle);
    const profile = [
      [0.05, 2.55], [0.9, 2.5], [1.6, 2.3], [2.1, 1.95], [2.3, 1.55],
      [2.25, 1.1], [1.9, 0.75], [1.2, 0.55], [0.4, 0.5], [0.02, 0.48],
    ].map(([r, y]) => new THREE.Vector2(r * s, (y - 1.55) * s));
    const shellGeo = new THREE.LatheGeometry(profile, 32);
    shellGeo.rotateZ(-Math.PI / 2);
    const shell = new THREE.Mesh(shellGeo, paint);
    shell.castShadow = true;
    nacelle.add(shell);
    const belly = new THREE.Mesh(new THREE.BoxGeometry(3.2 * s, 0.35 * s, 4.2 * s), paint);
    belly.position.set(0, -1.45 * s, -0.2 * s);
    belly.castShadow = true;
    nacelle.add(belly);
    const nose = new THREE.Mesh(
      new THREE.SphereGeometry(1.15 * s, 24, 16, 0, Math.PI * 2, 0, Math.PI / 2),
      paint,
    );
    nose.rotation.x = Math.PI / 2;
    nose.position.z = 2.55 * s;
    nose.castShadow = true;
    nacelle.add(nose);
    for (let i = 0; i < 5; i++) {
      const vent = new THREE.Mesh(new THREE.BoxGeometry(1.5 * s, 0.06 * s, 0.12 * s), metal);
      vent.position.set(0, (0.9 - i * 0.22) * s, -2.05 * s);
      nacelle.add(vent);
    }
    const door = new THREE.Mesh(
      new THREE.BoxGeometry(0.9 * s, 1.3 * s, 0.06 * s),
      new THREE.MeshStandardMaterial({ color: 0xdfe3e5, roughness: 0.6 }),
    );
    door.position.set(1.35 * s, -0.55 * s, -1 * s);
    door.rotation.y = 0.35;
    nacelle.add(door);
    const stripe = new THREE.Mesh(
      new THREE.BoxGeometry(3 * s, 0.18 * s, 0.05 * s),
      new THREE.MeshStandardMaterial({ color: 0x0a6fb5, roughness: 0.5 }),
    );
    stripe.position.set(0, 0.25 * s, 2.05 * s);
    nacelle.add(stripe);
    const hatch = new THREE.Mesh(
      new THREE.CylinderGeometry(0.5 * s, 0.5 * s, 0.16 * s, 16),
      metal,
    );
    hatch.position.set(0, 1.35 * s, -0.8 * s);
    nacelle.add(hatch);
    const mast = new THREE.Mesh(
      new THREE.CylinderGeometry(0.06 * s, 0.06 * s, 2.2 * s, 8),
      metal,
    );
    mast.position.set(-1 * s, 2.4 * s, -2 * s);
    mast.rotation.z = 0.12;
    mast.castShadow = true;
    nacelle.add(mast);
    const vane = new THREE.Mesh(new THREE.BoxGeometry(0.7 * s, 0.3 * s, 0.03 * s), paint);
    vane.position.set(-1.22 * s, 3.5 * s, -2 * s);
    nacelle.add(vane);
    const anemometer = new THREE.Mesh(
      new THREE.CylinderGeometry(0.04 * s, 0.04 * s, 0.9 * s, 6),
      metal,
    );
    anemometer.position.set(-0.7 * s, 3.4 * s, -2 * s);
    anemometer.rotation.z = Math.PI / 2;
    nacelle.add(anemometer);

    // 5. 轮毂 + 分瓣接缝 + 主轴
    const shaft = new THREE.Mesh(
      new THREE.CylinderGeometry(0.7 * s, 0.7 * s, 1.6 * s, 20),
      metal,
    );
    shaft.rotation.x = Math.PI / 2;
    shaft.position.z = 3 * s;
    nacelle.add(shaft);
    const rotor = new THREE.Group();
    rotor.position.set(0, 1.9 * s, 3.9 * s);
    yaw.add(rotor);
    const spinner = new THREE.Mesh(new THREE.SphereGeometry(1.55 * s, 32, 24), paint);
    spinner.scale.z = 1.25;
    spinner.castShadow = true;
    rotor.add(spinner);
    for (let i = 0; i < 3; i++) {
      const seam = new THREE.Mesh(
        new THREE.TorusGeometry(1.2 * s, 0.03 * s, 6, 24),
        metal,
      );
      seam.position.set(Math.cos(i * 2.094) * 0.2 * s, Math.sin(i * 2.094) * 0.2 * s, 0.6 * s);
      seam.rotation.y = Math.PI / 2;
      seam.rotation.z = i * 2.094;
      rotor.add(seam);
    }
    const spinnerTip = new THREE.Mesh(new THREE.ConeGeometry(0.35 * s, 0.7 * s, 16), paint);
    spinnerTip.rotation.x = -Math.PI / 2;
    spinnerTip.position.z = 2 * s;
    rotor.add(spinnerTip);

    // 6. 三片真翼型叶片：弦长渐变 + 扭角 + 预弯 + 叶尖警示色（顶点着色）
    //    三片叶片共享 bladeMat：风险着色只改 material.color，三片同步、绝不各自异色。
    const af = airfoil();
    const sections = 14;
    const positions: number[] = [];
    const indices: number[] = [];
    let vertexCount = 0;
    for (let i = 0; i <= sections; i++) {
      const ratio = i / sections; // 0=叶根 1=叶尖
      const { r, chord, thick, twist, prebend } = bladeSectionAt(ratio, s, bladeLen);
      const ring = af.upper.concat(af.lower.slice(1, -1).reverse());
      for (const [ax, ay] of ring) {
        const x = (ax - 0.32) * chord;
        const y = ay * chord * (thick / 0.18);
        const rx = x * Math.cos(twist) - y * Math.sin(twist);
        const ry = x * Math.sin(twist) + y * Math.cos(twist);
        positions.push(rx + prebend, r, ry);
      }
      const n = ring.length;
      if (i > 0) {
        const prev = vertexCount - n;
        for (let j = 0; j < n; j++) {
          const a = prev + j;
          const b = prev + ((j + 1) % n);
          const c = vertexCount + j;
          const d = vertexCount + ((j + 1) % n);
          indices.push(a, c, b, b, c, d);
        }
      }
      vertexCount += n;
    }
    positions.push(bladeSectionAt(1, s, bladeLen).prebend, bladeLen, 0);
    const tipIndex = vertexCount;
    vertexCount++;
    const lastRingSize = af.upper.length + af.lower.length - 2;
    for (let j = 0; j < lastRingSize; j++) {
      indices.push(
        vertexCount - lastRingSize + j,
        vertexCount - lastRingSize + ((j + 1) % lastRingSize),
        tipIndex,
      );
    }
    const bladeGeo = new THREE.BufferGeometry();
    bladeGeo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    bladeGeo.setIndex(indices);
    bladeGeo.computeVertexNormals();
    const bladeColors: number[] = [];
    const posArray = bladeGeo.attributes.position.array;
    for (let i = 0; i < posArray.length / 3; i++) {
      const y = posArray[i * 3 + 1];
      const color = new THREE.Color().lerpColors(
        new THREE.Color(0xf4f6f7),
        new THREE.Color(0xffcc00),
        THREE.MathUtils.smoothstep(y, bladeLen - 6 * s, bladeLen - 1.5 * s),
      );
      bladeColors.push(color.r, color.g, color.b);
    }
    bladeGeo.setAttribute("color", new THREE.Float32BufferAttribute(bladeColors, 3));
    const bladeMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.42,
      metalness: 0.05,
      side: THREE.DoubleSide,
      envMapIntensity: 1.0,
    });
    for (let i = 0; i < 3; i++) {
      const blade = new THREE.Mesh(bladeGeo, bladeMat);
      blade.rotation.z = i * 2.0944;
      blade.castShadow = true;
      rotor.add(blade);
      const cuff = new THREE.Mesh(
        new THREE.CylinderGeometry(1.5 * s, 1.6 * s, 1.4 * s, 24),
        paint,
      );
      cuff.rotation.z = Math.PI / 2;
      cuff.position.y = 1.5 * s;
      cuff.castShadow = true;
      const cuffGroup = new THREE.Group();
      cuffGroup.rotation.z = i * 2.0944;
      cuffGroup.add(cuff);
      const bolts = new THREE.Mesh(new THREE.TorusGeometry(1.55 * s, 0.04 * s, 6, 24), metal);
      bolts.rotation.y = Math.PI / 2;
      bolts.position.set(0.7 * s, 1.5 * s, 0);
      cuffGroup.add(bolts);
      rotor.add(cuffGroup);
    }

    /* ================= 接闪器（LP-244/LP-255）：按 r_list 逐点渲染 =================
       标识挂在 rotor 下、与对应叶片同 rotation.z 的坐标系里，随叶片与转子自转
       同步运动；只做视觉标识，不参与风险着色。 */
    const receptorRoot = new THREE.Group();
    rotor.add(receptorRoot);
    const receptorCoreGeo = new THREE.SphereGeometry(0.42 * s, 14, 10);
    const receptorGlowGeo = new THREE.SphereGeometry(0.78 * s, 12, 8);
    // 自发光暖色（橙红），与叶尖原有的黄色警示色区分。
    const receptorCoreMat = new THREE.MeshStandardMaterial({
      color: 0xff6a1a,
      emissive: 0xff3b0c,
      emissiveIntensity: 2.2,
      roughness: 0.25,
      metalness: 0.35,
    });
    const receptorGlowMat = new THREE.MeshBasicMaterial({
      color: 0xff7a2a,
      transparent: true,
      opacity: 0.28,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const leaderMat = new THREE.LineBasicMaterial({
      color: 0xffc79a,
      transparent: true,
      opacity: 0.85,
      depthTest: false,
    });
    const labelEntries: Array<{
      canvas: HTMLCanvasElement;
      texture: THREE.CanvasTexture;
      kind: ReceptorLabelKind;
      labelIndex: number;
      phase: number;
    }> = [];
    const receptorCores: THREE.Mesh[][] = [[], [], []];
    const makeReceptorLabel = (position: THREE.Vector3) => {
      const canvas = document.createElement("canvas");
      canvas.width = 480;
      canvas.height = 88;
      const texture = new THREE.CanvasTexture(canvas);
      texture.colorSpace = THREE.SRGBColorSpace;
      const label = new THREE.Sprite(
        new THREE.SpriteMaterial({ map: texture, transparent: true, depthTest: false, depthWrite: false }),
      );
      label.position.copy(position);
      label.scale.set(9.6 * s, 1.76 * s, 1);
      label.renderOrder = 12;
      return { canvas, texture, label };
    };
    const tipSection = bladeSectionAt(RECEPTOR_TIP_RATIO, s, bladeLen);
    const receptorSpots: Array<{
      kind: ReceptorLabelKind;
      labelIndex: number;
      pos: THREE.Vector3;
      end: THREE.Vector3;
    }> = receptorSpotsMeta.map((spot) => {
      if (spot.isTip) {
        // 叶尖接闪器：(prebendAt(1), bladeLen, 0)；引线向叶尖上方引出。
        const pos = new THREE.Vector3(tipSection.prebend, bladeLen, 0);
        return {
          kind: spot.label,
          labelIndex: spot.labelIndex,
          pos,
          end: pos.clone().add(new THREE.Vector3(0, RECEPTOR_LEADER_LEN * s, 0)),
        };
      }
      // 叶片表面接闪器：翼型上表面法线外移；引线沿同一法线延伸。
      const pos = bladeUpperSurface(
        spot.ratio,
        RECEPTOR_CHORD_FRACTION,
        af,
        s,
        bladeLen,
        RECEPTOR_SURFACE_OFFSET * s,
      );
      const end = bladeUpperSurface(
        spot.ratio,
        RECEPTOR_CHORD_FRACTION,
        af,
        s,
        bladeLen,
        (RECEPTOR_SURFACE_OFFSET + RECEPTOR_LEADER_LEN) * s,
      );
      return { kind: spot.label, labelIndex: spot.labelIndex, pos, end };
    });
    for (let blade = 0; blade < 3; blade++) {
      const bladeFrame = new THREE.Group();
      bladeFrame.rotation.z = blade * 2.0944;
      receptorRoot.add(bladeFrame);

      for (const spot of receptorSpots) {
        const core = new THREE.Mesh(receptorCoreGeo, receptorCoreMat);
        core.position.copy(spot.pos);
        core.renderOrder = 8;
        const glow = new THREE.Mesh(receptorGlowGeo, receptorGlowMat);
        glow.position.copy(spot.pos);
        glow.renderOrder = 7;
        bladeFrame.add(glow, core);
        receptorCores[blade].push(core);
        const leader = new THREE.Line(
          new THREE.BufferGeometry().setFromPoints([spot.pos.clone(), spot.end.clone()]),
          leaderMat,
        );
        leader.renderOrder = 9;
        bladeFrame.add(leader);
        const { canvas, texture, label } = makeReceptorLabel(spot.end);
        bladeFrame.add(label);
        labelEntries.push({
          canvas,
          texture,
          kind: spot.kind,
          labelIndex: spot.labelIndex,
          phase: blade,
        });
      }
    }
    // 初始化标签文本；语言切换时由 setReceptorLabels 重绘，不重建场景。
    const paintReceptorLabels = (labels: { tip: string; blade: string; indexed: string }) => {
      for (const entry of labelEntries) {
        const base =
          entry.kind === "tip"
            ? labels.tip
            : entry.kind === "blade"
              ? labels.blade
              : labels.indexed.replace("{n}", String(entry.labelIndex));
        const text = `${base} ${BLADE_PHASES[entry.phase]}`;
        drawReceptorLabel(entry.canvas, text);
        entry.texture.needsUpdate = true;
      }
    };
    paintReceptorLabels(receptorLabelsRef.current);
    receptorRoot.visible = showReceptorsRef.current;

    // 点选图例时高亮对应叶片：复用叶片几何叠加暖色半透明层，并放大该叶片标识。
    const bladeHighlightMat = new THREE.MeshStandardMaterial({
      color: 0xffb74d,
      emissive: 0xff7a00,
      emissiveIntensity: 1.1,
      transparent: true,
      opacity: 0.4,
      side: THREE.DoubleSide,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    const bladeHighlight = new THREE.Mesh(bladeGeo, bladeHighlightMat);
    bladeHighlight.visible = false;
    bladeHighlight.renderOrder = 6;
    rotor.add(bladeHighlight);
    const applyHighlight = (blade: number | null, receptorIndex: number | null) => {
      const on = blade != null && blade >= 0 && blade < 3;
      bladeHighlight.visible = on;
      if (on) bladeHighlight.rotation.z = blade * 2.0944;
      for (let i = 0; i < receptorCores.length; i++) {
        for (let j = 0; j < receptorCores[i].length; j++) {
          const scale = on && i === blade && j === receptorIndex ? 1.7 : 1;
          receptorCores[i][j].scale.setScalar(scale);
        }
      }
    };
    applyHighlight(activeReceptorRef.current?.blade ?? null, activeReceptorRef.current?.index ?? null);

    /* ================= 风险玫瑰环（LP-173 核心） =================
       轮毂处、半径 = 叶片长度 R 的半透明极坐标环。把 0–110° 的 12 档色带
       复制到三个 120° 扇区；当前姿态扇区描边高亮；max/min 风险角用红/绿点标出。
       环固定在机舱坐标系（不随转子自转），高亮与叶片颜色随姿态联动。 */
    const ringGroup = new THREE.Group();
    ringGroup.position.copy(rotor.position);
    yaw.add(ringGroup);
    const ringInner = bladeLen * 0.88;
    const ringOuter = bladeLen * 1.03;
    const dotRadius = ringOuter + 1.4 * s;
    const scratch = new THREE.Color();
    let rateLo = 0;
    let rateHi = 1;
    const ringBins: Array<{ mesh: THREE.Mesh; bin: number }> = [];
    const highlights: THREE.Mesh[] = [];
    const ringMat = () =>
      new THREE.MeshBasicMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0.42,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
    // RingGeometry 的角度从 +X 轴逆时针起算；θ 从竖直向上（+Y）起算，故加 π/2。
    const sectorAngle = (thetaDeg: number) =>
      Math.PI / 2 + THREE.MathUtils.degToRad(thetaDeg);
    for (let sector = 0; sector < 3; sector++) {
      for (let bin = 0; bin < BIN_COUNT; bin++) {
        const a0 = sectorAngle(bin * BIN_DEG + sector * PERIOD);
        const a1 = sectorAngle((bin + 1) * BIN_DEG + sector * PERIOD);
        const band = new THREE.Mesh(
          new THREE.RingGeometry(ringInner, ringOuter, 1, 1, a0, a1 - a0),
          ringMat(),
        );
        band.visible = false;
        ringGroup.add(band);
        ringBins.push({ mesh: band, bin });
      }
    }
    const highlightMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.9,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const highlightGroup = new THREE.Group();
    highlightGroup.position.z = 0.08 * s;
    ringGroup.add(highlightGroup);
    for (let sector = 0; sector < 3; sector++) {
      for (let bin = 0; bin < BIN_COUNT; bin++) {
        const a0 = sectorAngle(bin * BIN_DEG + sector * PERIOD);
        const a1 = sectorAngle((bin + 1) * BIN_DEG + sector * PERIOD);
        const mark = new THREE.Mesh(
          new THREE.RingGeometry(ringInner - 0.18 * s, ringOuter + 0.18 * s, 1, 1, a0, a1 - a0),
          highlightMat,
        );
        mark.visible = false;
        highlightGroup.add(mark);
        highlights.push(mark);
      }
    }
    const dotGeo = new THREE.SphereGeometry(0.62 * s, 12, 8);
    const maxDotMat = new THREE.MeshBasicMaterial({ color: 0xef4444 });
    const minDotMat = new THREE.MeshBasicMaterial({ color: 0x22c55e });
    const maxDots: THREE.Mesh[] = [];
    const minDots: THREE.Mesh[] = [];
    const placeDots = (dots: THREE.Mesh[], theta: number | null) => {
      dots.forEach((dot, sector) => {
        if (theta == null || !Number.isFinite(theta)) {
          dot.visible = false;
          return;
        }
        const a = sectorAngle(normalizeTheta(theta) + sector * PERIOD);
        dot.position.set(Math.cos(a) * dotRadius, Math.sin(a) * dotRadius, 0.16 * s);
        dot.visible = true;
      });
    };
    for (let sector = 0; sector < 3; sector++) {
      const maxDot = new THREE.Mesh(dotGeo, maxDotMat);
      const minDot = new THREE.Mesh(dotGeo, minDotMat);
      maxDot.visible = false;
      minDot.visible = false;
      ringGroup.add(maxDot, minDot);
      maxDots.push(maxDot);
      minDots.push(minDot);
    }
    sceneApiRef.current = {
      applyRiskData: (data) => {
        const sorted = [...data.points].sort((a, b) => a.theta - b.theta);
        rateLo = data.minRate ?? (sorted.length ? Math.min(...sorted.map((p) => p.rate)) : 0);
        rateHi = data.maxRate ?? (sorted.length ? Math.max(...sorted.map((p) => p.rate)) : 1);
        for (const { mesh, bin } of ringBins) {
          const hit = sorted.length ? nearestPoint(sorted, bin * BIN_DEG) : null;
          mesh.visible = Boolean(hit);
          if (hit) {
            riskColorInto(scratch, hit.rate, rateLo, rateHi);
            (mesh.material as THREE.MeshBasicMaterial).color.copy(scratch);
          }
        }
        placeDots(maxDots, data.maxTheta);
        placeDots(minDots, data.minTheta);
        for (const mark of highlights) mark.visible = false;
      },
      setReceptorsVisible: (visible) => {
        receptorRoot.visible = visible;
      },
      setHighlightedReceptor: applyHighlight,
      setReceptorLabels: paintReceptorLabels,
    };
    sceneApiRef.current.applyRiskData(riskDataRef.current);

    /* ================= 自适应容器尺寸 ================= */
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

    /* ================= 动画循环 ================= */
    const clock = new THREE.Clock();
    let omega = 0;
    let yawAngle = 0;
    let blink = 0;
    const animate = () => {
      if (disposed) return;
      frameId = requestAnimationFrame(animate);
      const dt = Math.min(clock.getDelta(), 0.05);
      const current = controlRef.current;
      if (current.mode === "freeze") {
        // 定格模式：姿态由角度滑块唯一决定，风速/暂停不参与。
        rotor.rotation.z = THREE.MathUtils.degToRad(current.theta);
        omega = 0;
      } else {
        // 扫描时放慢转速（0.45 rad/s ≈ 26°/s），便于观察颜色随姿态变化。
        const target = current.paused ? 0 : current.speed * 0.45;
        omega += (target - omega) * Math.min(dt * 1.5, 1);
        rotor.rotation.z += omega * dt;
      }
      const phi = ((THREE.MathUtils.radToDeg(rotor.rotation.z) % 360) + 360) % 360;
      const baseTheta = phi % PERIOD;
      const data = riskDataRef.current;
      const hit = data.points.length ? nearestPoint(data.points, baseTheta) : null;
      if (hit) {
        riskColorInto(scratch, hit.rate, rateLo, rateHi);
        bladeMat.color.copy(scratch);
      } else {
        bladeMat.color.set(0xffffff);
      }
      // 只切换预建高亮扇区的可见性，不重建几何。
      const activeMark = Math.min(2, Math.floor(phi / PERIOD)) * BIN_COUNT +
        Math.min(BIN_COUNT - 1, Math.floor(baseTheta / BIN_DEG));
      for (let i = 0; i < highlights.length; i++) highlights[i].visible = Boolean(hit) && i === activeMark;

      // 扫描模式下直接更新 mini 曲线游标与实时读数，避免每帧 setState 触发重渲染。
      if (current.mode === "scan") {
        const x = thetaToX(baseTheta);
        const cursor = cursorLineRef.current;
        if (cursor) {
          cursor.setAttribute("x1", String(x));
          cursor.setAttribute("x2", String(x));
        }
        if (liveThetaRef.current) liveThetaRef.current.textContent = `${Math.round(baseTheta)}°`;
        if (liveRateRef.current) {
          liveRateRef.current.textContent = hit
            ? `${hit.rate.toFixed(6)}（${formatPct(hit.rate)}）`
            : "-";
        }
      }

      yawAngle += dt * 0.03;
      yaw.rotation.y = Math.sin(yawAngle) * 0.25;
      blink += dt;
      beaconMat.emissiveIntensity = Math.sin(blink * 4) > 0.6 ? 3.0 : 0.4;
      // 海浪只推进时间（顶点位移在 GPU 完成），reduced-motion 下保持静止。
      if (!reducedMotion) {
        oceanUniforms.time.value += dt * 0.9;
        if (foam) {
          const breathe = 1 + Math.sin(oceanUniforms.time.value * 0.9) * 0.03;
          foam.scale.set(breathe, 1, breathe);
        }
      }
      for (const cloud of clouds) {
        cloud.position.x += cloud.userData.speed * dt * 2.5;
        if (cloud.position.x > 280 * s) cloud.position.x = -280 * s;
      }
      controls?.update();
      renderer.render(scene, camera);
    };
    animate();

    // Tab 切换后布局才定型，下一帧再 resize 一次，确保画布填满容器。
    const layoutFrame = requestAnimationFrame(resize);

    return () => {
      disposed = true;
      sceneApiRef.current = null;
      cancelAnimationFrame(frameId);
      cancelAnimationFrame(layoutFrame);
      resizeObserver?.disconnect();
      controls?.dispose();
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
      labelEntries.forEach((entry) => entry.texture.dispose());
      foamTexture?.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      if (renderer.domElement.parentNode === container) {
        container.removeChild(renderer.domElement);
      }
    };
  }, [towerH, bladeLen, receptorSpotsMeta]);

  // 风险数据可能在 Tab 打开后才随 resultsQuery 返回；只更新颜色/点位，不重建场景。
  useEffect(() => {
    riskDataRef.current = riskData;
    sceneApiRef.current?.applyRiskData(riskData);
  }, [riskData]);

  // 接闪器开关 / 叶片高亮 / 语言标签：直接更新已建场景。
  useEffect(() => {
    showReceptorsRef.current = showReceptors;
    sceneApiRef.current?.setReceptorsVisible(showReceptors);
  }, [showReceptors]);

  useEffect(() => {
    activeReceptorRef.current = activeReceptor;
    sceneApiRef.current?.setHighlightedReceptor(
      activeReceptor?.blade ?? null,
      activeReceptor?.index ?? null,
    );
  }, [activeReceptor]);

  useEffect(() => {
    receptorLabelsRef.current = receptorLabels;
    sceneApiRef.current?.setReceptorLabels(receptorLabels);
  }, [receptorLabels]);

  // 定格模式下由 React 渲染游标与读数；扫描模式由动画循环直接写 DOM。
  useEffect(() => {
    if (mode !== "freeze") return;
    const x = display.xFor(theta);
    const cursor = cursorLineRef.current;
    if (cursor) {
      cursor.setAttribute("x1", String(x));
      cursor.setAttribute("x2", String(x));
    }
    if (liveThetaRef.current) liveThetaRef.current.textContent = `${Math.round(theta)}°`;
    if (liveRateRef.current) {
      liveRateRef.current.textContent = currentHit
        ? `${currentHit.rate.toFixed(6)}（${formatPct(currentHit.rate)}）`
        : "-";
    }
  }, [mode, theta, currentHit, display]);

  const jumpTo = (kind: "max" | "min") => {
    const data = riskDataRef.current;
    const value = kind === "max" ? data.maxTheta : data.minTheta;
    if (value == null || !Number.isFinite(value)) return;
    const next = normalizeTheta(value);
    controlRef.current.mode = "freeze";
    controlRef.current.theta = next;
    setMode("freeze");
    setTheta(next);
  };

  const minThetaText = minTheta != null ? `${normalizeTheta(minTheta)}°` : "-";
  const maxThetaText = maxTheta != null ? `${normalizeTheta(maxTheta)}°` : "-";

  return (
    <div className="wind-turbine-3d-preview">
      <div className="wind-turbine-3d-stage" ref={containerRef} />
      <div className="wind-turbine-3d-tip">
        <strong>{t("风力发电机")}</strong>
        <br />
        {t("左键拖拽旋转 · 滚轮缩放 · 右键平移")}
        <br />
        {t("轮毂玫瑰环按 120° 对称，展示各姿态风险")}
      </div>
      <div className="wind-turbine-3d-panel">
        <div className="wind-turbine-3d-panel-title">{t("雷击风险预览")}</div>
        <Segmented
          block
          size="small"
          value={mode}
          options={[
            { label: t("定格模式"), value: "freeze" },
            { label: t("扫描模式"), value: "scan" },
          ]}
          onChange={(value) => {
            const next = value as Mode;
            controlRef.current.mode = next;
            setMode(next);
          }}
        />
        {mode === "freeze" ? (
          <>
            <Tooltip title={t("θ 落在两个计算档之间时定格到最近档，不代表中间角度有真实计算结果")}>
              <div className="wind-turbine-3d-panel-row">
                <span>{t("旋转角 θ")}：</span>
                <Slider
                  min={0}
                  max={PERIOD}
                  step={1}
                  value={theta}
                  onChange={(value) => {
                    controlRef.current.theta = value;
                    setTheta(value);
                  }}
                />
              </div>
            </Tooltip>
          </>
        ) : (
          <Tooltip title={t("仅影响视觉转动速度，与雷击风险无关")}>
            <div className="wind-turbine-3d-panel-row">
              <span>{t("风速（仅转动速度）")}：</span>
              <Slider
                min={0}
                max={3}
                step={0.1}
                value={speed}
                onChange={(value) => {
                  controlRef.current.speed = value;
                  setSpeed(value);
                }}
              />
              <span className="wind-turbine-3d-speed-value">{speed.toFixed(1)}×</span>
            </div>
          </Tooltip>
        )}
        {mode === "scan" ? (
          <Checkbox
            checked={paused}
            onChange={(event) => {
              controlRef.current.paused = event.target.checked;
              setPaused(event.target.checked);
            }}
          >
            {t("暂停转动")}
          </Checkbox>
        ) : null}
        <div className="wind-turbine-3d-pshield">
          P_shield = <span ref={liveRateRef}>-</span>
        </div>
        <div className="wind-turbine-3d-jump-row">
          <Button size="small" disabled={!display.hasData} onClick={() => jumpTo("max")}>
            {t("跳到最大风险角")}
          </Button>
          <Button size="small" disabled={!display.hasData} onClick={() => jumpTo("min")}>
            {t("跳到最小风险角")}
          </Button>
        </div>
        <div className="wind-turbine-3d-receptor-panel">
          <Checkbox
            checked={showReceptors}
            onChange={(event) => {
              setShowReceptors(event.target.checked);
              if (!event.target.checked) setActiveReceptor(null);
            }}
          >
            {t("显示接闪器")}
          </Checkbox>
          {showReceptors ? (
            <>
              <div className="wind-turbine-3d-receptor-title">
                <span>
                  {t("接闪器（{n} 处）").replace("{n}", String(receptorSpotsMeta.length * 3))}
                </span>
                <Tooltip title={t("点选高亮对应叶片")}>
                  <span className="wind-turbine-3d-receptor-hint">?</span>
                </Tooltip>
              </div>
              <div className="wind-turbine-3d-receptor-legend">
                {receptorSpotsMeta.flatMap((spot, spotIndex) =>
                  BLADE_PHASES.map((phase, blade) => {
                    const active =
                      activeReceptor?.blade === blade && activeReceptor.index === spotIndex;
                    const label =
                      spot.label === "tip"
                        ? t("叶尖接闪器")
                        : spot.label === "blade"
                          ? t("叶片接闪器")
                          : t("接闪器 {n}").replace("{n}", String(spot.labelIndex));
                    return (
                      <button
                        type="button"
                        key={`${spotIndex}-${blade}`}
                        className={`wind-turbine-3d-receptor-chip${active ? " active" : ""}`}
                        onClick={() =>
                          setActiveReceptor((prev) =>
                            prev && prev.blade === blade && prev.index === spotIndex
                              ? null
                              : { blade, index: spotIndex },
                          )
                        }
                      >
                        <span className="wind-turbine-3d-receptor-dot" />
                        {label} {phase}
                      </button>
                    );
                  }),
                )}
              </div>
            </>
          ) : null}
        </div>
      </div>
      <div className="wind-turbine-3d-info">
        <div className="wind-turbine-3d-panel-title">{t("失效率–旋转角")}</div>
        {display.hasData ? (
          <>
            <svg
              className="wind-turbine-3d-mini-curve"
              width="100%"
              height={CURVE_H}
              viewBox={`0 0 ${CURVE_W} ${CURVE_H}`}
              role="img"
              aria-label={t("失效率–旋转角曲线")}
            >
              <line
                x1={CURVE_PAD_L}
                y1={CURVE_H - CURVE_PAD_B}
                x2={CURVE_W - CURVE_PAD_R}
                y2={CURVE_H - CURVE_PAD_B}
                stroke="rgba(255,255,255,0.35)"
                strokeWidth={1}
              />
              <path d={display.path} fill="none" stroke="#38bdf8" strokeWidth={2} />
              <line
                ref={cursorLineRef}
                x1={display.xFor(theta)}
                y1={CURVE_PAD_T}
                x2={display.xFor(theta)}
                y2={CURVE_H - CURVE_PAD_B}
                stroke="#ffffff"
                strokeWidth={1.5}
                strokeDasharray="3 2"
              />
              <circle cx={display.minX} cy={display.minY} r={3.5} fill="#22c55e" />
              <circle cx={display.maxX} cy={display.maxY} r={3.5} fill="#ef4444" />
            </svg>
            <div className="wind-turbine-3d-metric-row">
              <span>{t("当前 θ")}</span>
              <span ref={liveThetaRef}>-</span>
            </div>
            <div className="wind-turbine-3d-metric-row">
              <span>{t("最小失效率")}</span>
              <span>
                {formatPct(minRate)} · {minThetaText}
              </span>
            </div>
            <div className="wind-turbine-3d-metric-row">
              <span>{t("最大失效率")}</span>
              <span>
                {formatPct(maxRate)} · {maxThetaText}
              </span>
            </div>
            <div className="wind-turbine-3d-legend-title">{t("风险色阶（失效率）")}</div>
            <div className="wind-turbine-3d-legend-bar" />
            <div className="wind-turbine-3d-legend-labels">
              <span>{formatPct(display.lo)}</span>
              <span>{formatPct(display.hi)}</span>
            </div>
            <div className="wind-turbine-3d-note">{t("按最近计算档定格；颜色与数值双通道表达")}</div>
          </>
        ) : (
          <div className="wind-turbine-3d-empty">{t("暂无风险数据，计算完成后展示")}</div>
        )}
      </div>
      {initFailed ? (
        <div className="wind-turbine-3d-error">{t("当前浏览器无法初始化 3D 预览，请检查 WebGL 是否可用。")}</div>
      ) : null}
    </div>
  );
}

export default WindTurbine3DPreview;
