"use client";

import React from "react";
import { Tabs, Tooltip } from "antd";
import type { TabsProps } from "antd";
import styles from "./modo-tabs.module.css";

export interface ModoTabsProps extends TabsProps {
  // 预留扩展位
}

export const ModoTabs: React.FC<ModoTabsProps> = ({ className, items, ...props }) => {
  // 动态标签页（非首个页面标题）文字过长时交给 CSS 省略号收尾，文案本身完整保留，
  // Tooltip 仍展示完整标题。早期做法是硬截前 7 字 + "..."，多条同类标签（如线路详情）
  // 前缀相同会全部变成「线路详情 -...」无法区分，故改为保留完整文本交由省略号处理。
  const processedItems = items?.map((item, index) => {
    const labelStr = typeof item.label === "string" ? item.label : null;
    if (labelStr && labelStr.length > 7 && index !== 0) {
      return {
        ...item,
        label: (
          <Tooltip title={labelStr}>
            <span className={styles["tab-label-truncated"]} title={labelStr}>{labelStr}</span>
          </Tooltip>
        ),
      };
    }
    return item;
  });

  return (
    <Tabs
      className={`${styles["modo-tabs"]}${className ? ` ${className}` : ""}`}
      items={processedItems}
      {...props}
    />
  );
};

export default ModoTabs;
