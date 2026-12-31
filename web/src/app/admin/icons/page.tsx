"use client";

import { LpToolIcon } from "@/lib/lp-tool-icons";

import { useMemo, useState } from "react";
import { Input, Typography } from "antd";

import { useI18n } from "@/lib/i18n";
import { useAssistantPageContext } from "@/components/assistant/assistant-context";
import { ICON_CATEGORIES, resolveIcon } from "@/lib/icon-registry";

const { Title } = Typography;

export default function AdminIconsPage() {
  const { t } = useI18n();
  const [search, setSearch] = useState("");

  const categories = useMemo(() => {
    const q = search.trim().toLowerCase();
    return ICON_CATEGORIES.map((cat) => ({
      ...cat,
      icons: cat.icons.filter(
        (icon) =>
          !q ||
          icon.name.toLowerCase().includes(q) ||
          icon.label.toLowerCase().includes(q),
      ),
    })).filter((cat) => cat.icons.length > 0);
  }, [search]);

  // 全局智能助手页面上下文：图标参考
  useAssistantPageContext({
    page_title: "图标参考",
    summary: "图标参考页面，展示系统内置图标库，可按名称搜索图标",
    data: { search: search || null, category_count: categories.length },
  });

  return (
    <div className="modo-page-card">
      <Title level={4} style={{ marginBottom: 16 }}>
        {t("图标参考")}
      </Title>
      <Input
        placeholder={t("搜索图标名称...")}
        prefix={<LpToolIcon name="search" size={14} />}
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        style={{ marginBottom: 24, maxWidth: 320 }}
        allowClear
      />
      {categories.map((cat) => (
        <div key={cat.key} style={{ marginBottom: 24 }}>
          <Title level={5} style={{ marginBottom: 12 }}>
            {t(cat.label)}
          </Title>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fill, minmax(120px, 1fr))",
              gap: 12,
            }}
          >
            {cat.icons.map((icon) => {
              const Component = resolveIcon(icon.name);
              return (
                <div
                  key={icon.name}
                  title={`${t(icon.label)} (${icon.name})`}
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "center",
                    gap: 4,
                    padding: 12,
                    border: "1px solid var(--ant-color-border, #d9d9d9)",
                    borderRadius: 8,
                    cursor: "default",
                    transition: "border-color 0.2s",
                  }}
                  onMouseEnter={(e) => {
                    (e.currentTarget as HTMLDivElement).style.borderColor =
                      "var(--ant-color-primary, #1677ff)";
                  }}
                  onMouseLeave={(e) => {
                    (e.currentTarget as HTMLDivElement).style.borderColor =
                      "var(--ant-color-border, #d9d9d9)";
                  }}
                >
                  <span style={{ fontSize: 20 }}>
                    {Component && <Component />}
                  </span>
                  <span
                    style={{
                      fontSize: 11,
                      color: "var(--ant-color-text-secondary, rgba(0,0,0,0.45))",
                      textAlign: "center",
                      wordBreak: "break-all",
                    }}
                  >
                    {icon.name}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      ))}
      {categories.length === 0 && (
        <div style={{ color: "var(--ant-color-text-secondary)" }}>
          {t("没有找到匹配的图标")}
        </div>
      )}
    </div>
  );
}
