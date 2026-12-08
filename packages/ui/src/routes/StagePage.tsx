import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  DEFAULT_SONG_FONT_SIZE,
  DEFAULT_SONG_LINE_HEIGHT,
  MAX_FITTED_SONG_FONT_SIZE,
  layerReadingColors,
  preferredKeyName,
  resolveStageDisplay,
  semitonesBetween,
} from '@worship/core';
import { useSession } from '../lib/useSession.js';
import { useLiveSet, songAt } from '../lib/useLiveSet.js';
import {
  fittedSongOverflowClass,
  fittedSongStyle,
  useFitToScreen,
} from '../lib/useFitToScreen.js';
import { useStablePerformanceHeight } from '../lib/useStablePerformanceHeight.js';
import { setLanguageOverride, useT } from '../lib/i18n.js';
import { applyTheme } from '../lib/theme.js';
import { readingColorStyle, sectionPanelLayoutKey } from '../lib/readingColors.js';
import { usePrefs } from '../lib/settings.js';
import { clientDesktop, type ClientDesktopState } from '../lib/clientDesktop.js';
import { SongBody } from '../components/SongBody.js';
import { PerformanceInfo } from '../components/PerformanceInfo.js';
import { BeatLed } from '../components/BeatLed.js';
import { Logo } from '../components/Logo.js';
import { WaitingForLeader } from '../components/Waiting.js';
import { Sheet } from '../components/Sheet.js';
import { Button, Checkbox, IconButton, Input } from '../components/ui.js';
import { IconSettings } from '../components/icons.js';

/** What a screen uses when nobody has said otherwise: big, because it is read far away. */
export const STAGE_PREFERRED_FONT = 72;

/**
 * The stage display.
 *
 * Follows the leader exactly, with no local control — the legacy SongSlave, except it
 * is a URL rather than a separate program to install. Query parameters configure it
 * once: `?chords=0` for a singer's monitor, `?name=Ecran%20stânga` to label it in the
 * leader's device list.
 *
 * Deliberately chrome-free. Everything on this screen is either lyrics or a signal that
 * something is wrong, because anything else is a distraction on a platform.
 */
