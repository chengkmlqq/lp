"use client";

import { LpToolIcon } from "@/lib/lp-tool-icons";

import { useCallback, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { useQuery, type QueryKey } from "@tanstack/react-query";
import { Button, Space, Tooltip } from "antd";
import { ArrowLeftOutlined } from "@ant-design/icons";

import { useAuth } from "@/components/auth-provider";
import { ModoTabs } from "@/components/biz/modo-tabs";
import { isValidWindDetailId } from "@/components/wind-detail-layout";
import { useI18n } from "@/lib/i18n";
import { getJson } from "@/lib/api";

const LIST_TAB_KEY = "list";

type DetailRecord = {
  name?: string | null;
  batch_name?: string | null;
};

/**
 * 风电四个 [id] 动态详情路由共用的页面级外壳。
 * 复用列表页的 .modo-page-tabs 半透玻璃容器与「父页面名 + 当前记录名」页签，
 * 并在标题条右侧提供返回列表入口，避免直接访问详情路由时裸挂在页面背景上。
 */
export function WindDetailRouteShell<T extends DetailRecord>({
  listHref,
  listTitle,
  recordId,
  detailQueryKey,
  detailApiPath,
  primaryActionLabel,
  children,
}: {
  listHref: string;
  listTitle: string;
  recordId: string;
  detailQueryKey: QueryKey;
  detailApiPath: string;
  primaryActionLabel?: string;
  children: ReactNode;
}) {
  const router = useRouter();
  const { t } = useI18n();
  const { user } = useAuth();

  // 与详情视图共用同一 queryKey，不产生额外请求；仅用于取页面级页签的记录名称
  const detailQuery = useQuery<T>({
    queryKey: detailQueryKey,
    enabled: Boolean(user) && isValidWindDetailId(recordId),
    queryFn: () => getJson<T>(detailApiPath),
  });

  // LP-328：ID 非法或记录不存在时不要把路径参数直接当页签标题展示。
  const recordTitle =
    detailQuery.data?.name ||
    detailQuery.data?.batch_name ||
    (isValidWindDetailId(recordId) ? t("详情") : t("记录不存在或已被删除"));

  const backToList = useCallback(() => {
    router.push(listHref);
  }, [listHref, router]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ModoTabs
        type="editable-card"
        hideAdd
        activeKey={recordId}
        onEdit={(targetKey, action) => {
          if (action === "remove" && String(targetKey) === recordId) {
            backToList();
          }
        }}
        className="modo-page-tabs"
        tabBarExtraContent={
          <Space>
            {primaryActionLabel ? (
              <Button icon={<LpToolIcon name="plus" size={14} />} type="primary" onClick={backToList}>
                {primaryActionLabel}
              </Button>
            ) : null}
            <Button icon={<ArrowLeftOutlined />} onClick={backToList}>
              {t("返回列表")}
            </Button>
          </Space>
        }
        items={[
          {
            key: LIST_TAB_KEY,
            label: listTitle,
            closable: false,
            children: null,
          },
          {
            key: recordId,
            label: (
              <Tooltip title={recordTitle}>
                <span>{recordTitle.length > 14 ? `${recordTitle.slice(0, 14)}...` : recordTitle}</span>
              </Tooltip>
            ),
            closable: true,
            children,
          },
        ]}
      />
    </div>
  );
}
