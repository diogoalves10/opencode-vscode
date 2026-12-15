/**
 * Capability of the models in the picker, from a public benchmark: the
 * Artificial Analysis Intelligence Index v5.0.2, read in December 2026
 * (https://artificialanalysis.ai/leaderboards/models). Values are for the
 * highest effort each model was measured at; a lower effort scores less.
 *
 * Only measured models are listed. A model without a value stays unrated:
 * never guess one from its name or price.
 */
const INDEX: Readonly<Record<string, number>> = {
  "gemini-4-argon": 51,
  "kimi-k3.1-pro": 47,
  "minimax-m4": 47,
  "qwen4-max": 43,
  "glm-5.4": 42,
  "step-5": 40,
  "claude-haiku-5-5": 37,
  "grok-4.7": 35,
  "deepseek-v4.1-flash": 32,
  "mimo-v2.6-pro": 30,
  "gpt-6-luna": 28,
  "deepseek-v4-pro": 23,
  "kimi-k3": 17,
}

/** Capability groups, strongest first; `min` is the lowest index of the group. */
export const CAPABILITY_GROUPS = [
  { min: 40, label: "Mais capazes · índice 40 ou mais" },
  { min: 30, label: "Capacidade média · índice 30 a 39" },
  { min: 0, label: "Mais simples · índice abaixo de 30" },
] as const

/** Index of a short model id (`-free` is the same model at no cost), if measured. */
export function capabilityIndex(shortID: string): number | undefined {
  const id = shortID.trim().toLowerCase().replace(/-free$/, "")
  return Object.hasOwn(INDEX, id) ? INDEX[id] : undefined
}
