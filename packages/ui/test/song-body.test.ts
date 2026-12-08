import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseChordPro, type CueStyle } from '@worship/core';
import { I18nProvider } from '../src/lib/i18n.js';
import { hasVisibleChordRow, SongBody } from '../src/components/SongBody.js';
import { cueAppearance, songSectionFontScale } from '../src/lib/cueAppearance.js';
import { readingColorStyle } from '../src/lib/readingColors.js';

describe('song line chord spacing', () => {
  it('does not reserve a chord row for a lyric-only line', () => {
    expect(
      hasVisibleChordRow({ chords: [], bass: [] }, { showChords: true, showBass: true }),
    ).toBe(false);
  });

  it('reserves the row only when a populated layer is visible', () => {
    const line = {
      chords: [{ at: 0, raw: 'G' }],
      bass: [{ at: 2, raw: 'E' }],
    };
    expect(hasVisibleChordRow(line, { showChords: true, showBass: false })).toBe(true);
    expect(hasVisibleChordRow(line, { showChords: false, showBass: true })).toBe(true);
    expect(hasVisibleChordRow(line, { showChords: false, showBass: false })).toBe(false);
  });
});

describe('song lyric indentation', () => {
  function renderLine(lyrics: string, showMusic: boolean) {
    const song = parseChordPro(`{title: Example}
{start_of_chorus: C1}
{x_indent: 1}
{x_bass: 3:F}
${lyrics}
{end_of_chorus}`);
    return renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(SongBody, {
          song,
          options: { showChords: showMusic, showBass: showMusic, transpose: 0, capo: 0 },
        }),
      ),
    );
  }

  it('keeps section and explicit line indents while removing padding typed before the lyric', () => {
    const html = renderLine('        [Am]A new song', false);
    expect(html).toContain('ml-[1.3em]');
    expect(html).toContain('padding-inline-start:1.5em');
    expect(html).not.toContain('>        </span>');
  });

  it('keeps visible pickup notes outside the wrapping lyric row and preserves anchors in words', () => {
    const html = renderLine(' [D]       [Am]A new song', true);
    expect(html).toMatch(/flex flex-wrap items-start"[^>]*>.*>D<.*>F<.*data-song-line-height=/);
    expect(html).toMatch(/>Am<\/span><span[^>]*>A <\/span>/);
  });

  it('removes the pickup space when its musical layers are hidden', () => {
    const html = renderLine(' [D]       [Am]A new song', false);
    expect(html).not.toContain('flex flex-wrap items-start');
    expect(html).not.toContain('>        </span>');
    expect(html).toContain('>A </span>');
  });
});

describe('song cue blocks', () => {
  it('gives every cue type its own colour in the full style', () => {
    const appearances = ['Intro', 'Instrumental', 'Solo', 'Note', 'Bridge'].map((type) =>
      cueAppearance(type),
    );
    expect(new Set(appearances.map((appearance) => appearance?.background)).size).toBe(5);
    expect(cueAppearance('Verse')).toBeNull();
  });

  it.each([
    ['full', 0.8],
    ['compact', 0.7],
    ['minimal', 0.6],
  ] as const)('scales only the four small cues in %s', (style, scale) => {
    for (const type of ['Intro', 'Instrumental', 'Note', 'Tag'] as const) {
      expect(songSectionFontScale(type, style)).toBe(scale);
    }
    for (const type of ['Verse', 'Chorus', 'PreChorus', 'Bridge', 'Ending', 'Solo'] as const) {
      expect(songSectionFontScale(type, style)).toBe(1);
    }
  });

  it('derives the cue edge from a custom fill and keeps a transparent override readable', () => {
    expect(readingColorStyle({ Bridge: '#3c74af', Solo: 'transparent' })).toMatchObject({
      '--reading-Bridge-edge': 'color-mix(in oklab, #3c74af 65%, var(--color-stage-fg))',
      '--reading-Bridge-ink': '#3c74af',
      '--reading-Solo-edge': 'transparent',
      '--reading-Solo-ink': 'var(--reading-lyrics, var(--color-stage-fg))',
    });
  });

  it('preserves legacy Minimal ink when editing a background and accepts explicit text ink', () => {
    const palette = { Bridge: '#3c74af', BridgeBackground: '#102030' };
    expect(readingColorStyle(palette)).toMatchObject({
      '--reading-Bridge-background': '#102030',
      '--reading-Bridge-ink': '#3c74af',
      '--reading-BridgeText': 'initial',
    });
    expect(readingColorStyle({ ...palette, BridgeText: '#ffeedd' })).toMatchObject({
      '--reading-Bridge-background': '#102030',
      '--reading-Bridge-ink': '#ffeedd',
      '--reading-BridgeText': '#ffeedd',
    });
    expect(readingColorStyle({ ...palette, BridgeText: null })).toMatchObject({
      '--reading-Bridge-ink': 'initial',
    });
  });
});