export function StagePage() {
  const screenFrame = useRef<HTMLDivElement>(null);
  useStablePerformanceHeight(screenFrame);
  const { t, lang } = useT();
  const [params] = useSearchParams();
  const native = useMemo(() => clientDesktop(), []);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [clientState, setClientState] = useState<ClientDesktopState | null>(null);
  const localShowChords = params.get('chords') !== '0';
  const showBass = params.get('bass') === '1';
  /*
    What this screen is called, if anything.

    Empty is a real answer and the common one — a hall with a single television has no
    reason to name it. The name matters when there are two: it is how the leader tells
    them apart in the connected list, and how a setting can be made for one of them
    without touching the other.

    Deliberately *not* a translated default. The leader can set a screen's language,
    which changes what `t('app.stage')` returns, which would change the name this screen
    reports, which would change which settings it matches — a screen flipping between
    two languages for ever. The name has to be a fact about the address, not about the
    interface.
  */
  const screen = params.get('name')?.trim() ?? '';
  const [screenName, setScreenName] = useState(screen);

  useEffect(() => {
    if (!native) return;
    void native.state().then((value) => {
      setClientState(value);
      setScreenName(value.name);
    });
  }, [native]);

  const { state, status, clockOffset, libraryRev, deviceId } = useSession(
    'stage',
    screen,
    true,
    params.get('device') ?? undefined,
  );
  const live = useLiveSet(state.active ? state.setId : null, libraryRev);
  const [prefs] = usePrefs();

  /*
    How this screen looks, as the leader set it.

    A stage display has nobody standing at it — it is a television on a bracket, and
    the person who can see that the text is too small from the back row is at the
    laptop. So the session carries these, and anything left unset here falls back to
    what this screen would have done on its own.
  */
  const stage = resolveStageDisplay(state, screen || null, deviceId);
  const cueStyle = stage.cueStyle ?? 'full';
  const showChords = stage.showChords ?? clientState?.showChords ?? localShowChords;
  const accidentalPreferences =
    state.host?.accidentalPreferences ?? prefs.accidentalPreferences;
  useEffect(() => {
    applyTheme(stage.theme ?? prefs.theme);
    return () => applyTheme(prefs.theme);
  }, [stage.theme, prefs.theme]);

  useEffect(() => {
    setLanguageOverride(stage.language);
    return () => setLanguageOverride(null);
  }, [stage.language]);

  const container = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const overflowNotice = useRef<HTMLParagraphElement>(null);

  const viewing = songAt(live.set, live.songs, state.itemIndex);

  // The whole song, always. The leader can no longer push a single section, so there is
  // nothing left here that could show the room less than it is singing.
  const song = viewing?.song ?? null;

  const performanceKey =
    state.performanceKey ??
    viewing?.item.keyOverride ??
    viewing?.song.performanceKey ??
    viewing?.song.writtenKey ??
    null;
  const capo = state.capo ?? viewing?.item.capoOverride ?? 0;
  const extraTranspose = useMemo(() => {
    const nativeKey = viewing?.song.performanceKey ?? viewing?.song.writtenKey;
    if (!nativeKey || !performanceKey) return -state.transpose;
    return (semitonesBetween(nativeKey, performanceKey) ?? 0) - state.transpose;
  }, [viewing, performanceKey, state.transpose]);

  const readingColors = layerReadingColors(prefs.readingColors, stage.readingColors);
  const fit = useFitToScreen(container, content, {
    keepVisibleWhileRefitting: true,
    song: state.output === 'cleared' ? null : song,
    overflowNotice,
    preferredFontPx: STAGE_PREFERRED_FONT,
    minFontPx: stage.minFontPx ?? DEFAULT_SONG_FONT_SIZE,
    maxFittedFontPx: stage.maxFontPx ?? MAX_FITTED_SONG_FONT_SIZE,
    key: `${song?.id}:${lang}:${showChords}:${showBass}:${cueStyle}:${extraTranspose}:${capo}:${performanceKey}:${state.transpose}:${stage.lineHeight}:${JSON.stringify(accidentalPreferences)}:${sectionPanelLayoutKey(readingColors, cueStyle)}`,
  });

  // A TV that sleeps mid-service is the single most visible failure this screen can have.
  useEffect(() => {
    let lock: WakeLockSentinel | null = null;
    const request = async (): Promise<void> => {
      try {
        lock = (await navigator.wakeLock?.request('screen')) ?? null;
      } catch {
        // Unsupported or denied; nothing useful to do or say.
      }
    };
    void request();
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') void request();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      void lock?.release().catch(() => undefined);
    };
  }, []);

  return (
    <div
      ref={screenFrame}
      className="stable-screen-height relative flex touch-pan-y flex-col overscroll-none bg-(--color-stage-bg)"
    >
      <div
        id="main"
        ref={container}
        style={
          {
            ...readingColorStyle(readingColors),
            '--color-chord-ink':
              stage.readingColors?.chords === null
                ? 'var(--color-chord)'
                : (stage.chordColor ?? prefs.chordColor ?? 'var(--color-chord)'),
          } as React.CSSProperties
        }
        className={`reading-surface min-h-0 flex-1 px-4 py-3 sm:px-5 ${fittedSongOverflowClass(
          fit.fits,
          false,
        )} ${state.output !== 'cleared' && !song ? 'flex items-center justify-center' : ''}`}
      >
        {state.output === 'cleared' ? null : song ? (
          <div
            key={`${song.id}:${fit.fontPx}:${fit.columns}:${fit.compactSpacing}:${fit.heightPx}`}
            ref={content}
            style={fittedSongStyle(fit)}
          >
            {showChords && (
              <PerformanceInfo
                cueStyle={cueStyle}
                performanceKey={preferredKeyName(performanceKey, accidentalPreferences)}
                transpose={state.transpose}
                capo={capo}
              />
            )}
            <SongBody
              song={song}
              options={{
                showChords,
                showBass,
                cueStyle,
                capo,
                transpose: extraTranspose,
                lineHeight: stage.lineHeight ?? DEFAULT_SONG_LINE_HEIGHT,
                accidentalPreferences,
              }}
            />
          </div>
        ) : (
          <div className="flex items-center justify-center">
            {live.set ? (
              /* A service is running and the leader is between songs. The mark alone:
                 naming the state would be a caption on a wall about nothing. */
              <Logo className="h-20 text-(--color-chord) opacity-25" />
            ) : (
              <WaitingForLeader />
            )}
          </div>
        )}
      </div>

      {!fit.fits && state.output !== 'cleared' && song && (
        <p
          ref={overflowNotice}
          role="status"
          className="shrink-0 border-t border-(--color-line) px-4 py-1.5 text-center text-xs font-medium text-(--color-cue-intro)"
        >
          {t('stage.doesNotFit')}
        </p>
      )}

      <div
        className={`pointer-events-none absolute right-4 flex items-center gap-3 ${
          !fit.fits && state.output !== 'cleared' && song ? 'bottom-10' : 'bottom-3'
        }`}
      >
        {showChords && <BeatLed state={state} clockOffset={clockOffset} />}
        {status !== 'live' && (
          <span
            className="rounded-full px-2 py-0.5 text-xs"
            style={{ background: 'oklch(62% 0.21 25)', color: 'white' }}
          >
            {status === 'connecting' ? t('status.reconnecting') : t('status.offline')}
          </span>
        )}
        {native && (
          <span
            className={`pointer-events-auto transition-opacity hover:opacity-100 ${
              settingsOpen ? 'opacity-100' : 'opacity-10'
            }`}
          >
            <IconButton
              size="sm"
              variant="ghost"
              label={t('settings.title')}
              onClick={() => setSettingsOpen(true)}
            >
              <IconSettings size={15} />
            </IconButton>
          </span>
        )}
      </div>

      {settingsOpen && clientState && native && (
        <Sheet title={t('settings.title')} onClose={() => setSettingsOpen(false)}>
          <div className="grid gap-4">
            <label className="grid gap-1 text-sm">
              <span className="text-(--color-muted)">{t('band.yourName')}</span>
              <Input
                value={screenName}
                required
                onChange={(event) => setScreenName(event.target.value)}
              />
            </label>
            <Button
              className="justify-self-start"
              disabled={!screenName.trim()}
              onClick={() => {
                if (!screenName.trim()) return;
                void native.updateSettings({ name: screenName.trim() }).then(setClientState);
              }}
            >
              {t('app.save')}
            </Button>
            <StageSetting
              checked={clientState.showChords}
              label={t('settings.showChords')}
              onChange={(showChords) => {
                void native.updateSettings({ showChords }).then(setClientState);
              }}
            />
            <StageSetting
              checked={clientState.autoStart}
              label={t('settings.autoStart')}
              onChange={(autoStart) => {
                void native.updateSettings({ autoStart }).then(setClientState);
              }}
            />
            <StageSetting
              checked={clientState.fullscreen}
              label={t('settings.fullscreen')}
              onChange={(fullscreen) => {
                void native.updateSettings({ fullscreen }).then(setClientState);
              }}
            />
            <StageSetting
              checked={clientState.preventSleep}
              label={t('settings.preventSleep')}
              onChange={(preventSleep) => {
                void native.updateSettings({ preventSleep }).then(setClientState);
              }}
            />
            <div className="mt-3 px-1">
              <Button className="w-full" variant="danger" onClick={() => void native.quit()}>
                {t('settings.quitApp')}
              </Button>
            </div>
          </div>
        </Sheet>
      )}
    </div>
  );
}

function StageSetting({
  checked,
  label,
  onChange,
}: {
  checked: boolean;
  label: string;
  onChange: (value: boolean) => void;
}) {
  return (
    <label className="flex items-start gap-2 text-sm">
      <Checkbox
        className="mt-0.5"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span className="min-w-0">{label}</span>
    </label>
  );
}
