//! State machine adapted from keytap::chord 0.4.0 (jamiepine/keytap, MIT OR Apache-2.0).
//! Only registered keys are tracked. We repair missed releases before each
//! press, recover presses mislabeled as repeats, and wait for the entire
//! stop gesture to clear before accepting a new chord after a toggle.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use keytap::chord::{Chord, ChordEvent, ChordMode};
use keytap::{Event, EventKind, Key, RecvTimeoutError, Tap};

use crate::dictation_log;
use crate::hotkey_monitor::ChordAction;

/// A key pressed or repeated this recently is held, whatever the keyboard reads:
/// the worker can run after a quick tap is over. A lost release is far older.
const STALE_AFTER: Duration = Duration::from_millis(500);

type Binding = (ChordAction, Chord, ChordMode);

pub(crate) struct ChordMatcher {
    rx: mpsc::Receiver<ChordEvent<ChordAction>>,
    shutdown: Arc<AtomicBool>,
    worker: Option<JoinHandle<()>>,
}

impl ChordMatcher {
    pub(crate) fn new(registered: Vec<Binding>) -> Result<Self, keytap::Error> {
        let tap = Tap::new()?;
        let (tx, rx) = mpsc::channel();
        let shutdown = Arc::new(AtomicBool::new(false));
        let stop = shutdown.clone();
        let worker = thread::Builder::new()
            .name("voloz-chord".into())
            .spawn(move || {
                let mut state = MatcherState::new(registered);
                while !stop.load(Ordering::Relaxed) {
                    let event = match tap.recv_timeout(Duration::from_millis(50)) {
                        Ok(event) => event,
                        Err(RecvTimeoutError::Timeout) => continue,
                        Err(RecvTimeoutError::Disconnected) => break,
                    };
                    let dropped = state.process(event, physically_down, |ev| {
                        let _ = tx.send(ev);
                    });
                    for key in dropped {
                        dictation_log::log(&format!(
                            "[rust] hotkey: dropped {key:?}: thought held, but the keyboard reads it as up"
                        ));
                    }
                }
            })?;
        Ok(Self {
            rx,
            shutdown,
            worker: Some(worker),
        })
    }

    pub(crate) fn recv_timeout(
        &self,
        timeout: Duration,
    ) -> Result<ChordEvent<ChordAction>, RecvTimeoutError> {
        self.rx.recv_timeout(timeout).map_err(|err| match err {
            mpsc::RecvTimeoutError::Timeout => RecvTimeoutError::Timeout,
            mpsc::RecvTimeoutError::Disconnected => RecvTimeoutError::Disconnected,
        })
    }
}

