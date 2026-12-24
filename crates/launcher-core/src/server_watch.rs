//! What the console of a hosted server says (who joined, whether it is crashing) and when a crashed
//! server is started again. Pure logic: the process itself is handled by `hosting`.

use std::collections::VecDeque;
use std::time::Duration;

use crate::hosting::RunningServer;

/// Automatic restarts allowed inside [`RESTART_WINDOW_MS`].
pub const MAX_RESTARTS: usize = 3;
pub const RESTART_WINDOW_MS: u64 = 10 * 60 * 1000;

/// Remembers recent automatic restarts so a server that keeps crashing is left stopped.
#[derive(Debug, Default)]
pub struct RestartPolicy {
    restarts: VecDeque<u64>,
}

impl RestartPolicy {
    /// Asks for a restart at `now_ms`: the attempt number (from 1), or `None` when the limit is reached.
    pub fn try_restart(&mut self, now_ms: u64) -> Option<usize> {
        while self.restarts.front().is_some_and(|t| now_ms.saturating_sub(*t) >= RESTART_WINDOW_MS) {
            self.restarts.pop_front();
        }
        if self.restarts.len() >= MAX_RESTARTS {
            return None;
        }
        self.restarts.push_back(now_ms);
        Some(self.restarts.len())
    }
}

/// The message of a log line, without `[time] [thread/LEVEL] [logger]: `.
fn message(line: &str) -> Option<(&str, &str)> {
    if !line.starts_with('[') {
        return None;
    }
    line.split_once("]: ")
}

/// The player who just joined, if this line is the server announcing it. Chat cannot fake it: the
/// whole message must be the announcement, and chat messages start with `<name>`.
pub fn joined_player(line: &str) -> Option<&str> {
    announced(line, " joined the game")
}

/// The player who just left, under the same rules as [`joined_player`].
pub fn left_player(line: &str) -> Option<&str> {
    announced(line, " left the game")
}

/// A message the server itself printed (not chat, which starts with `<name>`).
pub(crate) fn server_message(line: &str) -> Option<&str> {
    let (head, msg) = message(line.trim_end())?;
    (head.contains("Server thread/") || short_level(head).is_some()).then_some(msg)
}

/// The level in the `[12:00:00 INFO` header Paper and Purpur print on their console.
fn short_level(head: &str) -> Option<&str> {
    let (time, level) = head.strip_prefix('[')?.split_once(' ')?;
    let clock = time.len() == 8 && time.bytes().enumerate().all(|(i, b)| if i == 2 || i == 5 { b == b':' } else { b.is_ascii_digit() });
    (clock && matches!(level, "INFO" | "WARN" | "ERROR")).then_some(level)
}

fn announced<'a>(line: &'a str, suffix: &str) -> Option<&'a str> {
    let (head, msg) = message(line.trim_end())?;
    if !head.contains("Server thread/INFO") && short_level(head) != Some("INFO") {
        return None;
    }
    let who = msg.strip_suffix(suffix)?;
    // A renamed account is announced as `New (formerly known as Old)`.
    let name = who.split_once(" (formerly known as ").map_or(who, |(n, _)| n);
    valid_player_name(name).then_some(name)
}

