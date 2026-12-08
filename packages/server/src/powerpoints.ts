/**
 * Presentation discovery and PowerPoint-compatible generation.
 *
 * The configured folder is intentionally separate from the song library. Churches
 * often keep presentations on a shared drive with years of subfolders, and moving
 * those files into Worship Archive would make the feature far less useful. We scan the
 * whole tree and compare filenames and available slide text with the song title and
 * opening lyrics. Clients receive relative paths.
 */

import { existsSync, mkdirSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, extname, join, relative, resolve, sep } from 'node:path';
import type { Block, Song } from '@worship/core';
import { firstSungLine, resolvePerformedOrder } from './performed-order.js';
import { writePresentation } from './presentation-write.js';
import { finishPresentationPackage } from './presentation-package.js';
import {
  filenameMatch,
  matchPhrase,
  slideContains,
  type MatchPhrase,
} from './presentation-match.js';
import { readPresentationText } from './presentation-text.js';

// Slide decks and presentation templates supported by PowerPoint, ONLYOFFICE,
// Keynote, LibreOffice, or WPS. Keep this list explicit so unrelated files in
// shared presentation folders cannot be offered for download or opening.
const PRESENTATION_EXTENSIONS = new Set([
  '.ppt',
  '.pptx',
  '.pptm',
  '.pps',
  '.ppsx',
  '.ppsm',
  '.pot',
  '.potx',
  '.potm',
  '.odp',
  '.otp',
  '.fodp',
  '.key',
  '.sxi',
  '.dps',
  '.dpt',
]);
const AUDIENCE_BLOCKS = new Set(['Verse', 'Chorus', 'PreChorus', 'Bridge', 'Ending', 'Tag']);

export interface PowerPointFile {
  name: string;
  relativePath: string;
}

export interface PowerPointSongResult {
  songId: string;
  title: string;
  firstLine: string | null;
  status: 'found' | 'missing';
  file: PowerPointFile | null;
  suggestion?: PowerPointFile;
  error?: string;
  arrangementIssues?: string[];
}

export interface PowerPointReport {
  folder: string;
  results: PowerPointSongResult[];
}

/** Remove accents, punctuation and file extensions for tolerant comparisons. */
export function comparableName(value: string): string {
  const extension = extname(value).toLocaleLowerCase('en');
  const stem = PRESENTATION_EXTENSIONS.has(extension)
    ? value.slice(0, -extension.length)
    : value;
  return matchPhrase(stem).words;
}

function audienceBlocks(song: Song): Block[] {
  const usable = new Map(
    song.blocks
      .filter((block) => AUDIENCE_BLOCKS.has(block.type) && !block.bandOnly)
      .map((block) => [block.id, block]),
  );
  if (!song.arrangement?.length) return [...usable.values()];
  return song.arrangement.flatMap((id) => {
    const block = usable.get(id);
    return block ? [block] : [];
  });
}

function firstSectionLine(blocks: Block[], type: 'Verse' | 'Chorus'): string | null {
  for (const block of blocks) {
    if (block.type !== type) continue;
    const line = firstSungLine(block);
    if (line) return line;
  }
  return null;
}

/** Prefer the first sung verse, then the chorus, then any other sung section. */
export function firstAudienceLine(song: Song): string | null {
  return openingLine(audienceBlocks(song));
}

function openingLine(blocks: Block[]): string | null {
  return (
    firstSectionLine(blocks, 'Verse') ??
    firstSectionLine(blocks, 'Chorus') ??
    blocks.map(firstSungLine).find((line) => line !== null) ??
    null
  );
}

function presentationFiles(root: string): PowerPointFile[] {
  const found: PowerPointFile[] = [];
  if (!existsSync(root)) return found;
  const walk = (folder: string): void => {
    let entries;
    try {
      entries = readdirSync(folder, { withFileTypes: true });
    } catch {
      // A removable drive or protected subfolder should not prevent all other
      // presentations from being found.
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('~$') || entry.name.startsWith('.')) continue;
      const full = join(folder, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (
        entry.isFile() &&
        PRESENTATION_EXTENSIONS.has(extname(entry.name).toLocaleLowerCase('en'))
      ) {
        found.push({ name: entry.name, relativePath: relative(root, full) });
      }
    }
  };
  walk(root);
  return found;
}

const CONFIDENT_MATCH = 86;
const REVIEW_MATCH = 65;
const CLEAR_LEAD = 5;

interface PresentationCandidate {
  file: PowerPointFile;
  title: number;
  score: number;
}

function sortCandidates(left: PresentationCandidate, right: PresentationCandidate): number {
  return (
    right.score - left.score || left.file.relativePath.localeCompare(right.file.relativePath)
  );
}

