"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { useQuery } from "@tanstack/react-query";

import { useAuth } from "@/components/auth-provider";
import { useTopicSubscription } from "@/hooks/use-topic-subscription";
import { apiGetAssistantConfig } from "@/lib/ai-chat-api";
import type { AssistantPageContext } from "@/types/ai-chat";

interface AssistantContextValue {
  enabled: boolean;
  configLoading: boolean;
  open: boolean;
  setOpen: (open: boolean) => void;
  pageContext: AssistantPageContext | null;
  registerPageContext: (id: string, ctx: AssistantPageContext) => void;
  unregisterPageContext: (id: string) => void;
  pendingQuestion: string | null;
  ask: (question: string) => void;
  consumePendingQuestion: () => void;
}

const AssistantContext = createContext<AssistantContextValue | null>(null);

const FALLBACK_ASSISTANT: AssistantContextValue = {
  enabled: false,
  configLoading: false,
  open: false,
  setOpen: () => {},
  pageContext: null,
  registerPageContext: () => {},
  unregisterPageContext: () => {},
  pendingQuestion: null,
  ask: () => {},
  consumePendingQuestion: () => {},
};

export function AssistantProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const [open, setOpen] = useState(false);
  const [pageContexts, setPageContexts] = useState<Record<string, AssistantPageContext>>({});
  const [pendingQuestion, setPendingQuestion] = useState<string | null>(null);

  const configQuery = useQuery({
    queryKey: ["ai-chat-assistant-config"],
    queryFn: async () => (await apiGetAssistantConfig()).data,
    enabled: !!user,
    refetchInterval: 30_000,
    refetchOnWindowFocus: true,
    staleTime: 10_000,
    retry: false,
  });

  useTopicSubscription(
    "system",
    useCallback(
      (event) => {
        if (event.name === "ai_chat.assistant_config") {
          const payload = event.payload as { enabled?: boolean } | undefined;
          if (payload?.enabled === false) {
            setOpen(false);
          }
          void configQuery.refetch();
        }
      },
      [configQuery],
    ),
  );

  const enabled = configQuery.data?.enabled ?? false;

  const registerPageContext = useCallback((id: string, ctx: AssistantPageContext) => {
    setPageContexts((prev) => ({ ...prev, [id]: ctx }));
  }, []);

  const unregisterPageContext = useCallback((id: string) => {
    setPageContexts((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }, []);

  const pageContext = useMemo(() => {
    const values = Object.values(pageContexts);
    return values.length > 0 ? values[values.length - 1] : null;
  }, [pageContexts]);

  const ask = useCallback((question: string) => {
    setPendingQuestion(question);
    setOpen(true);
  }, []);

  const consumePendingQuestion = useCallback(() => {
    setPendingQuestion(null);
  }, []);

  const value = useMemo<AssistantContextValue>(
    () => ({
      enabled,
      configLoading: configQuery.isLoading,
      open,
      setOpen,
      pageContext,
      registerPageContext,
      unregisterPageContext,
      pendingQuestion,
      ask,
      consumePendingQuestion,
    }),
    [
      enabled,
      configQuery.isLoading,
      open,
      pageContext,
      registerPageContext,
      unregisterPageContext,
      pendingQuestion,
      ask,
      consumePendingQuestion,
    ],
  );

  return <AssistantContext.Provider value={value}>{children}</AssistantContext.Provider>;
}

export function useAssistant(): AssistantContextValue {
  return useContext(AssistantContext) ?? FALLBACK_ASSISTANT;
}

/** 页面注册当前上下文（标题、摘要、选中数据），供全局智能助手理解用户所指内容。 */
export function useAssistantPageContext(ctx: AssistantPageContext | null) {
  const { registerPageContext, unregisterPageContext } = useAssistant();
  const id = useId();
  const serialized = JSON.stringify(ctx ?? null);

  useEffect(() => {
    if (ctx) {
      registerPageContext(id, ctx);
    } else {
      unregisterPageContext(id);
    }
    return () => unregisterPageContext(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, serialized, registerPageContext, unregisterPageContext]);
}