/// What can safely be typed as a player name in the console.
pub fn valid_player_name(name: &str) -> bool {
    (1..=16).contains(&name.len()) && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

/// The text of a line that only shows up when the server is going down on its own.
pub fn crash_marker(line: &str) -> Option<&str> {
    const START: [&str; 4] = [
        "Encountered an unexpected exception",
        "This crash report has been saved to",
        "**** FAILED TO BIND TO PORT",
        "Considering it to be crashed",
    ];
    let line = line.trim_end();
    let msg = message(line).map_or(line, |(_, m)| m);
    let fatal = START.iter().any(|s| msg.starts_with(s)) || msg.starts_with("java.lang.OutOfMemoryError");
    fatal.then_some(msg)
}

/// Whether an exit nobody asked for is a crash. A server stopped from inside the game by an operator
/// ends with code 0 and no fatal line.
pub fn is_crash(requested: bool, code: Option<i32>, fatal_line: bool) -> bool {
    !requested && (fatal_line || code != Some(0))
}

/// A server process that can be asked to save and stop.
pub trait Stoppable {
    fn stop(&self);
    fn is_running(&self) -> bool;
}

impl Stoppable for RunningServer {
    fn stop(&self) {
        RunningServer::stop(self);
    }

    fn is_running(&self) -> bool {
        RunningServer::is_running(self)
    }
}

/// Asks every server to save and stop and waits for them, without ever killing one. `preparing` tells
/// whether another is still on its way up. `false` when `max` passed and something is still there.
pub async fn stop_cleanly<T: Stoppable>(running: impl Fn() -> Vec<T>, preparing: impl Fn() -> bool, max: Duration) -> bool {
    for s in running() {
        s.stop();
    }
    let deadline = tokio::time::Instant::now() + max;
    while preparing() || running().iter().any(Stoppable::is_running) {
        if tokio::time::Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    #[derive(Clone)]
    struct Fake {
        up: Arc<AtomicBool>,
        obeys: bool,
    }

    impl Stoppable for Fake {
        fn stop(&self) {
            if self.obeys {
                self.up.store(false, Ordering::SeqCst);
            }
        }

        fn is_running(&self) -> bool {
            self.up.load(Ordering::SeqCst)
        }
    }

    #[tokio::test]
    async fn an_update_waits_for_a_clean_stop_and_gives_up_instead_of_killing() {
        let fake = |obeys| Fake { up: Arc::new(AtomicBool::new(true)), obeys };
        let short = Duration::from_millis(250);
        let good = fake(true);
        assert!(stop_cleanly(|| vec![good.clone()], || false, short).await);
        assert!(!good.is_running(), "it was asked to stop");

        let stuck = fake(false);
        assert!(!stop_cleanly(|| vec![stuck.clone()], || false, short).await);
        assert!(stuck.is_running(), "left alone, so nothing is cut off mid-save");

        assert!(!stop_cleanly(Vec::<Fake>::new, || true, short).await, "one still being prepared");
        assert!(stop_cleanly(Vec::<Fake>::new, || false, short).await);
    }

    #[test]
    fn three_restarts_in_ten_minutes_then_no_more_until_the_window_moves() {
        let mut p = RestartPolicy::default();
        assert_eq!([p.try_restart(0), p.try_restart(1_000), p.try_restart(2_000)], [Some(1), Some(2), Some(3)]);
        assert_eq!(p.try_restart(3_000), None);
        assert_eq!(p.try_restart(RESTART_WINDOW_MS - 1), None);
        assert_eq!(p.try_restart(RESTART_WINDOW_MS), Some(3), "the first one left the window");
        assert_eq!(p.try_restart(10 * RESTART_WINDOW_MS), Some(1));
    }

    #[test]
    fn joins_are_read_from_vanilla_and_loader_logs() {
        assert_eq!(joined_player("[12:00:00] [Server thread/INFO]: Steve joined the game"), Some("Steve"));
        assert_eq!(joined_player("[23Dec2026 12:00:00.000] [Server thread/INFO] [minecraft/MinecraftServer]: Alex_1 joined the game\r"), Some("Alex_1"));
        assert_eq!(joined_player("[12:00:00] [Server thread/INFO]: New (formerly known as Old) joined the game"), Some("New"));
    }

    #[test]
    fn the_paper_console_is_read_too() {
        assert_eq!(joined_player("[12:00:00 INFO]: Steve joined the game"), Some("Steve"));
        assert_eq!(left_player("[12:00:00 INFO]: Steve left the game"), Some("Steve"));
        assert_eq!(server_message("[12:00:00 INFO]: Saved the game"), Some("Saved the game"));
        assert!(server_message("[12:00:00 WARN]: Can't keep up!").is_some());
        for line in ["[12:00:00 INFO]: <Bob> Steve joined the game", "[12:00:00 INFO]: [Essentials] Steve joined the game", "[nope INFO]: Steve joined the game"] {
            assert_eq!(joined_player(line), None, "{line}");
        }
    }

    #[test]
    fn chat_and_commands_cannot_fake_a_join() {
        for line in [
            "[12:00:00] [Server thread/INFO]: <Bob> Steve joined the game",
            "[12:00:00] [Server thread/INFO]: <Bob> ]: Steve joined the game",
            "[12:00:00] [Server thread/INFO]: [Not Secure] <Bob> Steve joined the game",
            "[12:00:00] [Server thread/INFO]: [Server] Steve joined the game",
            "[12:00:00] [Server thread/INFO]: * Bob joined the game",
            "[12:00:00] [Server thread/INFO]: Steve left the game",
            "Steve joined the game",
            "> say Steve joined the game",
        ] {
            assert_eq!(joined_player(line), None, "{line}");
        }
    }

    #[test]
    fn only_unrequested_failures_count_as_crashes() {
        assert!(crash_marker("[12:00:00] [Server thread/ERROR]: Encountered an unexpected exception").is_some());
        assert!(crash_marker("java.lang.OutOfMemoryError: Java heap space").is_some());
        assert!(crash_marker("[12:00:00] [Server thread/INFO]: <Bob> Encountered an unexpected exception").is_none());
        assert!(is_crash(false, Some(1), false));
        assert!(is_crash(false, None, false));
        assert!(is_crash(false, Some(0), true), "vanilla can exit with 0 after a crash");
        assert!(!is_crash(false, Some(0), false), "/stop from the game");
        assert!(!is_crash(true, Some(1), true), "the user asked");
    }
}
