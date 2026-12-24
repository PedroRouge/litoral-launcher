//! Planned restarts and world copies of a hosted server, saved beside it, and the arithmetic that
//! says when the next one is due. The process itself is handled by the app.

use std::path::{Path, PathBuf};

use chrono::{Days, NaiveTime, TimeZone};
use serde::{Deserialize, Serialize};

use crate::backups::{Retention, Store};
use crate::error::{Error, Result};
use crate::hosting;
use crate::paths::Paths;
use crate::util::write_atomic;

const FILE: &str = "litoral-schedule.json";
const HOUR_MS: u64 = 60 * 60 * 1000;
const MINUTE_MS: u64 = 60 * 1000;
/// A planned time missed by more than this (the PC was asleep) is skipped, not run late.
pub const LATE_MS: u64 = 5 * MINUTE_MS;
const MAX_TIMES: usize = 8;
const MAX_WARNINGS: usize = 6;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RestartMode {
    #[default]
    Off,
    /// At the given times of day, local time.
    Daily,
    /// Every so many hours since the server started.
    Interval,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Schedule {
    pub restart_mode: RestartMode,
    /// `HH:MM`, for [`RestartMode::Daily`].
    pub restart_times: Vec<String>,
    /// For [`RestartMode::Interval`].
    pub restart_every_hours: u32,
    /// Minutes before a restart at which players are told.
    pub warn_minutes: Vec<u32>,
    /// Copy the world while the server is down for the restart.
    pub backup_before_restart: bool,
    /// `HH:MM` times of an extra daily copy, besides the hourly interval of the server.
    pub backup_times: Vec<String>,
    /// Automatic copies kept per world.
    pub keep_auto: u32,
    /// Automatic copies older than this are removed, the newest one excepted; 0 = no limit.
    pub max_age_days: u32,
}

impl Default for Schedule {
    fn default() -> Self {
        Self {
            restart_mode: RestartMode::Off,
            restart_times: Vec::new(),
            restart_every_hours: 6,
            warn_minutes: vec![10, 5, 1],
            backup_before_restart: true,
            backup_times: Vec::new(),
            keep_auto: crate::backups::KEEP_AUTO as u32,
            max_age_days: 0,
        }
    }
}

fn parse_time(t: &str) -> Option<NaiveTime> {
    (t.len() == 5).then(|| NaiveTime::parse_from_str(t, "%H:%M").ok()).flatten()
}

fn clean_times(times: &[String]) -> Result<Vec<String>> {
    if let Some(bad) = times.iter().find(|t| parse_time(t).is_none()) {
        return Err(Error::auth("invalid_time", format!("\"{bad}\" is not a time like 04:30")));
    }
    let mut out = times.to_vec();
    out.sort();
    out.dedup();
    if out.len() > MAX_TIMES {
        return Err(Error::auth("invalid_schedule", format!("at most {MAX_TIMES} times of day")));
    }
    Ok(out)
}

impl Schedule {
    /// Checked and tidied; what gets saved.
    pub fn validated(mut self) -> Result<Self> {
        let bad = |what: &str| Error::auth("invalid_schedule", what);
        self.restart_times = clean_times(&self.restart_times)?;
        self.backup_times = clean_times(&self.backup_times)?;
        if self.restart_mode == RestartMode::Daily && self.restart_times.is_empty() {
            return Err(bad("choose at least one time of day"));
        }
        if !(1..=168).contains(&self.restart_every_hours) {
            return Err(bad("restarts go every 1 to 168 hours"));
        }
        self.warn_minutes.sort_unstable_by(|a, b| b.cmp(a));
        self.warn_minutes.dedup();
        if self.warn_minutes.len() > MAX_WARNINGS || self.warn_minutes.iter().any(|m| !(1..=60).contains(m)) {
            return Err(bad("warnings go from 1 to 60 minutes before, six at most"));
        }
        if !(1..=50).contains(&self.keep_auto) {
            return Err(bad("keep between 1 and 50 automatic copies"));
        }
        if self.max_age_days > 365 {
            return Err(bad("copies can be kept by age up to 365 days"));
        }
        Ok(self)
    }
}

impl Schedule {
    /// How many automatic world copies to keep, and for how long.
    pub fn retention(&self) -> Retention {
        Retention { keep_auto: self.keep_auto as usize, max_age_ms: u64::from(self.max_age_days) * 24 * HOUR_MS }
    }
}

/// The world copies of a server, kept as its schedule says.
pub fn store(paths: &Paths, id: &str) -> Result<Store> {
    let retention = read(&hosting::server_dir(paths, id)?).retention();
    Store::server(paths, id, retention)
}

fn file(server_dir: &Path) -> PathBuf {
    server_dir.join(FILE)
}

/// The saved schedule; the default one when there is none or it cannot be read.
pub fn read(server_dir: &Path) -> Schedule {
    std::fs::read(file(server_dir))
        .ok()
        .and_then(|b| serde_json::from_slice::<Schedule>(&b).ok())
        .and_then(|s| s.validated().ok())
        .unwrap_or_default()
}

pub async fn get(paths: &Paths, id: &str) -> Result<Schedule> {
    hosting::get(paths, id).await?;
    Ok(read(&hosting::server_dir(paths, id)?))
}

pub async fn set(paths: &Paths, id: &str, schedule: Schedule) -> Result<Schedule> {
    hosting::get(paths, id).await?;
    let schedule = schedule.validated()?;
    write_atomic(&file(&hosting::server_dir(paths, id)?), &serde_json::to_vec_pretty(&schedule)?).await?;
    Ok(schedule)
}

/// The first of these times of day after `now_ms`, in the zone `tz`.
pub fn next_daily<Z: TimeZone>(times: &[String], now_ms: u64, tz: &Z) -> Option<u64> {
    let now = tz.timestamp_millis_opt(i64::try_from(now_ms).ok()?).single()?;
    let today = now.date_naive();
    (0..=2u64)
        .filter_map(|days| today.checked_add_days(Days::new(days)))
        .flat_map(|day| times.iter().filter_map(move |t| Some(day.and_time(parse_time(t)?))))
        // A time skipped by a clock change does not exist that day.
        .filter_map(|local| tz.from_local_datetime(&local).earliest())
        .filter_map(|at| u64::try_from(at.timestamp_millis()).ok())
        .filter(|at| *at > now_ms)
        .min()
}

/// When the running server that started at `started_ms` should next restart.
pub fn next_restart<Z: TimeZone>(s: &Schedule, started_ms: u64, now_ms: u64, tz: &Z) -> Option<u64> {
    match s.restart_mode {
        RestartMode::Off => None,
        RestartMode::Daily => next_daily(&s.restart_times, now_ms, tz),
        RestartMode::Interval => {
            let step = u64::from(s.restart_every_hours.max(1)) * HOUR_MS;
            Some(started_ms + (now_ms.saturating_sub(started_ms) / step + 1) * step)
        }
    }
}

/// The minutes to announce now, if a warning point was crossed since the last call. `sent` keeps
/// the points already announced, so one set late says the real time left only once.
pub fn warning_due(warn_minutes: &[u32], sent: &mut Vec<u32>, remaining_ms: u64) -> Option<u64> {
    let crossed: Vec<u32> =
        warn_minutes.iter().copied().filter(|m| remaining_ms <= u64::from(*m) * MINUTE_MS && !sent.contains(m)).collect();
    if crossed.is_empty() || remaining_ms == 0 {
        return None;
    }
    sent.extend(crossed);
    Some(remaining_ms.div_ceil(MINUTE_MS))
}

#[cfg(test)]
mod tests {
    use chrono::{FixedOffset, Utc};

    use super::*;

    /// 2026-01-10 00:00:00 UTC
    const DAY: u64 = 1_768_003_200_000;

    fn times(t: &[&str]) -> Vec<String> {
        t.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn daily_times_roll_over_to_tomorrow_and_follow_the_zone() {
        let t = times(&["04:00", "16:30"]);
        assert_eq!(next_daily(&t, DAY, &Utc), Some(DAY + 4 * HOUR_MS));
        assert_eq!(next_daily(&t, DAY + 4 * HOUR_MS, &Utc), Some(DAY + 16 * HOUR_MS + 30 * MINUTE_MS), "strictly after");
        assert_eq!(next_daily(&t, DAY + 20 * HOUR_MS, &Utc), Some(DAY + 28 * HOUR_MS));
        let minus3 = FixedOffset::west_opt(3 * 3600).unwrap();
        assert_eq!(next_daily(&times(&["04:00"]), DAY, &minus3), Some(DAY + 7 * HOUR_MS));
        assert_eq!(next_daily(&[], DAY, &Utc), None);
    }

    #[test]
    fn intervals_count_from_the_start_and_off_plans_nothing() {
        let mut s = Schedule { restart_mode: RestartMode::Interval, restart_every_hours: 6, ..Schedule::default() };
        assert_eq!(next_restart(&s, DAY, DAY + 1, &Utc), Some(DAY + 6 * HOUR_MS));
        assert_eq!(next_restart(&s, DAY, DAY + 13 * HOUR_MS, &Utc), Some(DAY + 18 * HOUR_MS));
        s.restart_mode = RestartMode::Off;
        assert_eq!(next_restart(&s, DAY, DAY, &Utc), None);
    }

    #[test]
    fn each_warning_is_said_once() {
        let mut sent = Vec::new();
        let w = [10, 5, 1];
        assert_eq!(warning_due(&w, &mut sent, 11 * MINUTE_MS), None);
        assert_eq!(warning_due(&w, &mut sent, 10 * MINUTE_MS), Some(10));
        assert_eq!(warning_due(&w, &mut sent, 9 * MINUTE_MS), None);
        assert_eq!(warning_due(&w, &mut sent, 40_000), Some(1), "5 and 1 crossed together: said once");
        assert_eq!(warning_due(&w, &mut sent, 30_000), None);
    }

    #[test]
    fn schedules_are_checked_before_they_are_saved() {
        let ok = Schedule { restart_mode: RestartMode::Daily, restart_times: times(&["23:00", "04:00", "04:00"]), warn_minutes: vec![1, 10], ..Schedule::default() }.validated().unwrap();
        assert_eq!((ok.restart_times, ok.warn_minutes), (times(&["04:00", "23:00"]), vec![10, 1]));
        for bad in [
            Schedule { restart_mode: RestartMode::Daily, ..Schedule::default() },
            Schedule { backup_times: times(&["25:00"]), ..Schedule::default() },
            Schedule { backup_times: times(&["4:00"]), ..Schedule::default() },
            Schedule { restart_every_hours: 0, ..Schedule::default() },
            Schedule { warn_minutes: vec![0], ..Schedule::default() },
            Schedule { keep_auto: 0, ..Schedule::default() },
        ] {
            assert!(bad.clone().validated().is_err(), "{bad:?}");
        }
    }
}
