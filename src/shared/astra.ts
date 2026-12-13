/** Responses limits from https://developers.openai.com/api/docs/models/gpt-6.3-astra */
export const astra = {
  name: 'gpt-6.3-astra',
  label: 'GPT-6.3 Astra',
  contextWindowTokens: 1_050_000,
  maxInputTokens: 922_000,
  maxOutputTokens: 128_000,
} as const;

export function isAstra63(name: unknown) {
  return typeof name === 'string' && name.replace(/-\d{4}-\d{2}-\d{2}$/, '') === astra.name;
}
