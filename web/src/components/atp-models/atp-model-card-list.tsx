import { AtpModelCard } from "./atp-model-card";
import type { AtpAssetSummary } from "@/types/auth";

interface AtpModelCardListProps {
  assets: AtpAssetSummary[];
  canManage: boolean;
  /** 电压等级已在树上下文中时传 false，卡片只显示组内差异字段（默认显示） */
  showVoltage?: boolean;
  deleteLoading: boolean;
  onView: (asset: AtpAssetSummary) => void;
  onEdit: (asset: AtpAssetSummary) => void;
  onDelete: (id: string) => void;
  onPublish: (id: string) => void;
  onUnpublish: (id: string) => void;
  publishBusy: boolean;
}

export function AtpModelCardList({ assets, canManage, showVoltage = true, deleteLoading, onView, onEdit, onDelete, onPublish, onUnpublish, publishBusy }: AtpModelCardListProps) {
  return (
    <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
      {assets.map((item) => (
        <AtpModelCard
          key={item.id}
          asset={item}
          canManage={canManage}
          showVoltage={showVoltage}
          deleteLoading={deleteLoading}
          onView={onView}
          onEdit={onEdit}
          onDelete={onDelete}
          onPublish={onPublish}
          onUnpublish={onUnpublish}
          publishBusy={publishBusy}
        />
      ))}
    </div>
  );
}
