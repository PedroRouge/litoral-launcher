//! Live data of a running server read from its console, and the safe way to copy its world while it
//! runs. Pure logic: the process is handled by `hosting`.

use std::collections::{BTreeSet, VecDeque};
use std::future::Future;
use std::time::Duration;

use tokio::sync::oneshot;

use crate::error::{Error, Result};
use crate::server_watch::{joined_player, left_player, server_message, valid_player_name};

/// Lag warnings older than this are forgotten.
pub const LAG_WINDOW_MS: u64 = 10 * 60 * 1000;
/// How long the answer to a `tick query` is waited for (and hidden from the console).
const QUERY_MS: u64 = 3_000;
const HOUR_MS: u64 = 60 * 60 * 1000;

/// What the console has said about the current process.
#[derive(Debug, Default)]
pub struct Health {
    players: BTreeSet<String>,
    lag: VecDeque<(u64, u64)>,
    tick_ms: Option<f32>,
    query_sent: Option<u64>,
}

impl Health {
    /// Reads a line. `true` when it answers our own `tick query` and should not be shown.
    pub fn observe(&mut self, line: &str, now: u64) -> bool {
        if let Some(p) = joined_player(line) {
            self.players.insert(p.to_string());
        } else if let Some(p) = left_player(line) {
            self.players.remove(p);
        }
        if let Some(behind) = lag_behind_ms(line) {
            self.lag.push_back((now, behind));
        }
        while self.lag.front().is_some_and(|(t, _)| now.saturating_sub(*t) >= LAG_WINDOW_MS) {
            self.lag.pop_front();
        }
        if self.query_sent.is_none_or(|t| now.saturating_sub(t) > QUERY_MS) {
            return false;
        }
        // The average comes on a second line of the same message, without a log header. Chat cannot
        // produce a line like that.
        if let Some(ms) = line.strip_prefix("Average time per tick: ").and_then(parse_ms) {
            self.tick_ms = Some(ms);
            return true;
        }
        let Some(msg) = server_message(line) else { return false };
        if msg.starts_with("Percentiles: ") {
            self.query_sent = None;
            return true;
        }
        msg.starts_with("The game is ") || msg.starts_with("Target tick rate: ")
    }

    pub fn players(&self) -> Vec<String> {
        self.players.iter().cloned().collect()
    }

    /// `(warnings in the last ten minutes, how far behind the latest one was)`.
    pub fn lag(&self, now: u64) -> (usize, Option<u64>) {
        let mut recent = self.lag.iter().filter(|(t, _)| now.saturating_sub(*t) < LAG_WINDOW_MS);
        (recent.clone().count(), recent.next_back().map(|(_, ms)| *ms))
    }

    /// Average milliseconds per tick from the last `tick query`.
    pub fn tick_ms(&self) -> Option<f32> {
        self.tick_ms
    }

    pub fn query_sent(&mut self, now: u64) {
        self.query_sent = Some(now);
    }
}

fn parse_ms(rest: &str) -> Option<f32> {
    let number = rest.split("ms").next()?.trim().replace(',', ".");
    number.parse().ok().filter(|n: &f32| n.is_finite() && *n >= 0.0)
}

/// Ticks per second that a tick time allows; vanilla never runs faster than 20.
pub fn tps(tick_ms: f32) -> f32 {
    if tick_ms <= 50.0 {
        20.0
    } else {
        1000.0 / tick_ms
    }
}

/// `tick query` arrived with Minecraft 1.20.3.
pub fn supports_tick_query(mc_version: &str) -> bool {
    let mut parts = mc_version.split(['.', '-']).map(|p| p.parse::<u32>().ok());
    let (major, minor) = (parts.next().flatten(), parts.next().flatten());
    let patch = parts.next().flatten().unwrap_or(0);
    match (major, minor) {
        (Some(1), Some(minor)) => minor > 20 || (minor == 20 && patch >= 3),
        (Some(major), Some(_)) => major > 1,
        _ => false,
    }
}

/// How far behind the server says it is in a "Can't keep up" warning.
pub fn lag_behind_ms(line: &str) -> Option<u64> {
    let rest = server_message(line)?.strip_prefix("Can't keep up!")?;
    rest.split("Running ").nth(1)?.split("ms").next()?.trim().parse().ok()
}

/// The answer to `save-all`: the world is on disk.
pub fn is_save_confirmation(line: &str) -> bool {
    matches!(server_message(line), Some("Saved the game" | "Saved the world"))
}

/// Console command of a panel button; the name is checked so nothing else can be typed through it.
pub fn player_command(action: &str, name: &str) -> Result<String> {
    if !matches!(action, "kick" | "op" | "deop") {
        return Err(Error::Invalid(format!("unknown player action: {action}")));
    }
    if !valid_player_name(name) {
        return Err(Error::Invalid(format!("\"{name}\" is not a valid player name")));
    }
    Ok(format!("{action} {name}"))
}

/// Whether the periodic copy is due: `since` is the start of the server or its last copy.
pub fn copy_due(hours: u32, since_ms: u64, now_ms: u64) -> bool {
    hours > 0 && now_ms.saturating_sub(since_ms) >= u64::from(hours) * HOUR_MS
}

/// Turns saving back on however the copy ends, including a cancelled or panicking task.
struct SaveOn<'a, F: Fn(&str) -> Result<()>>(&'a F);

