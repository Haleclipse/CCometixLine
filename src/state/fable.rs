//! The weekly Fable limit, shared between sessions. Only the companion mod
//! can read it, and a session may be without: it started before the mod was
//! installed, or sat idle until its bridge went out of date. The limit is the
//! account's, so the newest reading of any session holds for all of them.

use super::bridge::Bridge;
use super::{dir, read_json, write_json};
use crate::input::{Input, Window};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

/// An unchanged reading is saved again only this much later.
const SAVE_EVERY_MS: i64 = 60_000;

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
struct Reading {
    /// When the bridge it came from was written, in epoch milliseconds.
    read_at: i64,
    /// When the account's weekly limit for every model resets. Claude Code
    /// passes it to every session, so it tells whether the account is the same.
    week_reset: i64,
    used: f64,
    resets_at: f64,
}

impl Reading {
    fn window(&self) -> Window {
        Window {
            used_percentage: Some(self.used),
            resets_at: Some(self.resets_at),
        }
    }

    fn is_due_after(&self, kept: &Reading) -> bool {
        let wait = if (self.used, self.resets_at) == (kept.used, kept.resets_at) {
            SAVE_EVERY_MS
        } else {
            0
        };
        self.read_at > kept.read_at + wait
    }
}

/// The newest reading for the account whose week ends at `week_reset`.
fn newest(own: Option<Reading>, kept: Option<Reading>, week_reset: i64) -> Option<Reading> {
    own.into_iter()
        .chain(kept.filter(|k| k.week_reset == week_reset))
        .max_by_key(|r| r.read_at)
}

fn path() -> PathBuf {
    dir().join("fable.json")
}

/// The account's Fable limit: this session's reading, or a newer one another
/// session made. A session that doesn't know the weekly limit yet can't tell
/// whose reading it would show, so it has only its own.
pub fn observe(input: &Input, bridge: Option<&Bridge>) -> Option<Window> {
    let window = bridge.and_then(|b| b.limit("fable"));
    let week_reset = input
        .rate_limits
        .as_ref()
        .and_then(|r| r.seven_day.as_ref()?.resets_at);
    let Some(week_reset) = week_reset.map(|t| t as i64) else {
        return window.cloned();
    };
    let own = bridge.zip(window).and_then(|(b, w)| {
        Some(Reading {
            read_at: b.updated_at,
            week_reset,
            used: w.used_percentage?,
            resets_at: w.resets_at?,
        })
    });
    let kept: Option<Reading> = read_json(&path());
    if let Some(own) = own
        && kept.is_none_or(|k| own.is_due_after(&k))
    {
        let _ = write_json(&path(), &own);
    }
    newest(own, kept, week_reset).map(|r| r.window())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reading(read_at: i64, used: f64) -> Reading {
        Reading {
            read_at,
            week_reset: 1_791_000_000,
            used,
            resets_at: 1_791_000_000.0,
        }
    }

    #[test]
    fn the_newest_reading_of_the_account_holds() {
        let week = 1_791_000_000;
        let (old, new) = (reading(1_000, 60.0), reading(2_000, 70.0));
        // No mod in this session: another's reading.
        assert_eq!(newest(None, Some(new), week), Some(new));
        // An idle session's own is behind; a busy one's is ahead.
        assert_eq!(newest(Some(old), Some(new), week), Some(new));
        assert_eq!(newest(Some(new), Some(old), week), Some(new));
        // Another account's week ends at another time.
        assert_eq!(newest(None, Some(new), week + 3_600), None);
        assert_eq!(newest(None, None, week), None);
    }

    #[test]
    fn saves_what_is_new_and_repeats_the_rest_rarely() {
        let kept = reading(100_000, 60.0);
        assert!(reading(100_001, 61.0).is_due_after(&kept));
        assert!(!reading(99_999, 59.0).is_due_after(&kept));
        assert!(!reading(100_001, 60.0).is_due_after(&kept));
        assert!(reading(100_001 + SAVE_EVERY_MS, 60.0).is_due_after(&kept));
    }
}
