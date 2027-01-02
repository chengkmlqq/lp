const TASK_NAME_LABELS: Record<string, string> = {
  "app.tasks.atp_asset_tasks.analyze_atp_asset_job": "ATP 模型形态识别",
  "app.tasks.atp_asset_tasks.process_release_archive_upload": "ATP 版本归档处理",
  "app.tasks.elevation_tasks.analyze_elevation_file_record_job": "高程文件记录分析",
  "app.tasks.elevation_tasks.apply_elevation_for_line_job": "线路高程回填",
  "app.tasks.fl_analysis_tasks.execute_fl_analysis_job": "防雷分析计算",
  "app.tasks.fl_analysis_tasks.reconcile_stale_fl_analysis_jobs": "防雷僵死任务对账",
  "app.tasks.fl_test_set_tasks.dispatch_fl_test_set_run": "测试集任务派发",
  "app.tasks.fault_diagnosis_tasks.run_fault_diagnosis_task": "故障综合判别",
  "app.tasks.lightning_tasks.cleanup_lightning_temp_files": "雷电流临时文件清理",
  "app.tasks.lightning_tasks.import_lightning_distribution_job": "地闪分布数据导入",
  "app.tasks.lightning_tasks.prepare_line_lightning_current_job": "雷电流回填任务",
  "app.tasks.lightning_tasks.import_lightning_amplitude_job": "雷电流幅值数据导入",
  "app.tasks.lightning_tasks.render_lp_density_job": "LP 分区密度图绘制",
  "app.tasks.log_cleanup_tasks.cleanup_expired_task_logs": "过期任务日志清理",
  "app.tasks.platform_data_tasks.export_platform_data_job": "基础数据包导出",
  "app.tasks.platform_data_tasks.import_platform_data_job": "基础数据包导入",
  "app.tasks.platform_data_tasks.reset_platform_data_job": "基础数据包清空",
  "app.tasks.scheduled_task_tasks.dispatch_due_scheduled_tasks": "到期定时任务派发",
  "app.tasks.scheduled_task_tasks.execute_scheduled_task_job": "定时任务执行",
  "app.tasks.sync_matlab_engine_task.sync_matlab_engine": "同步 MATLAB 引擎（单模块兼容）",
  "app.tasks.sync_matlab_engine_task.sync_matlab_engine_module": "同步 MATLAB 引擎到 Worker",
  "app.tasks.worker_registry_tasks.sweep_worker_registry_offline": "执行节点离线巡检",
  "app.tasks.worker_registry_tasks.flush_task_log_buffers": "任务日志缓冲落库",
  "app.tasks.wind_lightning_density_tasks.run_wind_lightning_density_job": "风电场地闪密度统计",
  "app.tasks.wind_data_prep_tasks.run_wind_data_prep_job": "数据导入",
  "app.tasks.wind_farm_calc_tasks.run_wind_farm_calc": "风电场计算",
  "app.tasks.wind_turbine_calc_tasks.run_wind_turbine_calc": "单风机计算",
};

export function getTaskDisplayName(taskName: string | null | undefined, t: (s: string) => string): string {
  const normalized = (taskName || "").trim();
  if (!normalized) {
    return "-";
  }
  const label = TASK_NAME_LABELS[normalized];
  if (!label) {
    if (normalized.startsWith("app.tasks.")) {
      return t("未识别任务");
    }
    return normalized;
  }
  return t(label);
}
