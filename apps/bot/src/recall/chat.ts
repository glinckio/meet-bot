/**
 * The agent writes markdown; Teams chat via Recall accepts plain text plus <a href> links and
 * <br> line breaks (other formatting is not guaranteed). Max 4096 characters.
 */
const MAX = 4096

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export function markdownToTeamsChat(md: string): string {
  const lines: string[] = []
  let inFence = false
  for (const raw of md.replace(/\r\n/g, '\n').split('\n')) {
    if (/^\s*```/.test(raw)) {
      inFence = !inFence
      continue
    }
    if (inFence) {
      lines.push(`    ${escapeHtml(raw)}`)
      continue
    }
    let line = escapeHtml(raw)
      .replace(/^\s{0,3}#{1,6}\s+/, '')
      .replace(/^(\s*)[-*+]\s+/, '$1• ')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/(\*\*|__)(\S(?:.*?\S)?)\1/g, '$2')
      .replace(/(^|[\s(])[*_](\S(?:.*?\S)?)[*_](?=[\s).,;:!?]|$)/g, '$1$2')
    // Links last, so escaping and emphasis rules never touch the href.
    line = line.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2">$1</a>')
    lines.push(line)
  }

  // Collapse runs of blank lines.
  const out = lines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  const html = out.replace(/\n/g, '<br>')
  if (html.length <= MAX) return html
  // Cut on a line break so we never split an <a> tag or an entity.
  const cut = html.lastIndexOf('<br>', MAX - 20)
  return `${html.slice(0, cut > 0 ? cut : MAX - 20)}<br>(…)`
}
