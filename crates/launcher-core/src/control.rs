//! Pause and cancel for one running install. The downloader watches it; the install steps call
//! [`Control::check`] between phases so a cancelled install leaves through its normal error path
//! (which removes whatever it had half built).

use std::sync::Arc;

use tokio::sync::watch;

use crate::error::{Error, Result};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum State {
    Running,
    Paused,
    Cancelled,
}

#[derive(Debug, Clone)]
pub struct Control(Arc<watch::Sender<State>>);

impl Default for Control {
    fn default() -> Self {
        Self(Arc::new(watch::channel(State::Running).0))
    }
}

impl Control {
    /// Cancel wins over everything: a cancelled install is never paused or resumed again.
    fn set(&self, next: State) {
        self.0.send_if_modified(|s| {
            let change = *s != State::Cancelled && *s != next;
            if change {
                *s = next;
            }
            change
        });
    }

    pub fn pause(&self) {
        self.set(State::Paused);
    }

    pub fn resume(&self) {
        self.set(State::Running);
    }

    pub fn cancel(&self) {
        self.set(State::Cancelled);
    }

    pub fn is_cancelled(&self) -> bool {
        *self.0.borrow() == State::Cancelled
    }

    /// Error when the install was cancelled.
    pub fn check(&self) -> Result<()> {
        if self.is_cancelled() {
            Err(Error::Cancelled)
        } else {
            Ok(())
        }
    }

    /// Waits while paused; error when cancelled.
    pub async fn ready(&self) -> Result<()> {
        let mut rx = self.0.subscribe();
        // The sender lives in `self`, so waiting cannot fail; if it ever did, `check` decides.
        let _ = rx.wait_for(|s| *s != State::Paused).await;
        self.check()
    }

    /// Resolves as soon as the install is paused or cancelled.
    pub async fn interrupted(&self) {
        let mut rx = self.0.subscribe();
        let _ = rx.wait_for(|s| *s != State::Running).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn pause_waits_for_resume_and_cancel_is_final() {
        let c = Control::default();
        c.pause();
        let c2 = c.clone();
        let waiting = tokio::spawn(async move { c2.ready().await.is_ok() });
        tokio::task::yield_now().await;
        assert!(!waiting.is_finished());
        c.resume();
        assert!(waiting.await.unwrap());
        c.cancel();
        c.resume();
        c.pause();
        assert!(c.is_cancelled());
        assert!(c.ready().await.is_err());
    }
}