impl<F: Fn(&str) -> Result<()>> Drop for SaveOn<'_, F> {
    fn drop(&mut self) {
        // Fails only when the process is gone, and then there is nothing to turn back on.
        let _ = (self.0)("save-on");
    }
}

/// Copies the world of a running server: saving is paused, the world is flushed to disk, and only
/// once the server confirms it does `copy` run. `saved` fires on that confirmation.
pub async fn copy_while_running<T>(
    type_line: impl Fn(&str) -> Result<()>,
    saved: oneshot::Receiver<()>,
    wait: Duration,
    copy: impl Future<Output = Result<T>>,
) -> Result<T> {
    let _restore = SaveOn(&type_line);
    type_line("save-off")?;
    type_line("save-all flush")?;
    match tokio::time::timeout(wait, saved).await {
        Ok(Ok(())) => copy.await,
        _ => Err(Error::Invalid("save_timeout: the server did not confirm that the world was saved".into())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    fn info(msg: &str) -> String {
        format!("[12:00:00] [Server thread/INFO]: {msg}")
    }

    #[test]
    fn players_and_lag_are_tracked() {
        let mut h = Health::default();
        for msg in ["Sam joined the game", "Alex joined the game", "<Sam> Alex left the game", "Sam left the game"] {
            h.observe(&info(msg), 0);
        }
        assert_eq!(h.players(), vec!["Alex".to_string()]);
        let warn = "[12:00:00] [Server thread/WARN]: Can't keep up! Is the server overloaded? Running 5003ms or 100 ticks behind";
        h.observe(warn, 1_000);
        assert_eq!(h.lag(2_000), (1, Some(5003)));
        assert_eq!(h.lag(1_000 + LAG_WINDOW_MS), (0, None));
        assert_eq!(lag_behind_ms(&info("<Bob> Can't keep up! Running 9ms")), None);
    }

    #[test]
    fn the_answer_to_our_tick_query_is_read_and_hidden() {
        let mut h = Health::default();
        let avg = "Average time per tick: 62.5ms (Target: 50.0ms)";
        assert!(!h.observe(avg, 0), "nobody asked: left in the console");
        h.query_sent(100);
        assert!(h.observe(&info("The game is running normally"), 110));
        assert!(h.observe(&info("Target tick rate: 20.0 per second."), 110));
        assert!(h.observe(avg, 110));
        assert!(h.observe(&info("Percentiles: P50: 1ms P95: 2ms P99: 3ms, sample: 100"), 110));
        assert!(!h.observe(&info("The game is running normally"), 111));
        assert_eq!(h.tick_ms(), Some(62.5));
        assert_eq!((tps(62.5), tps(3.0)), (16.0, 20.0));
    }

    #[test]
    fn tick_query_needs_1_20_3() {
        for v in ["1.20.3", "1.20.4", "1.21", "26.1"] {
            assert!(supports_tick_query(v), "{v}");
        }
        for v in ["1.20.2", "1.20", "1.16.5", "24w14a"] {
            assert!(!supports_tick_query(v), "{v}");
        }
    }

    #[test]
    fn only_valid_names_reach_the_console() {
        assert_eq!(player_command("kick", "Sam_1").unwrap(), "kick Sam_1");
        for bad in ["", "a b", "x\nstop", "@a", "waytoolongplayername"] {
            assert!(player_command("op", bad).is_err(), "{bad:?}");
        }
        assert!(player_command("ban", "Sam").is_err());
    }

    #[test]
    fn periodic_copies_follow_the_interval() {
        assert!(!copy_due(0, 0, 100 * HOUR_MS), "off");
        assert!(!copy_due(3, HOUR_MS, 4 * HOUR_MS - 1));
        assert!(copy_due(3, HOUR_MS, 4 * HOUR_MS));
    }

    #[test]
    fn save_confirmation_cannot_be_faked_by_chat() {
        assert!(is_save_confirmation(&info("Saved the game")));
        assert!(!is_save_confirmation(&info("<Bob> Saved the game")));
        assert!(!is_save_confirmation("Saved the game"));
    }

    async fn run(confirm: bool, copy: Result<u8>) -> (Result<u8>, Vec<String>) {
        let typed = RefCell::new(Vec::new());
        let (tx, rx) = oneshot::channel();
        let tx = RefCell::new(Some(tx));
        let out = copy_while_running(
            |line| {
                typed.borrow_mut().push(line.to_string());
                if confirm && line == "save-all flush" {
                    if let Some(tx) = tx.borrow_mut().take() {
                        let _ = tx.send(());
                    }
                }
                Ok(())
            },
            rx,
            Duration::from_millis(50),
            async { copy },
        )
        .await;
        (out, typed.into_inner())
    }

    #[tokio::test]
    async fn saving_is_turned_back_on_however_the_copy_ends() {
        let expected = ["save-off", "save-all flush", "save-on"];
        let (ok, typed) = run(true, Ok(7)).await;
        assert_eq!((ok.unwrap(), typed), (7, expected.map(String::from).to_vec()));
        let (failed, typed) = run(true, Err(Error::Invalid("disk_full".into()))).await;
        assert!(failed.is_err() && typed == expected);
        let (unconfirmed, typed) = run(false, Ok(1)).await;
        assert!(unconfirmed.unwrap_err().to_string().contains("save_timeout"), "no copy without confirmation");
        assert_eq!(typed, expected);
    }
}
