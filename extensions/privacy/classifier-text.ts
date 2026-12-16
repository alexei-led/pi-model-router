// Mask before excerpting: otherwise a head/tail splice can discard the only
// indication that the retained text is part of a credential. Never expand text.
const mask = (value: string) => (value.length >= 8 ? '[masked]' : '*');

interface KeyBoundary {
  open: boolean;
}

const maskPrivateKeys = (text: string, boundary?: KeyBoundary): string => {
  if (!text) return text;
  // Either delimiter may be missing from a clipped tool result. Treat a lone
  // END as sensitive back to the previous boundary and a lone BEGIN to EOF.
  const markers =
    /-{3,5}(BEGIN|END)\s+(?:[A-Z0-9-]+\s+){0,4}PRIVATE\s+KEY-{3,5}/gi;
  let start = 0;
  let open = boundary?.open ?? false;
  let result = '';
  for (const marker of text.matchAll(markers)) {
    if (marker[1]?.toUpperCase() === 'BEGIN') {
      if (!open) result += text.slice(start, marker.index);
      open = true;
    } else {
      result += '[masked]';
      open = false;
      start = marker.index + marker[0].length;
    }
  }
  if (boundary) boundary.open = open;
  return result + (open ? mask(text.slice(start)) : text.slice(start));
};

/** Best-effort filtering of classifier evidence only, not arbitrary PII removal. */
export const maskClassifierText = (
  text: string,
  boundary?: KeyBoundary,
  joinedBlocks = false,
): string => {
  // Joining blocks can erase a word boundary before a separate credential.
  const maskToken = (value: string, offset: number, source: string) =>
    joinedBlocks || !/\w/.test(source.charAt(offset - 1)) ? mask(value) : value;
  return (
    maskPrivateKeys(text, boundary)
      .replace(/(?:bearer|basic)\s+[^\s"'`,;]+/gi, maskToken)
      // Includes quoted JSON keys, env prefixes, nested config and HTTP headers.
      .replace(
        /(?:authorization|cookie|api[-_ ]?key|access[-_ ]?key(?:[-_ ]?id)?|private[-_ ]?key|secret|token|pass(?:word|wd|phrase)?|pwd|credentials?|auth|\bkey|[-_]key)\\?["'`]?\s*[:=]\s*(?:"(?:\\[\s\S]|[^"\\])*"?|'[^']*'?|`[^`]*`?|[^\r\n]*)/gi,
        mask,
      )
      .replace(/:\/\/[^\s/@]+@/g, '://*@')
      // Consume even a header without a dot once, rather than rescanning its
      // suffix for every embedded eyJ. Keep other token patterns independent.
      .replace(
        /eyJ[\w-]+(?:\.[\w./+=~-]{6,})?/g,
        (value: string, offset: number, source: string) =>
          value.includes('.') ? maskToken(value, offset, source) : value,
      )
      .replace(
        /(?:sk[-_]|rk_live_|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|AKIA|ASIA|AIza|npm_)[\w./+=~-]{6,}/g,
        maskToken,
      )
  );
};

export const maskClassifierParts = (
  parts: string[],
  boundary?: KeyBoundary,
): string => {
  if (parts.length === 0) return '';
  if (parts.length > 1) {
    // Pi may divide a marker or a token at any text-block boundary.
    const joined = parts.join('');
    const masked = maskClassifierText(joined, boundary, true);
    if (masked !== joined) return masked;
  }
  return maskClassifierText(parts.join('\n'), boundary);
};
