"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

import { useAuth } from "@/components/auth-provider";
import { normalizeAppRoutePath } from "@/lib/app-route-path";
import { DESKTOP_LANDING_PATH, DESKTOP_MODE } from "@/lib/desktop";
import { findFirstMenuPath } from "@/lib/menu-tree-path";
import type { MenuTreeItem } from "@/types/auth";

const DEFAULT_LANDING_PATH = "/admin/overview";

function findPathByNormalized(items: MenuTreeItem[], target: string): string | null {
  for (const item of items) {
    if (item.path && normalizeAppRoutePath(item.path) === target) {
      return item.path;
    }
    const childPath = findPathByNormalized(item.children, target);
    if (childPath) {
      return childPath;
    }
  }
  return null;
}

export default function AdminEntryRedirectPage() {
  const router = useRouter();
  const { fetchWithAuth } = useAuth();

  useEffect(() => {
    if (DESKTOP_MODE) {
      router.replace(DESKTOP_LANDING_PATH);
      return;
    }

    let cancelled = false;

    const resolveLandingPath = async (): Promise<string> => {
      try {
        const response = await fetchWithAuth("/api/v1/admin/me/menus");
        if (!response.ok) {
          return DEFAULT_LANDING_PATH;
        }

        const menuData = (await response.json()) as MenuTreeItem[];
        // 优先进入系统总览；无总览权限时落到当前用户有权限的首个菜单。
        return (
          findPathByNormalized(menuData, "/overview") ??
          findFirstMenuPath(menuData) ??
          DEFAULT_LANDING_PATH
        );
      } catch {
        return DEFAULT_LANDING_PATH;
      }
    };

    void resolveLandingPath().then((targetPath) => {
      if (!cancelled) {
        router.replace(targetPath);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [fetchWithAuth, router]);

  return null;
}