impl Drop for ChordMatcher {
    fn drop(&mut self) {
        self.shutdown.store(true, Ordering::Relaxed);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

#[cfg(windows)]
pub(crate) fn physically_down(key: Key) -> bool {
    crate::key_codes::windows_vk(key).is_none_or(|vk| crate::synthetic_keys::any_key_down(&[vk]))
}

#[cfg(not(windows))]
pub(crate) fn physically_down(_key: Key) -> bool {
    true
}

/// The Windows hook can run before the incoming key's physical state updates.
/// Remove all other stale keys together so no intermediate subset can fire.
pub(crate) fn reconcile(
    held: &mut HashSet<Key>,
    incoming: Key,
    down: impl Fn(Key) -> bool,
) -> Vec<Key> {
    let mut dropped = Vec::new();
    held.retain(|&key| {
        if key == incoming || down(key) {
            return true;
        }
        dropped.push(key);
        false
    });
    dropped
}

struct MatcherState {
    registered: Vec<Binding>,
    chord_keys: HashSet<Key>,
    held: HashSet<Key>,
    /// When each chord key was last pressed or repeated.
    pressed_at: HashMap<Key, Instant>,
    /// Dropped keys the OS tap still believes held: their next press arrives
    /// as a repeat.
    lost: HashSet<Key>,
    active: Option<usize>,
    wait_for_release: bool,
}

impl MatcherState {
    fn new(registered: Vec<Binding>) -> Self {
        let chord_keys = registered
            .iter()
            .flat_map(|(_, chord, _)| chord.keys().copied())
            .collect();
        Self {
            registered,
            chord_keys,
            held: HashSet::new(),
            pressed_at: HashMap::new(),
            lost: HashSet::new(),
            active: None,
            wait_for_release: false,
        }
    }

    fn satisfied(&self, i: usize) -> bool {
        let chord = &self.registered[i].1;
        !chord.is_empty() && chord.keys().all(|k| self.held.contains(k))
    }

    fn longest_match(&self) -> Option<usize> {
        // max_by_key takes the last tie. Prefer the first registered chord.
        (0..self.registered.len())
            .rev()
            .filter(|&i| self.satisfied(i))
            .max_by_key(|&i| self.registered[i].1.len())
    }

    fn check_release(&mut self) {
        if self.wait_for_release && self.longest_match().is_none() {
            self.wait_for_release = false;
        }
    }

    fn process(
        &mut self,
        event: Event,
        down: impl Fn(Key) -> bool,
        mut emit: impl FnMut(ChordEvent<ChordAction>),
    ) -> Vec<Key> {
        let time = event.time;
        let mut dropped = Vec::new();
        let press = match event.kind {
            EventKind::KeyDown(key) | EventKind::KeyRepeat(key) => {
                let recent = |k| {
                    self.pressed_at
                        .get(&k)
                        .is_some_and(|&at| time.saturating_duration_since(at) < STALE_AFTER)
                };
                dropped = reconcile(&mut self.held, key, |k| recent(k) || down(k));
                self.lost.extend(&dropped);
                if !dropped.is_empty() {
                    self.check_release();
                    // A lost release can end a hold, never start a shorter chord.
                    if let Some(i) = self.active {
                        let (id, _, mode) = self.registered[i];
                        if mode == ChordMode::Momentary && !self.satisfied(i) {
                            emit(ChordEvent::End { id, time });
                            self.active = None;
                        }
                    }
                }
                if !self.chord_keys.contains(&key) {
                    return dropped;
                }
                self.pressed_at.insert(key, time);
                let was_lost = self.lost.remove(&key);
                let is_press = was_lost || matches!(event.kind, EventKind::KeyDown(_));
                if !is_press || !self.held.insert(key) {
                    return dropped;
                }
                Some(key)
            }
            EventKind::KeyUp(key) => {
                self.lost.remove(&key);
                if !self.held.remove(&key) {
                    return dropped;
                }
                self.check_release();
                if self.active.is_none() {
                    return dropped;
                }
                None
            }
        };
        if self.wait_for_release {
            return dropped;
        }
        if let Some(i) = self.active {
            let (id, chord, mode) = &self.registered[i];
            if *mode == ChordMode::Toggle {
                // A newly inserted member was absent just after reconciliation:
                // the toggle is rising exactly when this key completes it.
                if press.is_some_and(|key| chord.keys().any(|&k| key == k)) && self.satisfied(i) {
                    emit(ChordEvent::End { id: *id, time });
                    self.active = None;
                    // Releasing the stop gesture may uncover a shorter PTT chord.
                    self.wait_for_release = true;
                }
                return dropped;
            }
        }
        let best = self.longest_match();
        // A drop can leave a subset satisfied. A later press must actually
        // complete the winning chord to start it.
        if let (Some(key), Some(i)) = (press, best) {
            if !self.registered[i].1.keys().any(|&k| k == key) {
                return dropped;
            }
        }
        if self.active != best {
            if let Some(i) = self.active {
                emit(ChordEvent::End {
                    id: self.registered[i].0,
                    time,
                });
            }
            if let Some(i) = best {
                emit(ChordEvent::Start {
                    id: self.registered[i].0,
                    time,
                });
            }
            self.active = best;
        }
        dropped
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use ChordAction::{Command, PushToTalk as Ptt, ToggleToTalk as Toggle};
    use ChordMode::{Momentary, Toggle as Sticky};
    use EventKind::{KeyDown as Down, KeyRepeat as Repeat, KeyUp as Up};
    use Key::{AltLeft as Alt, ControlLeft as Ctrl, MetaLeft as Win, ShiftLeft as Shift, A, B};
    use Transition::{End, Start};

    fn matcher() -> MatcherState {
        MatcherState::new(vec![
            (Ptt, Chord::of([Ctrl, Win]), Momentary),
            (Toggle, Chord::of([Ctrl, Shift, Win]), Sticky),
            (Command, Chord::of([Ctrl, Alt, Win]), Momentary),
        ])
    }

    #[derive(Debug, PartialEq)]
    enum Transition {
        Start(ChordAction),
        End(ChordAction),
    }

    thread_local! {
        static NOW: Cell<Instant> = Cell::new(Instant::now());
    }

    /// One event a second after the last: `stale` keys read as up and are dropped.
    fn step(state: &mut MatcherState, kind: EventKind, stale: &[Key], expected: &[Transition]) {
        feed(state, kind, 1000, stale, stale, expected);
    }

    fn feed(
        state: &mut MatcherState,
        kind: EventKind,
        after_ms: u64,
        up: &[Key],
        stale: &[Key],
        expected: &[Transition],
    ) {
        let mut out = Vec::new();
        let time = NOW.get() + Duration::from_millis(after_ms);
        NOW.set(time);
        let dropped = state.process(
            Event { kind, time },
            |k| !up.contains(&k),
            |ev| {
                let (transition, at) = match ev {
                    ChordEvent::Start { id, time } => (Start(id), time),
                    ChordEvent::End { id, time } => (End(id), time),
                };
                assert_eq!(at, time);
                out.push(transition);
            },
        );
        assert_eq!(out, expected, "{kind:?}");
        assert_eq!(dropped.len(), stale.len());
        assert!(stale.iter().all(|k| dropped.contains(k)));
    }

    #[test]
    fn stale_win_does_not_turn_ctrl_into_a_press() {
        let mut s = matcher();
        step(&mut s, Down(Win), &[], &[]);
        step(&mut s, Down(Ctrl), &[Win], &[]);
        step(&mut s, Repeat(Win), &[], &[Start(Ptt)]);
        step(&mut s, Up(Win), &[], &[End(Ptt)]);
        step(&mut s, Up(Ctrl), &[], &[]);
    }

    #[test]
    fn all_stale_ptt_keys_can_be_pressed_again_as_repeats() {
        let mut s = matcher();
        step(&mut s, Down(Ctrl), &[], &[]);
        step(&mut s, Down(Win), &[], &[Start(Ptt)]);
        step(&mut s, Repeat(Ctrl), &[Win], &[End(Ptt)]);
        step(&mut s, Repeat(Win), &[], &[Start(Ptt)]);
    }

    #[test]
    fn a_key_just_pressed_is_kept_even_if_it_already_reads_as_up() {
        // A quick stop tap: Ctrl is up again by the time Win is handled.
        let mut s = toggle_on();
        for key in [Shift, Ctrl, Win] {
            step(&mut s, Up(key), &[], &[]);
        }
        step(&mut s, Down(Ctrl), &[], &[]);
        feed(&mut s, Down(Shift), 20, &[], &[], &[]);
        feed(&mut s, Down(Win), 20, &[Ctrl], &[], &[End(Toggle)]);
    }

    #[test]
    fn auto_repeat_keeps_a_key_recent() {
        let mut s = matcher();
        step(&mut s, Down(Win), &[], &[]);
        step(&mut s, Repeat(Win), &[], &[]);
        feed(&mut s, Down(Ctrl), 30, &[Win], &[], &[Start(Ptt)]);
    }

    #[test]
    fn a_repeat_is_a_press_only_after_a_lost_release() {
        // Linux: the key was already down when the matcher was built.
        let mut s = MatcherState::new(vec![(Ptt, Chord::of([Ctrl]), Momentary)]);
        step(&mut s, Repeat(Ctrl), &[], &[]);
        step(&mut s, Up(Ctrl), &[], &[]);
        step(&mut s, Down(Ctrl), &[], &[Start(Ptt)]);
        step(&mut s, Down(A), &[Ctrl], &[End(Ptt)]);
        step(&mut s, Up(Ctrl), &[], &[]);
        step(&mut s, Repeat(Ctrl), &[], &[]);
    }

    fn toggle_on() -> MatcherState {
        let mut s = matcher();
        step(&mut s, Down(Shift), &[], &[]);
        step(&mut s, Down(Ctrl), &[], &[]);
        step(&mut s, Down(Win), &[], &[Start(Toggle)]);
        s
    }

    #[test]
    fn all_stale_toggle_keys_end_only_on_the_last_repeat() {
        let mut s = toggle_on();
        step(&mut s, Repeat(Ctrl), &[Win, Shift], &[]);
        step(&mut s, Repeat(Shift), &[], &[]);
        step(&mut s, Repeat(Win), &[], &[End(Toggle)]);
    }

    #[test]
    fn dropping_stale_command_keys_cannot_start_a_shorter_chord() {
        let mut s = matcher();
        step(&mut s, Down(Alt), &[], &[]);
        step(&mut s, Down(Ctrl), &[], &[]);
        step(&mut s, Down(Win), &[], &[Start(Command)]);
        step(&mut s, Down(A), &[Alt], &[End(Command)]);
        step(&mut s, Up(A), &[], &[]);
        step(&mut s, Up(Win), &[], &[]);
    }

    #[test]
    fn unrelated_presses_reconcile_but_are_never_tracked_or_reported() {
        let mut s = matcher();
        step(&mut s, Down(Win), &[], &[]);
        step(&mut s, Down(A), &[Win], &[]);
        let dropped = s.process(
            Event {
                kind: Repeat(B),
                time: Instant::now(),
            },
            |_| panic!("probed a typed key"),
            |_| panic!("unexpected chord"),
        );
        assert!(dropped.is_empty());
    }

    #[test]
    fn toggle_stop_suppresses_every_release_order_until_the_next_press() {
        for order in [
            [Shift, Ctrl, Win],
            [Shift, Win, Ctrl],
            [Ctrl, Shift, Win],
            [Ctrl, Win, Shift],
            [Win, Ctrl, Shift],
            [Win, Shift, Ctrl],
        ] {
            let mut s = toggle_on();
            step(&mut s, Up(Shift), &[], &[]);
            step(&mut s, Down(Shift), &[], &[End(Toggle)]);
            step(&mut s, Down(A), &[], &[]);
            for key in order {
                step(&mut s, Repeat(key), &[], &[]);
                step(&mut s, Up(key), &[], &[]);
            }
            step(&mut s, Down(Ctrl), &[], &[]);
            step(&mut s, Down(Win), &[], &[Start(Ptt)]);
        }
    }

    #[test]
    fn toggle_stop_blocks_other_chords_while_ptt_is_still_held() {
        let mut s = toggle_on();
        step(&mut s, Up(Shift), &[], &[]);
        step(&mut s, Down(Shift), &[], &[End(Toggle)]);
        step(&mut s, Up(Shift), &[], &[]);
        step(&mut s, Down(Alt), &[], &[]);
        step(&mut s, Repeat(Ctrl), &[Alt, Win], &[]);
        step(&mut s, Repeat(Win), &[], &[Start(Ptt)]);
    }

    #[test]
    fn stale_shift_does_not_upgrade_ptt() {
        let mut s = matcher();
        step(&mut s, Down(Shift), &[], &[]);
        step(&mut s, Down(Ctrl), &[Shift], &[]);
        step(&mut s, Down(Win), &[], &[Start(Ptt)]);
    }

    #[test]
    fn dropping_two_stale_keys_cannot_expose_ptt() {
        let mut s = matcher();
        step(&mut s, Down(Alt), &[], &[]);
        step(&mut s, Down(Ctrl), &[], &[]);
        step(&mut s, Down(Win), &[], &[Start(Command)]);
        step(&mut s, Repeat(A), &[Win, Alt], &[End(Command)]);
        step(&mut s, Repeat(Win), &[], &[Start(Ptt)]);
    }

    #[test]
    fn dropping_a_key_cannot_restart_ptt_on_an_unrelated_registered_press() {
        let mut s = MatcherState::new(vec![
            (Ptt, Chord::of([Ctrl, Win]), Momentary),
            (Command, Chord::of([Ctrl, Win, Alt]), Momentary),
            (Toggle, Chord::of([Shift, A]), Sticky),
        ]);
        step(&mut s, Down(Alt), &[], &[]);
        step(&mut s, Down(Ctrl), &[], &[]);
        step(&mut s, Down(Win), &[], &[Start(Command)]);
        step(&mut s, Down(Shift), &[Alt], &[End(Command)]);
    }

    #[test]
    fn upgrade_uses_one_timestamp_and_toggle_suppresses_other_chords() {
        let mut s = matcher();
        step(&mut s, Down(Win), &[], &[]);
        step(&mut s, Down(Ctrl), &[], &[Start(Ptt)]);
        step(&mut s, Down(Shift), &[], &[End(Ptt), Start(Toggle)]);
        for kind in [
            Repeat(Shift),
            Up(Shift),
            Up(Ctrl),
            Up(Win),
            Down(Ctrl),
            Down(Win),
            Down(Alt),
            Up(Alt),
        ] {
            step(&mut s, kind, &[], &[]);
        }
        step(&mut s, Down(Shift), &[], &[End(Toggle)]);
    }

    #[test]
    fn longest_hold_wins_and_releasing_it_returns_to_the_shorter_one() {
        let mut s = matcher();
        step(&mut s, Down(Ctrl), &[], &[]);
        step(&mut s, Down(Win), &[], &[Start(Ptt)]);
        step(&mut s, Repeat(Win), &[], &[]);
        step(&mut s, Down(Alt), &[], &[End(Ptt), Start(Command)]);
        step(&mut s, Up(Alt), &[], &[End(Command), Start(Ptt)]);
        step(&mut s, Up(Ctrl), &[], &[End(Ptt)]);
        step(&mut s, Up(Win), &[], &[]);
    }

    #[test]
    fn empty_chords_never_match_and_the_first_equal_length_chord_wins() {
        let mut s = MatcherState::new(vec![
            (Toggle, Chord::of([]), Sticky),
            (Ptt, Chord::of([A]), Momentary),
            (Command, Chord::of([B]), Momentary),
        ]);
        step(&mut s, Down(A), &[], &[Start(Ptt)]);
        step(&mut s, Down(B), &[], &[]);
        step(&mut s, Up(A), &[], &[End(Ptt), Start(Command)]);
        step(&mut s, Up(B), &[], &[End(Command)]);
    }

    #[test]
    fn left_and_right_are_distinct_and_either_key_can_end_a_hold() {
        let mut s = matcher();
        step(&mut s, Down(Key::ControlRight), &[], &[]);
        step(&mut s, Down(Win), &[], &[]);
        step(&mut s, Down(Ctrl), &[], &[Start(Ptt)]);
        step(&mut s, Up(Ctrl), &[], &[End(Ptt)]);
        step(&mut s, Down(Ctrl), &[], &[Start(Ptt)]);
        step(&mut s, Up(Win), &[], &[End(Ptt)]);
    }
}
