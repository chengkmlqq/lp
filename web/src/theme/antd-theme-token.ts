import type { ThemeConfig } from "antd";

// MODO Design System Mapping - Reference Specification
// 迁移自 kb_compilation/web/src/theme/antd-theme-token.tsx（2026-10-30）
// lp 仅保留浅色主题，暗色分支已移除。

export const modoThemeToken: ThemeConfig = {
  token: {
    // 1. 品牌色 (Brand Colors)
    colorPrimary: "#3261CE", // --color-primary-6
    colorPrimaryHover: "#517ED8", // --color-primary-5
    colorPrimaryActive: "#2045AE", // --color-primary-7

    // 2. 功能色 (Functional Colors)
    colorSuccess: "#55BC8A", // --color-success-6
    colorWarning: "#F5A623", // --color-warning-6
    colorError: "#C3342F", // --color-danger-6
    colorInfo: "#3261CE", // --color-primary-6
    colorLink: "#3261CE", // --color-link-6
    colorLinkHover: "#517ED8", // --color-link-5

    // 1.5 高级感配色（2026-12-31）：蓝灰中性色阶 + hairline 分层，阴影只留 hover
    colorBgLayout: "#F5F7FA", // 页面底色压灰一档，与白卡拉开明度层次

    // 3. 字体与圆角 (Typography & Radius)
    fontFamily:
      "Inter, -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Hiragino Sans GB', 'noto sans', 'Microsoft YaHei', 'Helvetica Neue', Helvetica, Arial, sans-serif",
    fontSize: 13, // --font-size-base（正文基准，侧栏/卡片小号标签仍用 12）
    borderRadius: 8, // 高级感统一 8px 圆角（原 6）

    // Control Heights (Button Sizes)
    controlHeight: 28, // Default (Small - 28px)
    controlHeightSM: 24, // Small (Mini - 24px)
    controlHeightLG: 32, // Large (Medium - 32px)

    // 4. 背景与边框 (Background & Border)
    colorBgBase: "#FFFFFF", // --color-bg-1
    colorBorder: "#E7ECF3", // hairline 描边（蓝灰 5% 蓝倾向）
    colorText: "#1A2536", // 墨色正文（蓝灰族，替代纯黑感）
    colorTextSecondary: "#5B6B82", // 次级文字（对比度满足 WCAG AA）
    colorTextPlaceholder: "#93A1B5", // --color-text-4
    colorTextDisabled: "#93A1B5",

    // 5. 填充色对齐 (Fill Colors)
    colorFillAlter: "#F1F5FA", // Neutral-2
    colorFillTertiary: "#F1F5FA", // Override default for Filled variants (Select, Input, etc.)
    controlInteractiveSize: 12, // Global Interactive Size (Checkbox, Radio)

    // 6. 阴影系统 (Shadow System) —— hairline 优先，阴影仅作轻抬升
    boxShadow: "0 1px 2px 0 rgba(20, 33, 61, 0.05)", // Tier 1 - Low
    boxShadowSecondary: "0 2px 6px 0 rgba(20, 33, 61, 0.07)", // Tier 2 - Middle
    boxShadowTertiary: "0 4px 12px 0 rgba(20, 33, 61, 0.08)", // Tier 3 - High
  },
  components: {
    Button: {
      paddingContentHorizontal: 16,
      defaultShadow: "none",
      defaultBorderColor: "#E7ECF3", // 默认按钮 1px 浅边框，与填充背景拉开边界
      primaryShadow: "0 1px 2px 0 rgba(20, 33, 61, 0.12)", // Tier1 轻抬升，体现可点击
      dangerShadow: "0 1px 2px 0 rgba(20, 33, 61, 0.12)", // 与 primary 保持一致的层次
      marginXS: 4,
    },
    Input: {
      colorBgContainer: "#F1F5FA",
      activeBorderColor: "#3261CE",
      activeShadow: "0 0 0 2px rgba(50, 97, 206, 0.16)", // focus 2px 主色描边 + 阴影
      hoverBorderColor: "#E7ECF3", // hover 给一档浅边框，避免字段边界消失
      colorBorder: "transparent", // 保留填充式风格，未聚焦无边框
      colorBgContainerDisabled: "#F1F5FA", // fill-2
    },
    Select: {
      colorBgContainer: "#F1F5FA",
      colorBorder: "transparent",
      hoverBorderColor: "transparent",
      colorBgContainerDisabled: "#F1F5FA", // fill-2
    },
    Segmented: {
      itemSelectedBg: "#E8F3FF",
      itemSelectedColor: "#3261CE", // 视图切换选中态一眼可辨
    },
    Form: {
      labelColor: "#3E4F6D", // --color-text-2（蓝灰族加深）
    },
    Table: {
      headerBg: "#F8FAFC",
      rowHoverBg: "#F8FAFC",
      borderColor: "#E7ECF3",
    },
    Card: {
      actionsBg: "#F8FAFC",
      headerBg: "#FFFFFF",
    },
    Tree: {
      nodeSelectedBg: "#E8F3FF",
      nodeHoverBg: "#F9FBFD",
      controlHeight: 28,
      borderRadius: 2,
      fontSize: 12,
    },
    Checkbox: {
      controlInteractiveSize: 12,
      borderRadiusSM: 2,
    },
    Radio: {
      controlInteractiveSize: 12,
    },
    Steps: {
      iconSize: 24,
    },
    Layout: {
      headerBg: "#FFFFFF",
      siderBg: "#FFFFFF",
      bodyBg: "#F5F7FA",
      headerHeight: 48,
      headerPadding: "0 16px",
    },
    Menu: {
      itemBorderRadius: 4,
      subMenuItemBorderRadius: 4,
    },
    Message: {
      contentBg: "#FFFFFF",
      contentPadding: "14px 18px",
    },
  },
};

export default modoThemeToken;
