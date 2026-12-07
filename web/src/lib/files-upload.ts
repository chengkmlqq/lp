export type FilesUploadGate = {
  /** 当前账号是否具备文件管理权限（无权限时按钮不渲染）。 */
  canManage: boolean;
  /** 是否已有上传任务在途（按钮文案会显示「上传中...」）。 */
  uploadPending: boolean;
  /** 当前目录所属存储挂载编码，空值表示挂载尚未就绪。 */
  mountCode: string | null | undefined;
  /** 目录列表首次加载中。 */
  listLoading: boolean;
  /** 目录列表加载失败。 */
  listFailed: boolean;
};

/**
 * 计算文件管理页「上传文件」按钮的禁用原因。
 *
 * 返回值是 i18n 的中文原文 key，`null` 表示按钮应可用或原因已由按钮文案
 * 自身说明（无权限不渲染、上传中显示「上传中...」）。
 *
 * LP-195：按钮此前只按 `!activeMountCode` 置灰且没有任何说明，用户无法判断
 * 是权限、加载中还是存储不可用；这里把每种禁用原因显式区分出来，供提示文案使用。
 */
export function resolveFilesUploadDisabledReason(gate: FilesUploadGate): string | null {
  if (!gate.canManage) {
    return null;
  }
  if (gate.uploadPending) {
    return null;
  }
  if (gate.mountCode?.trim()) {
    return null;
  }
  if (gate.listLoading) {
    return "正在加载目录信息，暂不可上传";
  }
  if (gate.listFailed) {
    return "目录加载失败，暂不可上传，请刷新重试";
  }
  return "当前目录没有可用的存储挂载，暂不可上传";
}