export async function findPowerPoints(root: string, songs: Song[]): Promise<PowerPointReport> {
  const absolute = resolve(root);
  const files = presentationFiles(absolute).map((file) => ({
    file,
    name: matchPhrase(comparableName(file.name)),
  }));
  const filesToRead = new Set<PowerPointFile>();

  const matches = songs.map((song) => {
    const source = audienceBlocks({ ...song, arrangement: null });
    const performed = audienceBlocks(song);
    const phrases = (type: 'Verse' | 'Chorus'): MatchPhrase[] =>
      [...new Set([firstSectionLine(source, type), firstSectionLine(performed, type)])]
        .filter((line): line is string => line !== null)
        .map(matchPhrase);
    const verse = phrases('Verse');
    const chorus = phrases('Chorus');
    const firstLine = openingLine(performed);
    const title = matchPhrase(song.title);
    const fallback =
      verse.length || chorus.length
        ? []
        : [...new Set([firstLine, openingLine(source)])]
            .filter((line): line is string => line !== null)
            .map(matchPhrase);
    const generatedName = comparableName(generatedPowerPointName(song));

    const ranked = files
      .map(({ file, name }) => {
        const titleScore = filenameMatch(name, title);
        const lyric = Math.max(0, ...verse.map((phrase) => filenameMatch(name, phrase) - 2));
        const refrain = Math.max(0, ...chorus.map((phrase) => filenameMatch(name, phrase) - 5));
        const other = Math.max(0, ...fallback.map((phrase) => filenameMatch(name, phrase) - 7));
        return {
          file,
          title: titleScore,
          score:
            name.words === generatedName ? 103 : Math.max(titleScore, lyric, refrain, other),
        };
      })
      .sort(sortCandidates);

    const best = ranked[0]?.score ?? 0;
    const clear = best >= CONFIDENT_MATCH && best - (ranked[1]?.score ?? 0) >= CLEAR_LEAD;
    // A clear filename avoids opening files. Resolve competing names with slide
    // lyrics, or search the whole folder when filenames don't identify the song.
    const candidates = clear
      ? ranked.slice(0, 1)
      : best >= CONFIDENT_MATCH
        ? ranked.filter(({ score }) => best - score < CLEAR_LEAD)
        : ranked;
    if (!clear) for (const candidate of candidates) filesToRead.add(candidate.file);
    return { song, title, firstLine, verse, chorus, candidates };
  });

  // One read per deck per report, with bounded I/O and decompression concurrency.
  const text = new Map<PowerPointFile, MatchPhrase[]>();
  const pending = [...filesToRead];
  for (let i = 0; i < pending.length; i += 8) {
    await Promise.all(
      pending.slice(i, i + 8).map(async (file) => {
        const slides = await readPresentationText(join(absolute, file.relativePath));
        if (slides.length) text.set(file, slides.map(matchPhrase));
      }),
    );
  }

  return {
    folder: absolute,
    results: matches.map(({ song, title, firstLine, verse, chorus, candidates }) => {
      const ranked = candidates
        .map((candidate) => {
          const slides = text.get(candidate.file) ?? [];
          const verseMatches = verse.some((phrase) => slideContains(slides, phrase));
          const chorusMatches = chorus.some((phrase) => slideContains(slides, phrase));
          const titleMatches = slideContains(slides, title);
          const corroborated =
            candidate.title >= CONFIDENT_MATCH && (verseMatches || chorusMatches);
          return {
            ...candidate,
            score:
              Math.max(
                candidate.score,
                verseMatches ? 97 : chorusMatches ? 92 : titleMatches ? 84 : 0,
              ) + (corroborated ? 6 : 0),
          };
        })
        .sort(sortCandidates);
      const best = ranked[0];
      const confirmed =
        best && best.score >= CONFIDENT_MATCH && best.score - (ranked[1]?.score ?? 0) >= 2;
      const { issues } = resolvePerformedOrder(song);
      return {
        songId: song.id,
        title: song.title,
        firstLine,
        status: confirmed ? 'found' : 'missing',
        file: confirmed ? best.file : null,
        ...(!confirmed && best && best.score >= REVIEW_MATCH && { suggestion: best.file }),
        ...(issues.length ? { arrangementIssues: issues } : {}),
      };
    }),
  };
}

function safeFilenamePart(value: string): string {
  const safe = value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[<>:"/\\|?*]/g, '')
    .replaceAll(/[\s\S]/g, (character) => (character.charCodeAt(0) < 32 ? '' : character))
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '')
    .slice(0, 100);
  return /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(safe) ? '_' + safe : safe;
}

export function generatedPowerPointName(song: Song): string {
  const title = safeFilenamePart(song.title) || 'Untitled song';
  const firstLine = safeFilenamePart(firstAudienceLine(song) ?? '');
  if (!firstLine || comparableName(firstLine) === comparableName(title)) return `${title}.pptx`;
  return `${firstLine.slice(0, 70)} — ${title.slice(0, 70)}.pptx`;
}

