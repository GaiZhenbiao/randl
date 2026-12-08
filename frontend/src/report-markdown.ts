// Markdown of study and claim reports (docs/guides/ledger.md): panels embedded between
// paragraphs with `::panel[ID]` lines, references to runs, claims and studies turned into links,
// and images read from run files with `run-file:RUN_ID/path`.
import type { MarkdownIt, Token } from 'markdown-it';

export type ReportChunk = { kind: 'markdown'; text: string } | { kind: 'panels'; ids: string[] };
export type RefIndex = {
  runs: Map<string, { id: string; href: string }>;
  claims: Set<string>;
  studies: Set<string>;
};
export type RefKind = 'run' | 'claim' | 'study';

const panelToken = String.raw`::panel\[([A-Za-z0-9][A-Za-z0-9_.-]{0,63})\]`;
// A line of one or more embeds and nothing else; deeper indentation would be a code block.
const embedLine = new RegExp(
  String.raw`^ {0,3}${panelToken}(?:[ \t]+${panelToken})*[ \t]*$`,
);
const embedTokens = new RegExp(panelToken, 'g');
const fenceOpen = /^ {0,3}(`{3,}|~{3,})/;

/**
 * Splits report Markdown at lines made only of `::panel[ID]` tokens, outside fenced code
 * blocks. Each such line becomes one row of panels, an ID repeated in it kept once; the
 * Markdown between keeps its text.
 */
export function splitEmbeds(source: string): ReportChunk[] {
  const chunks: ReportChunk[] = [];
  let lines: string[] = [],
    fence: { char: string; length: number } | null = null;
  const flush = () => {
    const text = lines.join('\n');
    if (text.trim()) chunks.push({ kind: 'markdown', text });
    lines = [];
  };
  for (const line of source.split(/\r?\n/)) {
    const marker = fenceOpen.exec(line)?.[1];
    if (fence) {
      // A closing fence uses the opening character, at least as many, and nothing after.
      if (
        marker &&
        marker[0] === fence.char &&
        marker.length >= fence.length &&
        !line.trim().slice(marker.length).trim()
      )
        fence = null;
    } else if (marker) fence = { char: marker[0], length: marker.length };
    else if (embedLine.test(line)) {
      flush();
      chunks.push({
        kind: 'panels',
        ids: [...new Set([...line.matchAll(embedTokens)].map((m) => m[1]))],
      });
      continue;
    }
    lines.push(line);
  }
  flush();
  return chunks;
}

/**
 * The markdown-it environment for rendering a report's chunks one by one: every chunk is parsed
 * into it in order, so a reference-style link finds its definition in another chunk, the first
 * definition of a label winning as in one document. Pass it to each `render`.
 */
export function markdownEnv(md: MarkdownIt, chunks: ReportChunk[]): Record<string, unknown> {
  const env: Record<string, unknown> = {};
  for (const chunk of chunks) if (chunk.kind === 'markdown') md.parse(chunk.text, env);
  return env;
}

/** The IDs of every panel the Markdown embeds. */
export function embeddedIds(source: string): Set<string> {
  return new Set(
    splitEmbeds(source).flatMap((chunk) => (chunk.kind === 'panels' ? chunk.ids : [])),
  );
}

/**
 * A reference index over a project's runs, claims and studies. A run is found by its full ID,
 * its short ID (the last part) and its display name, when no other run shares that name.
 */
export function buildRefIndex<R extends { id: string; display_name: string }>(
  runs: R[],
  claims: Iterable<string>,
  studies: Iterable<string>,
  href: (run: R) => string,
): RefIndex {
  const index: RefIndex['runs'] = new Map(),
    names = new Map<string, number>();
  for (const run of runs) names.set(run.display_name, (names.get(run.display_name) ?? 0) + 1);
  for (const run of runs)
    if (run.display_name && names.get(run.display_name) === 1)
      index.set(run.display_name, { id: run.id, href: href(run) });
  for (const run of runs) index.set(run.id.split('/').at(-1)!, { id: run.id, href: href(run) });
  for (const run of runs) index.set(run.id, { id: run.id, href: href(run) });
  return { runs: index, claims: new Set(claims), studies: new Set(studies) };
}

// `v849` names the one run whose display name is `v849` or starts with `v849_`.
const versionToken = /^v\d{2,5}$/,
  versionPrefix = /^(v\d{2,5})(?:_|$)/;
const versionIndexes = new WeakMap<RefIndex['runs'], Map<string, { id: string; href: string } | null>>();
function versionIndex(runs: RefIndex['runs']) {
  let index = versionIndexes.get(runs);
  if (index) return index;
  index = new Map();
  for (const [key, run] of runs) {
    const prefix = versionPrefix.exec(key)?.[1];
    if (!prefix) continue;
    const known = index.get(prefix);
    if (known === undefined) index.set(prefix, run);
    else if (known && known.id !== run.id) index.set(prefix, null);
  }
  versionIndexes.set(runs, index);
  return index;
}

/** The project page that opens a claim or a study, from the current location. */
function pageHref(kind: 'claim' | 'study', id: string) {
  if (typeof location === 'undefined') return '#';
  const project = location.pathname.split('/').filter(Boolean).slice(0, 2).join('/');
  return (
    '/' +
    project +
    (kind === 'claim' ? '/knowledge?claim=' : '/studies?study=') +
    encodeURIComponent(id)
  );
}

type Found = { kind: RefKind; id: string; href: string };
/** The reference a whole word or code span names. In plain text a claim or study ID needs a hyphen. */
function lookup(
  refs: RefIndex,
  word: string,
  code: boolean,
  href: (kind: 'claim' | 'study', id: string) => string,
): Found | undefined {
  const run =
    refs.runs.get(word) ?? (versionToken.test(word) ? versionIndex(refs.runs).get(word) : undefined);
  if (run) return { kind: 'run', id: run.id, href: run.href };
  if (!code && !word.includes('-')) return;
  if (refs.claims.has(word)) return { kind: 'claim', id: word, href: href('claim', word) };
  if (refs.studies.has(word)) return { kind: 'study', id: word, href: href('study', word) };
}

// Candidate words: letters, digits and the punctuation run IDs and names use. A word's
// trailing punctuation (a sentence's full stop) is tried without it too.
const words = /[\p{L}\p{N}_][\p{L}\p{N}_./:+-]*/gu,
  trailing = /[./:+-]+$/;

/** The server URL of a run file named `run-file:RUN_ID/path`, or undefined. */
export function runFileURL(src: string, refs: RefIndex): string | undefined {
  if (!src.startsWith('run-file:')) return;
  let parts: string[];
  try {
    parts = src.slice('run-file:'.length).split('/').map(decodeURIComponent);
  } catch {
    return;
  }
  let run: string | undefined, path: string[];
  const full = parts.slice(0, 3).join('/');
  if (parts.length >= 4 && refs.runs.get(full)?.id === full) {
    run = full;
    path = parts.slice(3);
  } else if (refs.runs.get(parts[0])?.id.split('/').at(-1) === parts[0]) {
    run = refs.runs.get(parts[0])!.id;
    path = parts.slice(1);
  } else if (parts.length >= 4) {
    run = full;
    path = parts.slice(3);
  } else return;
  if (!path.length || path.some((part) => !part)) return;
  return (
    '/api/run-file-preview?run=' +
    encodeURIComponent(run) +
    '&path=' +
    encodeURIComponent(path.join('/'))
  );
}

/**
 * A markdown-it core rule that links references to known runs, claims and studies (see
 * `lookup`), and points `run-file:` images at the run's file. Links carry `data-ref-kind` and
 * `data-ref-id` for the page to open in place. Text in links and code blocks stays as is.
 */
export function linkify(
  md: MarkdownIt,
  refs: () => RefIndex,
  options: { href?: (kind: 'claim' | 'study', id: string) => string } = {},
) {
  const href = options.href ?? pageHref;
  md.core.ruler.push('report_references', (state) => {
    const index = refs();
    for (const block of state.tokens) {
      if (block.type !== 'inline' || !block.children) continue;
      const out: Token[] = [];
      let depth = 0;
      const link = (found: Found, inner: Token[]) => {
        const open = new state.Token('link_open', 'a', 1);
        open.attrs = [
          ['href', found.href],
          ['class', 'report-ref'],
          ['data-ref-kind', found.kind],
          ['data-ref-id', found.id],
        ];
        out.push(open, ...inner, new state.Token('link_close', 'a', -1));
      };
      const textToken = (content: string) => {
        const piece = new state.Token('text', '', 0);
        piece.content = content;
        return piece;
      };
      for (const token of block.children) {
        if (token.type === 'link_open') depth++;
        else if (token.type === 'link_close') depth--;
        if (token.type === 'image') {
          const url = runFileURL(String(token.attrGet('src') ?? ''), index);
          if (url) token.attrSet('src', url);
        }
        if (depth > 0 || (token.type !== 'text' && token.type !== 'code_inline')) {
          out.push(token);
          continue;
        }
        if (token.type === 'code_inline') {
          const found = lookup(index, token.content.trim(), true, href);
          if (found) link(found, [token]);
          else out.push(token);
          continue;
        }
        const text = token.content;
        let last = 0;
        for (const match of text.matchAll(words)) {
          let word = match[0],
            found = lookup(index, word, false, href);
          if (!found && trailing.test(word)) {
            word = word.replace(trailing, '');
            found = word ? lookup(index, word, false, href) : undefined;
          }
          if (!found) continue;
          if (match.index > last) out.push(textToken(text.slice(last, match.index)));
          link(found, [textToken(word)]);
          last = match.index + word.length;
        }
        if (!last) out.push(token);
        else if (last < text.length) out.push(textToken(text.slice(last)));
      }
      block.children = out;
    }
  });
}
