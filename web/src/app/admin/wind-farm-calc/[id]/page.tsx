"use client";

import { useParams } from "next/navigation";

import { useAuth } from "@/components/auth-provider";
import { WindDetailRouteShell } from "@/components/wind-detail-route-shell";
import { WindFarmCalcDetailView } from "@/components/wind-farm-calc-detail-view";
import { useI18n } from "@/lib/i18n";
import type { WindFarmCalcJobDetail } from "@/types/wind-farm-calc";

export default function WindFarmCalcDetailPage() {
  const params = useParams();
  const jobId = String(params?.id ?? "");
  const { t } = useI18n();
  const { hasPermission } = useAuth();
  const canManage = hasPermission("wind_farm_calc.manage");
  return (
    <WindDetailRouteShell<WindFarmCalcJobDetail>
      listHref="/admin/wind-farm-calc"
      listTitle={t("风电场计算")}
      recordId={jobId}
      detailQueryKey={["wind-farm-calc", "detail", jobId]}
      detailApiPath={`/api/v1/wind-farm-calc/${jobId}`}
      primaryActionLabel={canManage ? t("新建计算") : undefined}
    >
      <WindFarmCalcDetailView jobId={jobId} />
    </WindDetailRouteShell>
  );
}
