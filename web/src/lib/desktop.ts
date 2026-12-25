/**
 * 桌面离线模式开关（构建期注入 NEXT_PUBLIC_DESKTOP_MODE=1）。
 *
 * 离线单机版：免登录（后端 /api/v1/auth/desktop-session 自动签发本地会话）、
 * 不连 WebSocket、后台外壳不依赖菜单接口，落地页固定为 ATP 模型管理。
 */
export const DESKTOP_MODE = process.env.NEXT_PUBLIC_DESKTOP_MODE === "1";

export const DESKTOP_LANDING_PATH = "/admin/atp-models";
