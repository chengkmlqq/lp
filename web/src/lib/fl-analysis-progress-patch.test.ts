import assert from "node:assert/strict";
import test from "node:test";

import {
  applyTowerDoneProgressPatch,
  patchFlJobProgressInListCaches,
} from "../components/fl-analysis/job-progress-patch.ts";
import { runningProgressPercent } from "../components/fl-analysis/types.ts";

type JobLike = {
  id: string;
  result_tower_count: number;
  total_tower_count: number;
  fractional_progress: number;
};

function percent(job: JobLike): number {
  return runningProgressPercent(job as unknown as Parameters<typeof runningProgressPercent>[0]);
}

function makeJob(overrides: Partial<JobLike> = {}): JobLike {
  return {
    id: "job-1",
    result_tower_count: 0,
    total_tower_count: 5,
    fractional_progress: 0,
    ...overrides,
  };
}

test("LP-299: tower_done 用真实已完成塔数，不再用 processed/total 冒充塔内进度", () => {
  const item = makeJob({ total_tower_count: 5 });
  const next = applyTowerDoneProgressPatch(item, {
    processed: 3,
    total: 5,
    fractional_progress: 0,
  });
  assert.equal(next.result_tower_count, 3);
  assert.equal(next.fractional_progress, 0);
  assert.equal(percent(next), 60);
});

test("LP-299: 缺少 fractional_progress 的旧事件不会把塔内进度补成 processed/total", () => {
  const item = makeJob({ total_tower_count: 4 });
  const next = applyTowerDoneProgressPatch(item, { processed: 2, total: 4 });
  assert.equal(next.result_tower_count, 2);
  assert.equal(next.fractional_progress, 0);
  assert.equal(percent(next), 50);
});

test("LP-299: 并行乱序事件不回退进度（后到的旧 processed 被忽略）", () => {
  const first = applyTowerDoneProgressPatch(makeJob(), {
    processed: 2,
    total: 5,
    fractional_progress: 0,
  });
  const stale = applyTowerDoneProgressPatch(first, {
    processed: 1,
    total: 5,
    fractional_progress: 0,
  });
  assert.equal(stale.result_tower_count, 2);
  assert.equal(percent(stale), percent(first));
});

test("LP-299: 整塔完成时 completed 已含该塔，fractional 必须归 0 不重复计入", () => {
  const item = makeJob({ result_tower_count: 4, total_tower_count: 5, fractional_progress: 0.6 });
  const next = applyTowerDoneProgressPatch(item, {
    processed: 5,
    total: 5,
    fractional_progress: 0.8,
  });
  assert.equal(next.result_tower_count, 5);
  assert.equal(next.fractional_progress, 0);
  assert.equal(percent(next), 99);
});

test("LP-299: 未完成塔的 fractional 仍按 (completed + fractional) / total 生效", () => {
  const item = makeJob({ result_tower_count: 1, total_tower_count: 4, fractional_progress: 0 });
  const next = applyTowerDoneProgressPatch(item, {
    processed: 2,
    total: 4,
    fractional_progress: 0.5,
  });
  assert.equal(next.result_tower_count, 2);
  assert.equal(next.fractional_progress, 0.5);
  assert.equal(percent(next), 63);
});

test("LP-299: 列表缓存 patch 只改目标任务，查询后不回退", () => {
  const caches = new Map<string, { items: JobLike[]; total: number }>();
  const key = "/api/v1/fl-analysis/jobs?limit=10";
  caches.set(key, {
    items: [makeJob({ id: "job-1" }), { id: "job-2", result_tower_count: 1, total_tower_count: 5, fractional_progress: 0 }],
    total: 2,
  });
  const queryClient = {
    setQueriesData: (
      filters: { predicate: (query: { queryKey: unknown[] }) => boolean },
      updater: (previous: { items: JobLike[]; total: number } | undefined) => unknown,
    ) => {
      for (const [queryKey, value] of caches.entries()) {
        if (filters.predicate({ queryKey: [queryKey] })) {
          caches.set(queryKey, updater(value) as { items: JobLike[]; total: number });
        }
      }
    },
  };
  const asClient = queryClient as unknown as Parameters<typeof patchFlJobProgressInListCaches>[0];

  patchFlJobProgressInListCaches(asClient, "job-1", { processed: 2, total: 5, fractional_progress: 0 });
  // 过期乱序事件不应把进度拉回
  patchFlJobProgressInListCaches(asClient, "job-1", { processed: 1, total: 5, fractional_progress: 0 });
  const data = caches.get(key)!;
  assert.equal(data.items[0].result_tower_count, 2);
  assert.equal(percent(data.items[0]), 40);
  // 其他任务不受影响
  assert.equal(data.items[1].result_tower_count, 1);

  // 模拟点击查询重新拉取后端列表（后端同一口径：已完成数 + fractional 0）
  const requery = {
    items: [{ ...data.items[0], result_tower_count: 2, fractional_progress: 0 }, data.items[1]],
    total: 2,
  };
  assert.equal(percent(requery.items[0]), percent(data.items[0]));
});
