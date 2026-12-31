/** UI 规范 §1.1 状态色语义：用于点状指示器（6px 圆点 + 3px 光晕 + 文字）。 */
export type AdminStatusTone = "success" | "running" | "warning" | "error" | "neutral";

/** 将既有 AntD Tag 色值映射到点状指示器语义色，避免重复维护状态映射表。 */
export function toneFromTagColor(color: string | null | undefined): AdminStatusTone {
  switch (color) {
    case "green":
    case "success":
      return "success";
    case "processing":
    case "blue":
    case "geekblue":
    case "purple":
      return "running";
    case "gold":
    case "orange":
    case "warning":
      return "warning";
    case "red":
    case "error":
    case "volcano":
      return "error";
    default:
      return "neutral";
  }
}
