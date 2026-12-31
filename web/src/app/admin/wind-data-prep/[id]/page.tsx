"use client";

import { useParams } from "next/navigation";

import { WindDetailRouteShell } from "@/components/wind-detail-route-shell";
import { WindDataPrepDetailView } from "@/components/wind-data-prep-detail-view";
import { useI18n } from "@/lib/i18n";
import type { WindDataPrepBatchDetail } from "@/types/wind-data-prep";

export default function WindDataPrepDetailPage() {
  const params = useParams();
  const batchId = String(params?.id ?? "");
  const { t } = useI18n();
  return (
    <WindDetailRouteShell<WindDataPrepBatchDetail>
      listHref="/admin/wind-data-prep"
      listTitle={t("数据导入")}
      recordId={batchId}
      detailQueryKey={["wind-data-prep-detail", batchId]}
      detailApiPath={`/api/v1/wind-data-prep/${batchId}`}
      primaryActionLabel={t("导入")}
    >
      <WindDataPrepDetailView batchId={batchId} />
    </WindDetailRouteShell>
  );
}
