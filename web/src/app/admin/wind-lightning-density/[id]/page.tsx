"use client";

import { useParams } from "next/navigation";

import { WindDetailRouteShell } from "@/components/wind-detail-route-shell";
import { WindLightningDensityDetailView } from "@/components/wind-lightning-density-detail-view";
import { useI18n } from "@/lib/i18n";
import type { WindLightningDensityBatchDetail } from "@/types/wind-lightning-density";

export default function WindLightningDensityDetailPage() {
  const params = useParams();
  const batchId = String(params?.id ?? "");
  const { t } = useI18n();
  return (
    <WindDetailRouteShell<WindLightningDensityBatchDetail>
      listHref="/admin/wind-lightning-density"
      listTitle={t("地闪密度统计")}
      recordId={batchId}
      detailQueryKey={["wind-lightning-density-detail", batchId]}
      detailApiPath={`/api/v1/wind-lightning-density/${batchId}`}
      primaryActionLabel={t("新建统计")}
    >
      <WindLightningDensityDetailView batchId={batchId} />
    </WindDetailRouteShell>
  );
}
