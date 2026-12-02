/**
 * The language models staff can pick for campaign planning in the Studio.
 *
 * One list for the picker and the API. The API used to pass whatever model
 * name the request carried straight to the AI gateway, so any staff account
 * could run the most expensive model there is, or one nobody had chosen to
 * offer. Now a name that is not on this list falls back to the default.
 */
export const AI_PLAN_MODELS = [
  { value: 'google/gemini-2.5-flash', label: 'Gemini 2.5 Flash', tier: 'Fast', price: '$0.30' },
  { value: 'xai/grok-4.1-fast-non-reasoning', label: 'Grok 4.1 Fast', tier: 'Fast', price: '$0.20' },
  { value: 'openai/gpt-5-mini', label: 'GPT-5 Mini', tier: 'Fast', price: '$0.25' },
  { value: 'deepseek/deepseek-v3.2', label: 'DeepSeek V3.2', tier: 'Fast', price: '$0.26' },
  { value: 'anthropic/claude-sonnet-4.6', label: 'Claude Sonnet 4.6', tier: 'Quality', price: '$3.00' },
  { value: 'openai/gpt-5', label: 'GPT-5', tier: 'Quality', price: '$1.25' },
  { value: 'google/gemini-2.5-pro', label: 'Gemini 2.5 Pro', tier: 'Quality', price: '$1.25' },
  { value: 'xai/grok-4', label: 'Grok 4', tier: 'Quality', price: '$3.00' },
  { value: 'openai/gpt-5.2', label: 'GPT-5.2', tier: 'Premium', price: '$1.75' },
  { value: 'anthropic/claude-opus-4.6', label: 'Claude Opus 4.6', tier: 'Premium', price: '$5.00' },
  { value: 'google/gemini-3.1-pro-preview', label: 'Gemini 3.1 Pro', tier: 'Premium', price: '$2.00' },
] as const

export const DEFAULT_AI_PLAN_MODEL = 'google/gemini-2.5-flash'

const ALLOWED = new Set<string>(AI_PLAN_MODELS.map((model) => model.value))

/** The requested model when it is one we offer, otherwise the default. */
export function resolvePlanModel(requested: unknown): string {
  return typeof requested === 'string' && ALLOWED.has(requested) ? requested : DEFAULT_AI_PLAN_MODEL
}
