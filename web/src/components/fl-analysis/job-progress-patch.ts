import type { QueryClient } from "@tanstack/react-query";

import type { FlAnalysisJobListResponse } from "@/types/auth";

/** 列表进度字段的最小集合（列表/卡片/详情共用） */
export type TowerDoneProgressFields = {
  result_tower_count: number;
  total_tower_count: number;
  fractional_progress: number;
};

/**
 * 按 tower_done 事件 payload 计算目标任务的下一份进度字段（LP-299）。
 *
 * 进度口径与 types.runningProgressPercent 完全一致：
 *   percent = (result_tower_count + fractional_progress) / total_tower_count
 *
 * 事件 payload 由后端 fl_analysis_service.build_tower_done_event_payload 生成：
 * { processed, total, fractional_progress, ... }
 * - processed：结果落库后的真实已完成塔数（不是塔序号 idx），直接作为 result_tower_count；
 * - fractional_progress：仅表示尚未完成的塔内部进度，整塔完成事件中为 0，
 *   绝不能再拿 processed / total 冒充（旧实现如此，导致补丁后进度虚高、点查询回退）；
 * - 进度单调：乱序或过期事件（next < current）直接忽略，不让进度回退。
 */
export function applyTowerDoneProgressPatch<T extends TowerDoneProgressFields>(
  item: T,
  payload: Record<string, unknown>,
): T {
  const processedRaw = typeof payload.processed === "number" ? payload.processed : null;
  if (processedRaw === null || !Number.isFinite(processedRaw)) {
    return item;
  }
  const totalRaw = typeof payload.total === "number" ? payload.total : item.total_tower_count;
  const total = Number.isFinite(totalRaw) && totalRaw > 0
    ? Math.floor(totalRaw)
    : item.total_tower_count;
  if (total <= 0) {
    return item;
  }
  const completed = Math.max(0, Math.min(total, Math.floor(processedRaw)));
  const fractionalRaw = typeof payload.fractional_progress === "number"
    ? payload.fractional_progress
    : 0;
  // 整塔完成事件：completed 已包含该塔，fractional 必须归 0，避免重复计入。
  const fractional = completed >= total
    ? 0
    : Math.max(0, Math.min(1, Number.isFinite(fractionalRaw) ? fractionalRaw : 0));

  const prevCompleted = Math.max(0, Math.floor(item.result_tower_count || 0));
  const prevFractional = Math.max(0, Math.min(1, item.fractional_progress || 0));
  // 事件乱序/过期时不让进度倒退：仅当新有效进度不小于旧有效进度才应用。
  if (completed + fractional < prevCompleted + prevFractional) {
    return item;
  }
  if (
    completed === item.result_tower_count
    && total === item.total_tower_count
    && fractional === item.fractional_progress
  ) {
    return item;
  }
  return {
    ...item,
    result_tower_count: completed,
    total_tower_count: total,
    fractional_progress: fractional,
  };
}

/**
 * tower_done（每塔一次的高频事件）：就地 patch 所有防雷任务列表缓存中目标任务的
 * 进度字段，避免整表重取与 loading 遮罩闪烁。
 */
export function patchFlJobProgressInListCaches(
  queryClient: QueryClient,
  jobId: string,
  payload: Record<string, unknown>,
): void {
  if (!jobId) {
    return;
  }
  queryClient.setQueriesData<FlAnalysisJobListResponse>(
    {
      predicate: (query) =>
        Array.isArray(query.queryKey)
        && typeof query.queryKey[0] === "string"
        && (query.queryKey[0] === "/api/v1/fl-analysis/jobs" || query.queryKey[0].startsWith("/api/v1/fl-analysis/jobs?")),
    },
    (previous) => {
      if (!previous?.items) {
        return previous;
      }
      let touched = false;
      const items = previous.items.map((item) => {
        if (item.id !== jobId) {
          return item;
        }
        const next = applyTowerDoneProgressPatch(item, payload);
        if (next !== item) {
          touched = true;
        }
        return next;
      });
      return touched ? { ...previous, items } : previous;
    },
  );
}
