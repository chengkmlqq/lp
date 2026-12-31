"use client";

import { useParams } from "next/navigation";

import { useAuth } from "@/components/auth-provider";
import { WindDetailRouteShell } from "@/components/wind-detail-route-shell";
import { WindTurbineCalcDetailView } from "@/components/wind-turbine-calc-detail-view";
import { useI18n } from "@/lib/i18n";
import type { WindTurbineCalcJobDetail } from "@/types/wind-turbine-calc";

export default function WindTurbineCalcDetailPage() {
  const params = useParams<{ id: string }>();
  const jobId = params.id;
  const { t } = useI18n();
  const { hasPermission } = useAuth();
  const canManage = hasPermission("wind_turbine_calc.manage");
  return (
    <WindDetailRouteShell<WindTurbineCalcJobDetail>
      listHref="/admin/wind-turbine-calc"
      listTitle={t("单风机计算")}
      recordId={jobId}
      detailQueryKey={["wind-turbine-calc", "detail", jobId]}
      detailApiPath={`/api/v1/wind-turbine-calc/${jobId}`}
      primaryActionLabel={canManage ? t("新建计算") : undefined}
    >
      <WindTurbineCalcDetailView jobId={jobId} />
    </WindDetailRouteShell>
  );
}