const MAX_SLIDE_LINES = 6;

/** A repeat ending is a natural place to turn the slide when the block must split. */
function isAuthoredBreak(line: string): boolean {
  return /(?::\/|%)\s*(?:[x×]\s*\d+)?\s*$/i.test(line);
}

/**
 * Keep short blocks intact and divide long ones into balanced, readable slides.
 *
 * A hard six-line chunk made seven-line blocks look like `6 + 1`. The same content is
 * far easier to follow as `4 + 3`, and an authored repeat ending such as `:/ x3` is an
 * even better boundary when it falls near the balanced split.
 */
export function slideGroups(lines: string[]): string[][] {
  if (lines.length <= MAX_SLIDE_LINES) return lines.length > 0 ? [lines] : [];

  const pageCount = Math.ceil(lines.length / MAX_SLIDE_LINES);
  const groups: string[][] = [];
  let start = 0;

  for (let page = 0; page < pageCount; page++) {
    const pagesLeft = pageCount - page;
    if (pagesLeft === 1) {
      groups.push(lines.slice(start));
      break;
    }

    const remaining = lines.length - start;
    const idealEnd = start + Math.ceil(remaining / pagesLeft);
    const latestEnd = Math.min(start + MAX_SLIDE_LINES, lines.length - (pagesLeft - 1));
    const earliestEnd = Math.max(start + 1, lines.length - MAX_SLIDE_LINES * (pagesLeft - 1));
    const semantic = Array.from(
      { length: latestEnd - earliestEnd + 1 },
      (_, offset) => earliestEnd + offset,
    )
      .filter((end) => isAuthoredBreak(lines[end - 1] ?? ''))
      .sort((left, right) => Math.abs(left - idealEnd) - Math.abs(right - idealEnd))[0];
    // Do not create a visibly uneven page merely to honour a distant marker.
    const end =
      semantic !== undefined && Math.abs(semantic - idealEnd) <= 2 ? semantic : idealEnd;
    groups.push(lines.slice(start, end));
    start = end;
  }

  return groups;
}

/** Estimate a large point size that keeps every authored lyric row on one line. */
export function lyricFontSize(lines: string[]): number {
  const longest = Math.max(1, ...lines.map((line) => [...line].length));
  const horizontal = Math.floor(850 / (longest * 0.52));
  const vertical = Math.floor(455 / (Math.max(lines.length, 1) * 1.22));
  return Math.max(22, Math.min(52, horizontal, vertical));
}

/** Give short blocks with long rows more breathing room after their font is reduced. */
export function lyricLineSpacing(lines: string[], fontSize = lyricFontSize(lines)): number {
  return lines.length <= 4 && fontSize < 44 ? 1.35 : 1.1;
}

export interface PresentationOptions {
  repeatMode?: 'compact' | 'expanded';
  allowDraft?: boolean;
}

export function presentationPages(song: Song, options: PresentationOptions = {}): string[][] {
  const performed = resolvePerformedOrder(song);
  if (performed.issues.length && options.allowDraft !== true)
    throw new Error(`Review presentation arrangement: ${performed.issues.join('; ')}`);
  const pages: string[][] = [];
  for (let i = 0; i < performed.sections.length; i++) {
    const section = performed.sections[i]!;
    let count = 1;
    if (options.repeatMode === 'compact') {
      while (
        performed.sections[i + count]?.id === section.id &&
        JSON.stringify(performed.sections[i + count]!.lines) === JSON.stringify(section.lines)
      )
        count++;
    }
    const groups = slideGroups(section.lines).map((lines) => [...lines]);
    if (count > 1 && groups.length) {
      groups[0]![0] = '/: ' + groups[0]![0];
      const last = groups[groups.length - 1]!;
      last[last.length - 1] += ' :/' + (count > 2 ? ` x${count}` : '');
    }
    pages.push(...groups);
    i += count - 1;
  }
  if (pages.length && performed.issues.length)
    pages.unshift(['DRAFT', 'Review the song arrangement before presenting.']);
  return pages;
}

