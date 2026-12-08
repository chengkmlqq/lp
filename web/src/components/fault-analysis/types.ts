import type { ReactNode } from "react";

export interface FaultAnalysis {
  id: string;
  title: string;
  description: string;
  status: "pending" | "processing" | "completed" | "failed";
  line_name: string;
  fault_time: string;
  fault_phase: string;
  reclosure_status: string;
  progress: number;
  task_id?: string | null;
  created_at: string;
  updated_at: string;
  created_by?: string;
}

/** 故障分析临时上传文件条目（LP-369：选择文件后先传到临时目录，提交时携带 temp_file_id）。 */
export interface FaultAnalysisTempFile {
  uid: string;
  name: string;
  status: "uploading" | "done" | "error";
  percent: number;
  temp_file_id?: string;
  error?: string;
  preview?: import("./file-prevalidation").ValidationResult;
  previewing?: boolean;
  pdfExtracting?: boolean;
  pdfExtractResponse?: {
    ok: boolean;
    extracted: Record<string, unknown>;
    missing: string[];
    ocr_used: boolean;
    raw_text_preview?: string;
  } | null;
  pdfExtractError?: string | null;
}
/** 故障分析详情动态选项卡项（LP-275：多开详情 Tab 支持） */
export interface DetailTabItem {
  key: string;
  label: ReactNode;
  closable: boolean;
  children: ReactNode;
}

export interface FaultAnalysisDetail extends FaultAnalysis {
  line_id: string;
  analysis_type: string;
  parameters?: Record<string, unknown>;
  results?: Record<string, unknown>;
}

export interface CreateFaultAnalysisFormValues {
  title?: string;
  description?: string;
  line_id: string;
  analysis_type?: string;
  parameters?: Record<string, unknown>;
  // 故障信息
  station_name?: string;
  fault_time?: string;
  fault_line_name?: string;
  fault_phase?: string;
  fault_duration?: number;
  reclosure_status?: string;
  fault_voltage?: number;
  fault_current?: number;
  max_zero_current?: number;
  zero_compensation?: number;
  fault_resistance?: number;
  line_length?: number;
  line_angle?: number;
  line_impedance?: number;
  lightning_current?: string;
  lightning_longitude?: number;
  lightning_latitude?: number;
  wave_distance?: number;
  traveling_wave_distance?: number;
  optical_position?: string;
  optical_device_location?: string;
  // 临时文件上传（LP-369：选择文件后立即上传到临时目录，携带 temp_file_id）
  wave_data_file?: FaultAnalysisTempFile[];
  lightning_data_file?: FaultAnalysisTempFile[];
  // TODO: 后端接口兼容，表单已移除该字段，待后端清理后删除
  ledger_data_file?: FaultAnalysisTempFile[];
  traveling_wave_file?: FaultAnalysisTempFile[];
  optical_data_file?: FaultAnalysisTempFile[];
}

/** 重合闸情况枚举 → 中文展示文案（与判别报告/后端 reclosing_labels 一致） */
export const RECLOSURE_LABELS: Record<string, string> = {
  success: "成功",
  failed: "失败",
  not_applicable: "不适用",
};

/** 重合闸是状态值：成功绿 / 失败红 / 不适用灰，未知值保持中性灰避免误读。 */
export const RECLOSURE_TAG_COLORS: Record<string, string> = {
  success: "green",
  failed: "red",
  not_applicable: "default",
};
