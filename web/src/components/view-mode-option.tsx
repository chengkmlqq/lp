"use client";

import type { ReactNode } from "react";
import { LpToolIcon } from "@/lib/lp-tool-icons";
import type { LpToolIconName } from "@/lib/lp-tool-icons";

/**
 * 视图切换 / 卡片字段图标 + 文案组合。
 * 用于 Segmented options 的 label（AntD 支持 ReactNode），以及卡片字段行。
 */
export function vmOptIcon(icon: LpToolIconName, label: ReactNode) {
  return (
    <span className="vm-opt-label">
      <LpToolIcon name={icon} size={14} />
      <span className="vm-opt-label-text">{label}</span>
    </span>
  );
}