export async function generatePowerPoint(
  song: Song,
  options: PresentationOptions = {},
): Promise<Buffer> {
  const pages = presentationPages(song, options);
  if (!pages.length) throw new Error(`“${song.title}” has no Verse, Chorus, or Bridge lyrics.`);
  // PptxGenJS is deliberately loaded only when a deck is actually created. Importing
  // it with the HTTP server would make every lightweight API process pay its startup
  // cost even when the feature is never used.
  const { default: PptxGenJS } = await import('pptxgenjs');
  const pptx = new PptxGenJS();
  pptx.layout = 'LAYOUT_WIDE';
  pptx.author = 'Worship Archive';
  pptx.subject = song.title;
  pptx.title = song.title;
  pptx.company = 'Worship Archive';
  pptx.theme = {
    headFontFace: 'Arial',
    bodyFontFace: 'Arial',
  };

  pptx.defineSlideMaster({
    title: 'LYRICS',
    background: { color: '000000' },
    objects: [],
  });
  for (const lines of pages) {
    const slide = pptx.addSlide('LYRICS');
    slide.background = { color: '000000' };
    const fontSize = lyricFontSize(lines);
    const lineSpacingMultiple = lyricLineSpacing(lines, fontSize);
    slide.addText(lines.join('\n'), {
      x: 0.58,
      y: 0.45,
      w: 12.17,
      h: 6.6,
      fontFace: 'Arial',
      fontSize,
      color: 'FFFFFF',
      bold: true,
      fit: 'shrink',
      breakLine: false,
      margin: 0,
      align: 'center',
      valign: 'middle',
      lineSpacingMultiple,
      paraSpaceAfter: Math.max(
        4,
        Math.round(fontSize * (lineSpacingMultiple > 1.1 ? 0.3 : 0.16)),
      ),
    });
  }

  const data = (await pptx.write({ outputType: 'nodebuffer' })) as Buffer;
  return finishPresentationPackage(data);
}

export async function createPowerPoint(
  root: string,
  song: Song,
  options: PresentationOptions = {},
): Promise<PowerPointFile> {
  const absolute = resolve(root);
  mkdirSync(absolute, { recursive: true });
  const filePath = join(absolute, generatedPowerPointName(song));
  if (!existsSync(filePath)) {
    const data = await generatePowerPoint(song, options);
    try {
      await writePresentation(filePath, data, false);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  return { name: basename(filePath), relativePath: relative(absolute, filePath) };
}

export async function createMissingPowerPoints(
  root: string,
  songs: Song[],
  options: PresentationOptions = {},
): Promise<PowerPointReport> {
  const before = await findPowerPoints(root, songs);
  const failures = new Map<string, string>();
  for (const result of before.results) {
    if (result.status !== 'missing') continue;
    const song = songs.find((one) => one.id === result.songId);
    if (!song) continue;
    try {
      await createPowerPoint(root, song, options);
    } catch (error) {
      failures.set(result.songId, error instanceof Error ? error.message : String(error));
    }
  }
  const report = await findPowerPoints(root, songs);
  for (const result of report.results) {
    const failure = failures.get(result.songId);
    if (result.status === 'missing' && failure !== undefined) result.error = failure;
  }
  return report;
}

/** Resolve an API-supplied relative path without allowing it outside the folder. */
export function resolvePowerPointFile(root: string, candidate: string): string | null {
  const absoluteRoot = resolve(root);
  const full = resolve(absoluteRoot, candidate);
  const rel = relative(absoluteRoot, full);
  if (rel === '' || rel.startsWith(`..${sep}`) || rel === '..' || resolve(rel) === rel)
    return null;
  if (!existsSync(full) || !statSync(full).isFile()) return null;
  const physical = relative(realpathSync(absoluteRoot), realpathSync(full));
  if (physical === '..' || physical.startsWith(`..${sep}`) || resolve(physical) === physical)
    return null;
  if (!PRESENTATION_EXTENSIONS.has(extname(full).toLocaleLowerCase('en'))) return null;
  return full;
}

/** Preserve each source format when a browser downloads a presentation. */
export function presentationMimeType(path: string): string {
  const extension = extname(path).toLocaleLowerCase('en');
  const types: Record<string, string> = {
    '.ppt': 'application/vnd.ms-powerpoint',
    '.pps': 'application/vnd.ms-powerpoint',
    '.pot': 'application/vnd.ms-powerpoint',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    '.ppsx': 'application/vnd.openxmlformats-officedocument.presentationml.slideshow',
    '.potx': 'application/vnd.openxmlformats-officedocument.presentationml.template',
    '.pptm': 'application/vnd.ms-powerpoint.presentation.macroEnabled.12',
    '.ppsm': 'application/vnd.ms-powerpoint.slideshow.macroEnabled.12',
    '.potm': 'application/vnd.ms-powerpoint.template.macroEnabled.12',
    '.odp': 'application/vnd.oasis.opendocument.presentation',
    '.otp': 'application/vnd.oasis.opendocument.presentation-template',
    '.fodp': 'application/vnd.oasis.opendocument.presentation-flat-xml',
    '.key': 'application/vnd.apple.keynote',
    '.sxi': 'application/vnd.sun.xml.impress',
  };
  return types[extension] ?? 'application/octet-stream';
}
