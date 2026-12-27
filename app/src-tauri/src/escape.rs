//! A player can take control while another app has focus. Only check the
//! physical Escape switch during a service-confirmed, revocable pet visit.
use momo_runtime::Runtime;
use std::time::{Duration, Instant};

const PAIR: Duration = Duration::from_secs(1);
const SAMPLE: Duration = Duration::from_millis(8);

#[derive(Default)]
struct Gesture {
    released: bool,
    first: Option<Instant>,
}

impl Gesture {
    fn sample(&mut self, state: i32, now: Instant) -> bool {
        match state {
            0 => self.released = true,
            1 if self.released => {
                self.released = false;
                if self.first.is_some_and(|t| now.duration_since(t) <= PAIR) {
                    return true;
                }
                self.first = Some(now);
            }
            // Held on entry, or still down since the last sample.
            1 => {}
            // A shortcut using Escape never counts as either press.
            _ => *self = Self::default(),
        }
        false
    }
}

unsafe extern "C" {
    fn momoCanCheckEscape() -> bool;
    fn momoEscapeState() -> i32;
}

async fn double_escape() {
    let mut gesture = Gesture::default();
    let mut preflight = Instant::now();
    loop {
        let now = Instant::now();
        if now >= preflight {
            // SAFETY: these Quartz queries take no externally supplied input,
            // use the physical HID state table, and do not call AppKit.
            if !unsafe { momoCanCheckEscape() } {
                gesture = Gesture::default();
                tokio::time::sleep(Duration::from_secs(1)).await;
                continue;
            }
            preflight = now + Duration::from_secs(1);
        }
        // SAFETY: as above. The native helper reads a single fixed switch.
        if gesture.sample(unsafe { momoEscapeState() }, now) {
            return;
        }
        tokio::time::sleep(SAMPLE).await;
    }
}

pub fn watch(runtime: Runtime) {
    let mut visits = runtime.desktop_visits();
    tauri::async_runtime::spawn(async move {
        loop {
            let visit = visits.borrow_and_update().clone();
            if let Some(visit) = visit {
                tokio::select! {
                    changed = visits.changed() => {
                        if changed.is_err() { return; }
                        continue;
                    }
                    _ = double_escape() => runtime.hand_back(visit),
                }
            }
            if visits.changed().await.is_err() {
                return;
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_two_distinct_presses_within_one_second_qualify() {
        // Exhaust short traces of up, down, and modified presses. Compare
        // sampled state against the timestamp of actual up→down transitions.
        let start = Instant::now();
        for interval in [8, 100, 250, 500, 501, 1100] {
            for mut pattern in 0..3_u32.pow(8) {
                let mut keys = [0; 8];
                for key in &mut keys {
                    *key = (pattern % 3) as i32 - 1;
                    pattern /= 3;
                }
                let expected = keys.windows(2).enumerate().any(|(a, pair)| {
                    pair == [0, 1]
                        && keys.windows(2).enumerate().skip(a + 1).any(|(b, next)| {
                            next == [0, 1]
                                && (b - a) * interval <= 1000
                                && !keys[a..=b].contains(&-1)
                        })
                });
                let mut gesture = Gesture::default();
                let actual = keys.iter().enumerate().any(|(i, &key)| {
                    gesture.sample(key, start + Duration::from_millis((i * interval) as u64))
                });
                assert_eq!(actual, expected, "{keys:?} interval {interval}");
            }
        }
    }
}
