import type { AiService } from "./ai-service-view";

/**
 * A new service to connect. `custom` is anything that speaks the OpenAI API
 * at an address the reader gives — a relay, a self-hosted server — under one
 * name, 「自定义（OpenAI 兼容）」 (maple, 12-06: the word 中转站 does not
 * appear in the menu).
 */
export type NewServiceKind = "custom" | "deepseek" | "openai" | "anthropic" | "gemini" | "ollama" | "lmstudio";

export interface NewServiceTarget {
  kind: "new";
  service: NewServiceKind;
  baseUrl: string;
  apiKey: string;
  /** What the reader named it; empty for the default. */
  name: string;
}

/** Where models are added: a service already set up (添加模型), or a new one (接入服务, onboarding). */
export type AddModelTarget = { kind: "existing"; service: AiService } | NewServiceTarget;
