//! 「暂停」 for work in the background: requests on their way are still
//! answered and kept, because they are paid for; no other one is sent.
//!
//! The run is wrapped in `scope`, and whatever it asks a service looks here
//! first, so no job needs a check of its own at every request.

use std::future::Future;

use tokio::sync::watch;

use crate::error::{AppError, AppResult};

tokio::task_local! {
    static PAUSED: watch::Receiver<bool>;
}

/// Runs `work` so that `paused` turning true ends its requests.
pub(crate) async fn scope<T>(paused: watch::Receiver<bool>, work: impl Future<Output = T>) -> T {
    // On the heap: these runs are deep, and a thread's stack is short.
    PAUSED.scope(paused, Box::pin(work)).await
}

/// Whether the work this is called from was paused.
pub(crate) fn is_paused() -> bool {
    PAUSED.try_with(|paused| *paused.borrow()).unwrap_or(false)
}

pub(crate) fn check() -> AppResult<()> {
    if is_paused() {
        return Err(AppError::Other("AI_REQUEST_CANCELLED".to_string()));
    }
    Ok(())
}

/// For the rest of something begun: what was paid for so far is worth nothing
/// without it, and it is a request or two.
pub(crate) async fn go_through<T>(work: impl Future<Output = T>) -> T {
    let (_never, paused) = watch::channel(false);
    scope(paused, work).await
}

/// Waits for the service's turn, but not past a pause.
pub(crate) async fn or_paused<T>(turn: impl Future<Output = AppResult<T>>) -> AppResult<T> {
    let paused = PAUSED.try_with(Clone::clone).ok();
    let pause = async move {
        if let Some(mut paused) = paused {
            if paused.wait_for(|paused| *paused).await.is_ok() {
                return;
            }
        }
        std::future::pending::<()>().await;
    };
    tokio::select! {
        biased;
        () = pause => Err(AppError::Other("AI_REQUEST_CANCELLED".to_string())),
        turn = turn => turn,
    }
}
