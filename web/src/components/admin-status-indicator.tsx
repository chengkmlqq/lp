import type { ReactNode } from "react";
import type { AdminStatusTone } from "@/lib/admin-status-tone";

type AdminStatusIndicatorProps = {
  tone?: AdminStatusTone;
  pulsing?: boolean;
  className?: string;
  children: ReactNode;
};

const TONE_CLASS: Record<AdminStatusTone, string> = {
  success: "admin-tpl-status-success",
  running: "admin-tpl-status-processing",
  warning: "admin-tpl-status-warning",
  error: "admin-tpl-status-error",
  neutral: "admin-tpl-status-default",
};

/** UI 规范 §5.1 状态列点状指示器：6px 圆点 + 3px 光晕 + 文字，复用全站 .admin-tpl-status 样式。 */
export function AdminStatusIndicator({
  tone = "neutral",
  pulsing = false,
  className,
  children,
}: AdminStatusIndicatorProps) {
  const classes = ["admin-tpl-status", TONE_CLASS[tone], pulsing ? "admin-tpl-status-pulsing" : "", className ?? ""]
    .filter(Boolean)
    .join(" ");
  return <span className={classes}>{children}</span>;
}