describe('performance markings', () => {
  const render = (cueStyle: CueStyle) => {
    const song = parseChordPro(`
{title: Example}
{x_block_singers: Women}
{x_repeat: 2}
{start_of_bridge: B1}
First phrase
{x_singers: Men}
Second phrase
{x_singers: All}
Third phrase
{end_of_bridge}
{start_of_verse: V1}
Other verse
{end_of_verse}
{x_type: Solo}
{start_of_verse: S1}
Guitar solo
{end_of_verse}
`);
    // Use the same section consecutively and again after the verse.
    song.arrangement = ['B1', 'B1', 'B1', 'V1', 'B1', 'S1'];
    return renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(SongBody, {
          song,
          arrangementView: true,
          options: {
            showChords: false,
            showBass: false,
            transpose: 0,
            capo: 0,
            cueStyle,
          },
        }),
      ),
    );
  };

  it.each(['full', 'compact', 'minimal'] as const)(
    'shows repeat counts beside each lyric run in %s',
    (style) => {
      const html = render(style);
      expect(html).toContain('Repeat section 3 times');
      expect(html).toContain('Repeat section 2 times');
      expect(html.match(/>First /g)).toHaveLength(2);
      expect(html).not.toMatch(/<h2[^>]*>[^<]*×/);
    },
  );

  it('inherits section singers and respects line assignments over section text', () => {
    const html = render('full');
    expect(html).toMatch(
      /color:var\(--reading-Women, var\(--color-singers-women\)\)[^>]*>.*?Women\. .*?>First /,
    );
    expect(html).toMatch(
      /color:var\(--reading-Men, var\(--color-singers-men\)\)[^>]*>.*?Men\. .*?>Second /,
    );
    expect(
      html.match(/color:var\(--reading-Women, var\(--color-singers-women\)\)/g),
    ).toHaveLength(2);
    expect(html).toMatch(
      /<section[^>]*color:var\(--reading-BridgeText,[^>]*>.*?color:var\(--reading-Men,/,
    );
  });

  it.each(['full', 'compact'] as const)(
    'uses independent section background and text colors in %s',
    (style) => {
      const html = render(style);
      expect(html).toContain(
        'background-color:var(--reading-Bridge-background, var(--color-cue-bridge-bg))',
      );
      expect(html).toContain(
        'background-color:var(--reading-Solo-background, var(--color-cue-solo-bg))',
      );
      expect(html).toContain('background-color:var(--reading-Verse-background, transparent)');
      expect(html).toMatch(
        /<section[^>]*color:var\(--reading-SoloText, var\(--reading-lyrics, var\(--color-stage-fg\)\)\)[^>]*>.*?Guitar /,
      );
    },
  );
  it('uses section ink without panels or headings in Minimal and keeps singer assignments', () => {
    const html = render('minimal');
    expect(html).toContain('color:var(--reading-Bridge-ink,');
    expect(html).toContain('color:var(--reading-Solo-ink,');
    expect(html).toContain('color:var(--reading-Men, var(--color-singers-men))');
    expect(html).not.toContain('<h2');
    expect(html).not.toContain('background-color:');
    expect(html).not.toContain('border-color:');
  });
});
