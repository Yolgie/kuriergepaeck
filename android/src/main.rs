//! Private JSON-lines I/O for the native harness. Stdout carries UI events, not diagnostics.

use futures::FutureExt;
use kuriergepaeck_poc::session::{self, Command, End, Event, Start};
use std::io::{self, BufRead, Write};
use std::panic::AssertUnwindSafe;

fn emit(event: Event) {
    let mut output = io::stdout().lock();
    if serde_json::to_writer(&mut output, &event).is_ok() {
        let _ = output.write_all(b"\n");
    }
}

fn main() {
    // Upstream 0.8.1 can panic on an unexpected socket EOF. Keep raw panic text private.
    std::panic::set_hook(Box::new(|_| {}));
    let stdin = io::stdin();
    let mut lines = stdin.lock().lines();
    let start = lines
        .next()
        .and_then(Result::ok)
        .and_then(|line| serde_json::from_str::<Start>(&line).ok());
    drop(lines);
    let Some(start) = start else {
        emit(Event::Closed {
            reason: End::InvalidInput,
        });
        return;
    };

    let (sender, receiver) = async_channel::bounded(8);
    std::thread::spawn(move || {
        for line in io::stdin().lock().lines().map_while(Result::ok) {
            if let Ok(command) = serde_json::from_str::<Command>(&line)
                && sender.send_blocking(command).is_err()
            {
                break;
            }
        }
    });
    let outcome =
        async_io::block_on(AssertUnwindSafe(session::run(start, receiver, emit)).catch_unwind());
    emit(Event::Closed {
        reason: outcome.unwrap_or(End::ConnectionLost),
    });
}
