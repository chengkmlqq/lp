import { LpToolIcon } from "@/lib/lp-tool-icons";

import { Badge, Button, Dropdown, Progress, Space, Tag, Tooltip, Typography, type MenuProps } from "antd";
import { ClockCircleOutlined, CheckCircleOutlined, CloseCircleOutlined, DeploymentUnitOutlined } from "@ant-design/icons";
import dayjs from "dayjs";
import { useI18n } from "@/lib/i18n";
import { Card } from "@/components/ui-antd";
import { RECLOSURE_LABELS, RECLOSURE_TAG_COLORS } from "./types";
import type { FaultAnalysis } from "./types";

const { Text } = Typography;

function formatDateTime(value: string | null | undefined): string {
  if (!value) {
    return "-";
  }
  const parsed = dayjs(value);
  if (!parsed.isValid()) {
    return "-";
  }
  return parsed.format("YYYY-MM-DD HH:mm:ss");
}

interface AnalysisCardProps {
  analysis: FaultAnalysis;
  selected?: boolean;
  onView?: () => void;
  onDelete?: () => void;
  onLog?: () => void;
}

const statusConfig = {
  pending: { text: "待处理", icon: ClockCircleOutlined, color: "default" as const },
  processing: { text: "处理中", icon: ClockCircleOutlined, color: "processing" as const },
  completed: { text: "已完成", icon: CheckCircleOutlined, color: "success" as const },
  failed: { text: "失败", icon: CloseCircleOutlined, color: "error" as const },
};

export function AnalysisCard({ analysis, selected, onView, onDelete, onLog }: AnalysisCardProps) {
  const { t } = useI18n();
  const status = statusConfig[analysis.status];
  // 对齐雷电流幅值统计页：详情/分析日志平铺为两个图标按钮，其余操作收进 ⋯ 三点下拉
  const moreMenuItems: MenuProps["items"] = [
    ...(onDelete
      ? [
          {
            key: "delete",
            label: t("删除"),
            danger: true,
            onClick: (info) => {
              info.domEvent?.stopPropagation();
              onDelete();
            },
          },
        ]
      : []),
  ];

  return (
    <Card
      size="small"
      hoverable
      className={`admin-fault-analysis-card${selected ? " selected" : ""}`}
      onClick={onView}
    >
      <div className="flex flex-col">
        <div className="admin-fault-analysis-card-title flex items-center gap-2 px-4 py-3 border-b border-gray-200">
          <DeploymentUnitOutlined className="text-base text-gray-500" />
          <div className="flex flex-1 min-w-0 items-center justify-between gap-2">
            <div className="flex flex-1 min-w-0 flex-col">
              <Text strong className="truncate">{analysis.title}</Text>
            </div>
            <div className="flex flex-shrink-0 items-center gap-2">
              <Badge status={status.color} />
              <Text type="secondary" className="text-xs">{t(status.text)}</Text>
            </div>
          </div>
        </div>

        {/* 参数区去掉逐行图标：线路/时刻/故障项/重合闸四行各带图标且前两者相似，只会增加噪声；
            标签本身已能说明字段，仅对故障项与重合闸这类状态/枚举值做 Tag 色编码。 */}
        <div className="flex flex-col gap-2 px-4 py-3">
          <div className="flex items-center gap-2">
            <Text type="secondary" className="text-xs">{t("故障线路")}：{analysis.line_name || '-'}</Text>
          </div>

          <div className="flex items-center gap-2">
            <Text type="secondary" className="text-xs">{t("故障时刻")}：{formatDateTime(analysis.fault_time)}</Text>
          </div>

          <div className="flex items-center gap-2">
            <Text type="secondary" className="text-xs shrink-0">{t("故障项")}：</Text>
            {analysis.fault_phase ? (
              <Tag color="blue" className="m-0 text-xs">{analysis.fault_phase}</Tag>
            ) : (
              <Text type="secondary" className="text-xs">-</Text>
            )}
          </div>

          <div className="flex items-center gap-2">
            <Text type="secondary" className="text-xs shrink-0">{t("重合闸")}：</Text>
            {analysis.reclosure_status ? (
              <Tag
                color={RECLOSURE_TAG_COLORS[analysis.reclosure_status] ?? "default"}
                className="m-0 text-xs"
              >
                {t(RECLOSURE_LABELS[analysis.reclosure_status] ?? analysis.reclosure_status)}
              </Tag>
            ) : (
              <Text type="secondary" className="text-xs">-</Text>
            )}
          </div>
        </div>

        <div className="admin-fault-analysis-card-actions flex items-center justify-between px-4 py-2 border-t border-gray-200">
          {analysis.status === "processing" ? (
            <Progress percent={Math.round(analysis.progress)} size="small" className="flex-1 max-w-40" />
          ) : (
            <div />
          )}
          <Space size="small" className="shrink-0">
            <Tooltip title={t("详情")}>
              <Button
                type="text"
                size="small"
                aria-label={t("详情")}
                icon={<LpToolIcon name="eye" size={14} />}
                onClick={(event) => {
                  event.stopPropagation();
                  onView?.();
                }}
              />
            </Tooltip>
            {onLog ? (
              <Tooltip title={t("分析日志")}>
                <Button
                  type="text"
                  size="small"
                  aria-label={t("分析日志")}
                  icon={<LpToolIcon name="documents" size={14} />}
                  onClick={(event) => {
                    event.stopPropagation();
                    onLog();
                  }}
                />
              </Tooltip>
            ) : null}
            {moreMenuItems.length > 0 ? (
              <Dropdown menu={{ items: moreMenuItems }} trigger={["click"]}>
                <Tooltip title={t("更多")}>
                  <Button
                    type="text"
                    size="small"
                    aria-label={t("更多操作")}
                    icon={<LpToolIcon name="more" size={14} />}
                    onClick={(event) => event.stopPropagation()}
                  />
                </Tooltip>
              </Dropdown>
            ) : null}
          </Space>
        </div>
      </div>
    </Card>
  );
}
