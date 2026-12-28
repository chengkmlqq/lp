export interface WikiDocRef {
  id: number;
  title: string;
  status?: string;
}

export interface WikiLinkToken {
  target: string;
  alias: string;
  start: number;
  end: number;
}

export const WIKI_LINK_PATTERN = /\[\[([^\[\]\n|]+?)(?:\|([^\[\]\n]+?))?\]\]/g;

function normalizeTitle(value: string): string {
  return value.trim().toLowerCase();
}

export function parseWikiLinkTokens(content: string): WikiLinkToken[] {
  const tokens: WikiLinkToken[] = [];
  const regex = new RegExp(WIKI_LINK_PATTERN.source, "g");
  let match: RegExpExecArray | null;
  while ((match = regex.exec(content)) !== null) {
    const target = match[1].trim();
    if (!target) continue;
    tokens.push({
      target,
      alias: match[2]?.trim() || target,
      start: match.index,
      end: match.index + match[0].length,
    });
  }
  return tokens;
}

/** 解析 [[标题]] / [[ID]]：ID 优先精确匹配，其次按标题唯一匹配（重名视为未解析）。 */
export function resolveWikiTarget(target: string, docs: WikiDocRef[]): WikiDocRef | null {
  const raw = target.trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) {
    const byId = docs.find((doc) => String(doc.id) === raw);
    if (byId) return byId;
  }
  const matches = docs.filter((doc) => normalizeTitle(doc.title) === normalizeTitle(raw));
  return matches.length === 1 ? matches[0] : null;
}

function escapeMarkdownLinkTarget(value: string): string {
  return encodeURIComponent(value).replace(/[()]/g, (char) =>
    `%${char.charCodeAt(0).toString(16)}`,
  );
}

/** 把正文中的 [[标题|别名]] 转换为 ReactMarkdown 可渲染的 wiki: 协议链接。 */
export function renderWikiLinksAsMarkdown(content: string, docs: WikiDocRef[]): string {
  const tokens = parseWikiLinkTokens(content);
  if (tokens.length === 0) return content;

  let result = content;
  for (let index = tokens.length - 1; index >= 0; index -= 1) {
    const token = tokens[index];
    const resolved = resolveWikiTarget(token.target, docs);
    const href = resolved
      ? `wiki:doc/${resolved.id}`
      : `wiki:new/${escapeMarkdownLinkTarget(token.target)}`;
    const alias = token.alias.replace(/[\[\]]/g, "");
    result = result.slice(0, token.start) + `[${alias}](${href})` + result.slice(token.end);
  }
  return result;
}

export type CitedTextSegment =
  | { type: "text"; value: string }
  | { type: "citation"; title: string; docId: number | null };

/** 将 AI 回答中的《文档标题》拆分为可点击的引用片段。 */
export function splitCitedDocumentTitles(text: string, docs: WikiDocRef[]): CitedTextSegment[] {
  const segments: CitedTextSegment[] = [];
  const pattern = /《([^》\n]{1,256})》/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ type: "text", value: text.slice(lastIndex, match.index) });
    }
    const title = match[1];
    const resolved = resolveWikiTarget(title, docs);
    segments.push({ type: "citation", title, docId: resolved?.id ?? null });
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < text.length) {
    segments.push({ type: "text", value: text.slice(lastIndex) });
  }
  return segments;
}
