// Match full words first, tolerating the accent and spacing variants found in deck names.
export interface MatchPhrase {
  words: string;
  compact: string;
  tokens: Set<string>;
}

export function matchPhrase(text: string): MatchPhrase {
  const words = text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[’'\x60]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  return {
    words,
    compact: words.replaceAll(' ', ''),
    tokens: new Set(words.split(' ').filter((word) => word.length > 1)),
  };
}

function containsPhrase(text: string, phrase: string): boolean {
  return ` ${text} `.includes(` ${phrase} `);
}

/** Short strings are exact only. Longer names can differ by one or two typed characters. */
function closeSpelling(left: string, right: string): boolean {
  const length = Math.min(left.length, right.length);
  if (length < 8 || Math.max(left.length, right.length) > 160) return false;
  const limit = length >= 18 ? 2 : 1;
  if (Math.abs(left.length - right.length) > limit) return false;
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i++) {
    const row = [i];
    for (let j = 1; j <= right.length; j++) {
      row.push(
        Math.min(
          row[j - 1]! + 1,
          previous[j]! + 1,
          previous[j - 1]! + Number(left[i - 1] !== right[j - 1]),
        ),
      );
    }
    if (Math.min(...row) > limit) return false;
    previous = row;
  }
  return previous[right.length]! <= limit;
}

export function filenameMatch(file: MatchPhrase, wanted: MatchPhrase): number {
  if (!file.words || !wanted.words) return 0;
  if (file.words === wanted.words) return 100;
  if (file.compact === wanted.compact) return 99;
  if (wanted.compact.length >= 5 && containsPhrase(file.words, wanted.words)) {
    return 88 + 8 * (wanted.compact.length / file.compact.length);
  }
  if (wanted.compact.length >= 10 && file.compact.includes(wanted.compact)) {
    return 88 + 6 * (wanted.compact.length / file.compact.length);
  }
  if (closeSpelling(file.compact, wanted.compact)) return 82;
  let overlap = 0;
  for (const token of file.tokens) if (wanted.tokens.has(token)) overlap++;
  if (overlap < 2) return 0;
  const similarity = (2 * overlap) / (file.tokens.size + wanted.tokens.size);
  // A truncated lyric or reordered words are clues, but should be reviewed.
  return similarity >= 0.7 ? 84 * similarity : 0;
}

export function slideContains(slides: MatchPhrase[], wanted: MatchPhrase): boolean {
  // Common short fragments are too weak to identify a deck with an unrelated name.
  if (wanted.compact.length < 10 || wanted.tokens.size < 2) return false;
  return slides.some(
    (slide) =>
      containsPhrase(slide.words, wanted.words) ||
      (wanted.compact.length >= 15 && slide.compact.includes(wanted.compact)),
  );
}
