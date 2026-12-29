import { invoke } from '@tauri-apps/api/core';
import { emit, listen, type UnlistenFn } from '@tauri-apps/api/event';
import { useEffect, useRef, useState } from 'react';
import { CapturePill } from '@/components/CapturePill/CapturePill';
import { BootWithoutMainWindow } from '@/components/DictateWindow/BootWithoutMainWindow';
import { pillT } from '@/i18n';
import { apiClient } from '@/lib/api/client';
import type { FocusSnapshot } from '@/lib/api/types';
import { IS_LITE } from '@/lib/edition';
import { useCaptureRecordingSession } from '@/lib/hooks/useCaptureRecordingSession';
import { cn } from '@/lib/utils/cn';
import { dictationLog } from '@/lib/utils/dictationLog';

/** Rust's ``dictate:start`` payload. */
interface DictateStartPayload {
  focus: FocusSnapshot | null;
  /** ``command``: the voice-command chord (edit the selected text). */
  mode?: 'dictation' | 'command';
  /** Command only: the selection UIAutomation read; null when it couldn't. */
  selection?: string | null;
  /** Started by the hands-free (toggle) chord. */
  hands_free?: boolean;
}

/** Rust's ``dictate:restart`` payload: push-to-talk upgraded to another chord. */
interface DictateRestartPayload {
  hands_free?: boolean;
}

/**
 * Rust's ``dictate:stop`` payload: null from a chord release. Otherwise
 * ``escape`` (Esc), ``safety`` (the chord's keys are up but no release
 * came) or ``rebuild`` (the chords were re-armed while one was held).
 */
interface DictateStopPayload {
  source?: 'escape' | 'safety' | 'rebuild';
}

/** What rides along with one recording, from chord-start to paste. */
interface DictationContext {
  focus: FocusSnapshot | null;
  command: boolean;
  /** Command only: the selected text, once known. */
  selection?: Promise<string>;
}

/**
 * The selection a voice command works on: what UIAutomation read at
 * chord-start, or else a synthetic copy in the target app (Rust saves and
 * restores the clipboard around it). Started once and shared, so the copy
 * fired when the chord is released is the one the command waits for.
 */
function commandSelection(context: DictationContext): Promise<string> {
  if (!context.selection) {
    context.selection = context.focus
      ? invoke<string>('copy_selection', { focus: context.focus })
      : Promise.resolve('');
  }
  return context.selection;
}

const isWindows = typeof navigator !== 'undefined' && navigator.userAgent.includes('Windows');

/**
 * Line breaks as the target app expects them. Windows text controls read
 * CRLF from the clipboard; a bare LF (a multi-line shortcut) shows up as
 * nothing in classic edit controls, merging the lines.
 */
function toPlatformLineEndings(text: string): string {
  return isWindows ? text.replace(/\r?\n/g, '\r\n') : text;
}

/**
 * Floating dictate surface shown in a separate transparent Tauri window.
 * Mounted when the URL contains ``?view=dictate``. The main window bypasses
 * this branch and renders the full app shell.
 *
 * The pill surfaces for two independent cycles:
 *   1. User dictation — driven by ``dictate:start`` / ``dictate:stop``
 *      from the Rust hotkey monitor.
 *   2. Agent speech — driven by ``dictate:speak-start`` / ``dictate:speak-end``
 *      from the Rust ``speak_monitor`` (which owns the backend SSE stream).
 *      On speak-start we subscribe to this single generation's status SSE,
 *      then play ``/audio/{id}`` via a plain ``HTMLAudioElement`` when it
 *      lands. When the audio element's ``ended`` fires, we emit
 *      ``dictate:hide`` so Rust tucks the window away.
 */
const PASTE_SHORTCUT =
  typeof navigator !== 'undefined' && /mac/i.test(navigator.platform) ? '⌘V' : 'Ctrl+V';

