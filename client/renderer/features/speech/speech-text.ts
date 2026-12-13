export function speechText(text: string): string {
  // 连同未闭合的标记一起匹配并原样保留，避免对每个起始符反复扫描到文末。
  const clean = text
    .replace(/<\/?[a-z][^>]*(>?)/gi, (raw, end) => (end ? ' ' : raw))
    .replace(/!\[[^\]]*(?:\]\([^)]*(\))?)?/g, (raw, end) => (end ? ' ' : raw))
    .replace(/\[([^\]]+)(?:\]\([^)]*(\))?)?/g, (raw, label, end) => (end ? label : raw))
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/(\*\*|__|~~)([\s\S]*?)\1/g, '$2')
    .replace(/`+([^`]*)(`*)/g, (raw, code, end) => (end ? code : raw))
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/\p{Extended_Pictographic}[\p{Emoji_Modifier}\uFE0F\u200D]*/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  return /[\p{L}\p{N}]/u.test(clean) ? clean : ''
}
