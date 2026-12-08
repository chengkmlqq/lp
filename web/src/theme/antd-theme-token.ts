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

    // 3. 字体与圆角 (Typography & Radius)
    fontFamily:
      "Inter, -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Hiragino Sans GB', 'noto sans', 'Microsoft YaHei', 'Helvetica Neue', Helvetica, Arial, sans-serif",
    fontSize: 13, // --font-size-base（正文基准，侧栏/卡片小号标签仍用 12）
    borderRadius: 6, // --border-radius-medium

    // Control Heights (Button Sizes)
    controlHeight: 28, // Default (Small - 28px)
    controlHeightSM: 24, // Small (Mini - 24px)
    controlHeightLG: 32, // Large (Medium - 32px)

    // 4. 背景与边框 (Background & Border)
    colorBgBase: "#FFFFFF", // --color-bg-1
    colorBorder: "#E3E9EF", // --color-border-2
    colorText: "#242E43", // --color-text-1
    colorTextSecondary: "#79879C", // --color-text-3
    colorTextPlaceholder: "#B3C0CC", // --color-text-4
    colorTextDisabled: "#B3C0CC",

    // 5. 填充色对齐 (Fill Colors)
    colorFillAlter: "#EFF4F9", // Neutral-2
    colorFillTertiary: "#EFF4F9", // Override default for Filled variants (Select, Input, etc.)
    controlInteractiveSize: 12, // Global Interactive Size (Checkbox, Radio)

    // 6. 阴影系统 (Shadow System)
    boxShadow: "0 2px 5px 0 rgba(36, 46, 67, 0.1)", // Tier 1 - Low
    boxShadowSecondary: "0 4px 10px 0 rgba(36, 46, 67, 0.1)", // Tier 2 - Middle
    boxShadowTertiary: "0 8px 20px 0 rgba(36, 46, 67, 0.1)", // Tier 3 - High
  },
  components: {
    Button: {
      paddingContentHorizontal: 16,
      defaultShadow: "none",
      defaultBorderColor: "#E3E9EF", // 默认按钮 1px 浅边框，与填充背景拉开边界
      primaryShadow: "0 2px 5px 0 rgba(36, 46, 67, 0.1)", // Tier1 抬升，体现可点击
      dangerShadow: "0 2px 5px 0 rgba(36, 46, 67, 0.1)", // 与 primary 保持一致的层次
      marginXS: 4,
    },
    Input: {
      colorBgContainer: "#EFF4F9",
      activeBorderColor: "#3261CE",
      activeShadow: "0 0 0 2px rgba(50, 97, 206, 0.16)", // focus 2px 主色描边 + 阴影
      hoverBorderColor: "#E3E9EF", // hover 给一档浅边框，避免字段边界消失
      colorBorder: "transparent", // 保留填充式风格，未聚焦无边框
      colorBgContainerDisabled: "#EFF4F9", // fill-2
    },
    Select: {
      colorBgContainer: "#EFF4F9",
      colorBorder: "transparent",
      hoverBorderColor: "transparent",
      colorBgContainerDisabled: "#EFF4F9", // fill-2
    },
    Segmented: {
      itemSelectedBg: "#E8F3FF",
      itemSelectedColor: "#3261CE", // 视图切换选中态一眼可辨
    },
    Form: {
      labelColor: "#4D5E7D", // --color-text-2
    },
    Table: {
      headerBg: "#F9FBFD",
      rowHoverBg: "#F9FBFD",
      borderColor: "#E3E9EF",
    },
    Card: {
      actionsBg: "#F9FBFD",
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
      bodyBg: "#EFF4F9",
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
