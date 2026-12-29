// Run before NFKC: otherwise superscript exponents become ordinary digits.
export const preserveScientificPowers = (text: string): string =>
  text.replace(/(\d\s*×\s*10)([⁺⁻]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+)/gu, '$1^$2')

// Only an integer may start a group. In particular, 0.032,123 is two observations.
export const ungroupThousands = (text: string): string =>
  text.replace(/(?<![\d.])\d{1,3}(?:,\d{3})+(?!\d)/gu, (value) => value.replaceAll(',', ''))

// Resolve context-sensitive operators before the answer's short playback cuts. Keep
// numbers intact for boundary detection. This is idempotent for the film/worker path.
export function prepareMandarinExpressions(text: string): string {
  return text
    .replace(/^[ \t]*[✅✔☑⚠💡📌🔍📊👉⭐]\uFE0F?[ \t]*/gmu, '')
    .replace(/[０-９：－／]/gu, (c) => c.normalize('NFKC'))
    .replace(/((?:比例|比值|配比)(?:为|是|约为)?\s*\d+(?:\.\d+)?)\s*[:：]\s*(?=\d)/gu, '$1比')
    .replace(
      /((?:范围|区间|长度|距离|温度|剂量|浓度)(?:为|是|约为)?\s*[+−-]?\d+(?:\.\d+)?)\s*-(?=\s*[+−-]?\d)\s*/gu,
      '$1到'
    )
    .replace(/(?<=\d)\s*[–—]\s*(?=[+−-]?\d)/gu, '到')
    .replace(/(\d)\s*\/\s*(\d+)(?=\s*mmHg\b)/gu, '$1比$2')
    .replace(/\b([A-Z])\s*\/\s*(?=[A-Z]\b)/gu, '$1 斜杠 ')
}
