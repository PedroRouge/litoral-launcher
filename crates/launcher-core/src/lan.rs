//! Spots the port of a world opened to LAN in the output of a running game, so "share my world"
//! does not make the player type it.

use std::sync::LazyLock;

use regex::Regex;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LanEvent {
    Opened(u16),
    Closed,
}

/// Only the integrated server's own log lines. Anchored at the start: chat is printed by the render
/// thread after a `[CHAT]` tag, so what another player types can never match.
static SERVER_LINE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"^\[[^\]]{1,40}\] \[Server thread/INFO\](?: \[[^\]]{1,80}\])?:? (.*)$").ok()
});

pub fn scan_line(line: &str) -> Option<LanEvent> {
    let message = SERVER_LINE.as_ref()?.captures(line.trim_end())?.get(1)?.as_str();
    if message == "Stopping server" {
        return Some(LanEvent::Closed);
    }
    // "Started serving on N" since 1.13, "Started on N" before.
    let port = message.strip_prefix("Started serving on ").or_else(|| message.strip_prefix("Started on "))?;
    // The same floor as sharing: a system port is never a game.
    port.parse().ok().filter(|p| *p >= 1024).map(LanEvent::Opened)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_port_from_every_loader_format() {
        for line in [
            "[12:00:00] [Server thread/INFO]: Started serving on 54321",
            "[12:00:00] [Server thread/INFO] [minecraft/IntegratedServer]: Started serving on 54321",
            "[12Sep2024 10:00:00.000] [Server thread/INFO] [net.minecraft.client.server.IntegratedServer/]: Started serving on 54321\r",
            "[12:00:00] [Server thread/INFO]: Started on 54321",
        ] {
            assert_eq!(scan_line(line), Some(LanEvent::Opened(54321)), "{line}");
        }
        assert_eq!(scan_line("[12:00:00] [Server thread/INFO]: Stopping server"), Some(LanEvent::Closed));
    }

    #[test]
    fn chat_and_other_lines_do_not_count() {
        for line in [
            "[12:00:00] [Render thread/INFO]: [CHAT] [12:00:00] [Server thread/INFO]: Started serving on 5000",
            "[12:00:00] [Server thread/INFO]: <Alex> Started serving on 5000",
            "[12:00:00] [Server thread/INFO]: Started serving on 22",
            "[12:00:00] [Server thread/INFO]: Started serving on 99999",
            "Started serving on 5000",
        ] {
            assert_eq!(scan_line(line), None, "{line}");
        }
    }
}
