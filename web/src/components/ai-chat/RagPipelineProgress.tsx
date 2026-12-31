"use client";

import { LpToolIcon } from "@/lib/lp-tool-icons";

import { LoadingOutlined } from "@ant-design/icons";

export interface RagStep {
  stage: string;
  status: "running" | "done";
  title: string;
  summary?: string;
  hitsCount?: number;
}

export default function RagPipelineProgress({ steps }: { steps: RagStep[] }) {
  if (!steps || steps.length === 0) return null;
  return (
    <div className="ai-chat-steps">
      {steps.map((step) => (
        <div key={step.stage} className="ai-chat-step">
          <span className="ai-chat-step-icon">
            {step.status === "running" ? <LoadingOutlined /> : <LpToolIcon name="status-success" size={14} />}
          </span>
          <span className="ai-chat-step-title">{step.title}</span>
          {step.summary ? <span className="ai-chat-step-summary">{step.summary}</span> : null}
        </div>
      ))}
    </div>
  );
}