export function DictateWindow() {
  // Force the host document chrome to be transparent so the Tauri window
  // takes on the pill's own shape.
  useEffect(() => {
    const prevHtml = document.documentElement.style.background;
    const prevBody = document.body.style.background;
    document.documentElement.style.background = 'transparent';
    document.body.style.background = 'transparent';
    return () => {
      document.documentElement.style.background = prevHtml;
      document.body.style.background = prevBody;
    };
  }, []);

  // Whether the recording in progress was stopped by a chord. A recording
  // that ends otherwise (the pill's stop button, Esc, the length cap, the
  // microphone going away or never opening) may leave a hands-free toggle
  // active in the Rust hotkey matcher, which then ignores push-to-talk until
  // the toggle chord is pressed again — so ``onRecordingOver`` resets it.
  const chordStoppedRef = useRef(false);

  // The snapshot of the focused UI element at chord-start, shipped over from
  // Rust on the ``dictate:start`` payload, rides along with that recording
  // as its context and comes back with its final text. A chord pressed
  // while the previous dictation is still refining has its own snapshot,
  // so each text is pasted where it was dictated.
  //
  // A voice command's result is pasted the same way: the target app still
  // has the text selected, so the paste replaces it.
  const session = useCaptureRecordingSession({
    // Chord dictations come in bursts: keep the microphone open in between.
    warmMicrophone: true,
    onRecordingOver: () => {
      if (!chordStoppedRef.current) invoke('reset_hotkey_state').catch(() => {});
    },
    getCommandSelection: (context) => commandSelection(context as DictationContext),
    onFinalText: async (text, _capture, allowAutoPaste, context) => {
      const focus = (context as DictationContext | null | undefined)?.focus ?? null;
      if (!allowAutoPaste) {
        dictationLog('paste skipped: auto-paste off');
        return;
      }
      if (!text.trim()) {
        dictationLog('paste skipped: empty text');
        return;
      }
      if (!focus) {
        // No window to return to (Linux has no focus capture yet): leave the
        // text on the clipboard and say so, instead of only the history.
        try {
          await invoke('copy_final_text', { text: toPlatformLineEndings(text) });
          dictationLog('paste skipped: no focus snapshot; text left on the clipboard');
          sessionRef.current.showNotice(
            pillT('captures.pill.notPasted', { shortcut: PASTE_SHORTCUT }),
            text,
          );
        } catch (err) {
          dictationLog(`paste skipped: no focus snapshot; copy failed: ${err}`);
        }
        return;
      }
      try {
        const outcome = await invoke<'pasted' | 'skipped' | 'copied'>('paste_final_text', {
          text: toPlatformLineEndings(text),
          focus,
        });
        if (outcome === 'copied') {
          // The target window couldn't be brought back; Rust left the text
          // on the clipboard and logged why.
          dictationLog('paste failed: text left on the clipboard');
          sessionRef.current.showNotice(
            pillT('captures.pill.notPasted', { shortcut: PASTE_SHORTCUT }),
            text,
          );
        } else {
          dictationLog(outcome === 'skipped' ? 'paste skipped: Voloz window' : 'paste ok');
        }
      } catch (err) {
        // Surface accessibility failures to the main window so it can prompt
        // the user to grant permission. Other errors stay swallowed —
        // the transcription still landed in the captures list.
        const msg = err instanceof Error ? err.message : String(err);
        dictationLog(`paste failed: ${msg}`);
        if (/accessibility/i.test(msg)) {
          emit('system:accessibility-missing').catch(() => {});
        }
        console.warn('[dictate] paste_final_text failed:', err);
      }
    },
  });

  // Route the chord events emitted from Rust into the session hook. Using a
  // ref so the `listen` effect only subscribes once — rebinding every render
  // would thrash the Tauri event bridge.
  const sessionRef = useRef(session);
  sessionRef.current = session;

  useEffect(() => {
    // Rust's global key hook stops a recording dictation on Esc.
    invoke('set_dictation_recording', { recording: session.isRecording }).catch(() => {});
  }, [session.isRecording]);

  // The recording in progress, so its chord release can start reading the
  // selection while the audio uploads.
  const currentContextRef = useRef<DictationContext | null>(null);

  // Hands-free (the toggle chord, or push-to-talk upgraded into it) runs
  // until the chord is pressed again; the pill says so, or an accidental
  // upgrade looks like a recording that won't stop.
  const [handsFree, setHandsFree] = useState(false);

  useEffect(() => {
    const unlistens: Promise<UnlistenFn>[] = [];
    unlistens.push(
      listen<DictateStartPayload>('dictate:start', (event) => {
        dictationLog(`dictate:start received (${event.payload?.mode ?? 'dictation'})`);
        chordStoppedRef.current = false;
        if (!sessionRef.current.canStart()) {
          dictationLog('start ignored: already recording');
          return;
        }
        setHandsFree(event.payload?.hands_free === true);
        const focus = event.payload?.focus ?? null;
        const command = event.payload?.mode === 'command';
        const uiaSelection = event.payload?.selection;
        const context: DictationContext = {
          focus,
          command,
          selection:
            command && typeof uiaSelection === 'string' ? Promise.resolve(uiaSelection) : undefined,
        };
        currentContextRef.current = context;
        sessionRef.current.startRecording(context, {
          source: command ? 'command' : 'dictation',
          targetApp: focus?.bundle_id ?? null,
          targetTitle: focus?.title ?? null,
        });
      }),
    );
    unlistens.push(
      listen<DictateStopPayload | null>('dictate:stop', (event) => {
        dictationLog(`dictate:stop received (${event.payload?.source ?? 'chord'})`);
        // Not a chord release: the chord state it may leave in keytap (a
        // toggle still on, keys it thinks are held) is reset when it ends.
        chordStoppedRef.current = !event.payload?.source;
        // A command chord just released: copy the selection now (once the
        // keys are up), while the instruction is being transcribed.
        const context = currentContextRef.current;
        currentContextRef.current = null;
        if (context?.command) {
          commandSelection(context).catch(() => {
            /* surfaced when the command awaits it */
          });
        }
        // Always forward: a release that lands while the mic is still
        // opening is held and applied once recording starts.
        sessionRef.current.stopRecording();
      }),
    );
    unlistens.push(
      listen<DictateRestartPayload | null>('dictate:restart', (event) => {
        // The recording goes on; only its mode changes.
        const next = event.payload?.hands_free === true;
        dictationLog(`dictate:restart received: mode ${next ? 'hands-free' : 'push-to-talk'}`);
        setHandsFree(next);
      }),
    );
    return () => {
      for (const p of unlistens) p.then((fn) => fn()).catch(() => {});
    };
  }, []);

  // --- Agent-speak cycle ---------------------------------------------------

  const [speaking, setSpeaking] = useState<{
    generationId: string;
    // Null while the backend is still generating audio; set to the
    // wall-clock timestamp when audio playback actually begins, so the
    // pill's elapsed counter only ticks while sound is coming out.
    startedAt: number | null;
  } | null>(null);
  const [speakElapsed, setSpeakElapsed] = useState(0);

  // Refs so handlers inside long-lived `listen()` callbacks can read the
  // latest state without re-subscribing on every render.
  const speakingRef = useRef<typeof speaking>(null);
  speakingRef.current = speaking;
  const statusSourceRef = useRef<EventSource | null>(null);
  const statusTimeoutRef = useRef<number | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  const clearStatusTimeout = () => {
    if (statusTimeoutRef.current !== null) {
      window.clearTimeout(statusTimeoutRef.current);
      statusTimeoutRef.current = null;
    }
  };

  const dismissSpeak = (id?: string) => {
    // Guard against a late dismiss targeting a stale cycle (a new speak
    // already started by the time audio.ended from the previous one fired).
    if (id && speakingRef.current && speakingRef.current.generationId !== id) return;
    statusSourceRef.current?.close();
    statusSourceRef.current = null;
    clearStatusTimeout();
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.src = '';
      audioRef.current = null;
    }
    setSpeaking(null);
  };

  const startSpeakPlayback = (generationId: string) => {
    const audio = new Audio(apiClient.getAudioUrl(generationId));
    audio.onended = () => dismissSpeak(generationId);
    audio.onerror = () => dismissSpeak(generationId);
    // The pill window stays hidden through the ~1 s generation wait so the
    // user doesn't see a silent pill. We surface it the moment audio
    // actually starts playing, and that's also when the elapsed counter
    // arms.
    audio.onplaying = () => {
      emit('dictate:show').catch(() => {});
      setSpeaking((prev) =>
        prev && prev.generationId === generationId ? { ...prev, startedAt: Date.now() } : prev,
      );
      setSpeakElapsed(0);
    };
    audioRef.current = audio;
    audio.play().catch((err) => {
      console.warn('[dictate] audio.play failed:', err);
      dismissSpeak(generationId);
    });
  };

  useEffect(() => {
    const unlistens: Promise<UnlistenFn>[] = [];

    // Rust emits the SSE payload as a JSON *string* (not a parsed object);
    // the payload shape for speak-start is
    // {generation_id, profile_name, source, client_id}.
    unlistens.push(
      listen<string>('dictate:speak-start', (event) => {
        let parsed: { generation_id?: string } = {};
        try {
          parsed = typeof event.payload === 'string' ? JSON.parse(event.payload) : {};
        } catch {
          return;
        }
        const id = parsed.generation_id;
        if (!id) return;

        // Tear down any previous cycle — last speak wins.
        dismissSpeak();

        setSpeaking({ generationId: id, startedAt: null });
        setSpeakElapsed(0);

        // Subscribe to this one generation's status. When it completes, the
        // `/audio/{id}` endpoint will serve the WAV we need to play.
        const source = new EventSource(apiClient.getGenerationStatusUrl(id));
        statusSourceRef.current = source;
        // Hard cap on how long the pill can sit in the 'speaking' state
        // without ever hearing back from the backend. Covers the case where
        // the gen row is deleted mid-flight (SSE 404s and EventSource silently
        // retries) or the backend goes away while a request is in flight.
        // Clears as soon as a real status event lands.
        clearStatusTimeout();
        statusTimeoutRef.current = window.setTimeout(() => {
          statusTimeoutRef.current = null;
          if (speakingRef.current?.generationId === id && !audioRef.current) {
            dismissSpeak(id);
          }
        }, 60_000);
        source.onmessage = (msg) => {
          try {
            const data = JSON.parse(msg.data) as { status?: string };
            if (data.status === 'completed') {
              clearStatusTimeout();
              source.close();
              if (statusSourceRef.current === source) statusSourceRef.current = null;
              startSpeakPlayback(id);
            } else if (data.status === 'failed' || data.status === 'not_found') {
              clearStatusTimeout();
              source.close();
              dismissSpeak(id);
            }
          } catch {
            // heartbeats / junk — ignore.
          }
        };
        source.onerror = () => {
          // EventSource auto-reconnects on transient drops; the timeout above
          // is the backstop for the case where it never recovers.
        };
      }),
    );

    // Speak-end from the backend is advisory: the authoritative dismiss is
    // `audio.ended`. But if generation failed or nothing ever triggered
    // playback, a short grace window followed by forced dismiss avoids a
    // stuck-visible pill.
    unlistens.push(
      listen<string>('dictate:speak-end', (event) => {
        let parsed: { generation_id?: string; status?: string } = {};
        try {
          parsed = typeof event.payload === 'string' ? JSON.parse(event.payload) : {};
        } catch {
          return;
        }
        if (parsed.status && parsed.status !== 'completed') {
          // Failed / cancelled — dismiss immediately.
          if (parsed.generation_id) dismissSpeak(parsed.generation_id);
          return;
        }
        // Completed: if audio never started (shouldn't happen, but guard),
        // auto-dismiss after 15 s so the pill never stays forever.
        const id = parsed.generation_id;
        window.setTimeout(() => {
          if (speakingRef.current?.generationId === id && !audioRef.current) {
            dismissSpeak(id);
          }
        }, 15_000);
      }),
    );

    return () => {
      for (const p of unlistens) p.then((fn) => fn()).catch(() => {});
      dismissSpeak();
    };
  }, []);

  // Advance the pill's elapsed-time label while audio is playing. Paused
  // during the pre-playback generation window (startedAt is null) so the
  // counter stays at 0:00 until sound actually starts.
  useEffect(() => {
    if (!speaking?.startedAt) return;
    const anchor = speaking.startedAt;
    const iv = window.setInterval(() => {
      setSpeakElapsed(Date.now() - anchor);
    }, 250);
    return () => window.clearInterval(iv);
  }, [speaking?.generationId, speaking?.startedAt]);

  // --- Effective pill state -----------------------------------------------

  const isSpeaking = Boolean(speaking);
  const effectiveState = isSpeaking ? 'speaking' : session.pillState;
  const effectiveElapsed = isSpeaking ? speakElapsed : session.pillElapsedMs;

  // When the pill cycle ends (no capture AND no speak), tell Rust to tuck
  // the window away. Rust owns the hide + park-off-screen + click-through
  // combo because calling hide() directly from JS has been unreliable for
  // transparent always-on-top windows on macOS.
  useEffect(() => {
    if (effectiveState === 'hidden') {
      emit('dictate:hide').catch(() => {});
    }
  }, [effectiveState]);

  return (
    <div
      // Lite: the window sits on the top edge of the screen and the pill
      // hangs from it like a notch.
      className={cn(
        'h-screen w-screen flex justify-center px-3',
        IS_LITE ? 'items-start' : 'items-center',
      )}
      style={{ background: 'transparent' }}
    >
      <BootWithoutMainWindow />
      {effectiveState !== 'hidden' ? (
        <CapturePill
          state={effectiveState}
          elapsedMs={effectiveElapsed}
          errorMessage={session.errorMessage}
          errorCopyText={session.errorCopyText}
          onDismiss={session.dismissError}
          onStop={session.isRecording ? session.stopRecording : undefined}
          stopTitle={pillT('captures.pill.stopEscTitle')}
          handsFree={handsFree}
          levelSource={session.recordingLevel}
          startCue={session.startCue}
          notch={IS_LITE}
        />
      ) : null}
    </div>
  );
}
