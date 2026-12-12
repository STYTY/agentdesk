//! 并发闸门。
//!
//! 之前「4 槽位」是 `active.len() % 4` 算出来的显示值，**没有限流作用**：
//! 突发 10 条消息就会起 10 个 ACP 会话，每个都是外部进程 + 一次模型调用。
//!
//! 这里用一个可阻塞的闸门把「排队」变成真的：
//!
//! ```text
//! 任务线程 → acquire(max)  ──有空位──▶ 开始跑（持 SlotGuard）
//!                │                        │
//!                └──没空位──▶ 等待 ──┐    └── 结束 drop → 唤醒等待者
//!                                    └───────┘
//! ```
//!
//! 用 `Mutex + Condvar` 而不是 tokio 的 `Semaphore`：任务本来就是
//! thread-per-job（`std::thread::spawn`），阻塞等待比改成异步小得多。

use std::sync::{Condvar, Mutex};
use std::time::{Duration, Instant};

#[derive(Default)]
struct State {
    running: usize,
    waiting: usize,
}

pub struct Gate {
    state: Mutex<State>,
    cv: Condvar,
}

/// 持有即占用一个槽位；drop 时释放并唤醒一个等待者。
pub struct SlotGuard<'a> {
    gate: &'a Gate,
    /// 0..max 的槽位序号（仅用于展示，不代表唯一资源）
    pub index: usize,
}

impl<'a> Drop for SlotGuard<'a> {
    fn drop(&mut self) {
        let mut st = self.gate.state.lock().unwrap();
        st.running = st.running.saturating_sub(1);
        drop(st);
        self.gate.cv.notify_one();
    }
}

impl Gate {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(State::default()),
            cv: Condvar::new(),
        }
    }

    /// 当前正在执行的任务数。
    pub fn running(&self) -> usize {
        self.state.lock().unwrap().running
    }

    /// 当前在等槽位的任务数。
    pub fn waiting(&self) -> usize {
        self.state.lock().unwrap().waiting
    }

    /// 阻塞获取槽位。`timeout` 内拿不到就返回 None（调用方应把任务标记为失败/排队超时）。
    ///
    /// `max` 由调用方每次传入，这样运行期改配置立刻生效。
    pub fn acquire(&self, max: usize, timeout: Duration) -> Option<SlotGuard<'_>> {
        let max = max.max(1);
        let deadline = Instant::now() + timeout;
        let mut st = self.state.lock().unwrap();

        if st.running >= max {
            st.waiting += 1;
            loop {
                let now = Instant::now();
                if now >= deadline {
                    st.waiting = st.waiting.saturating_sub(1);
                    return None;
                }
                let (guard, res) = self.cv.wait_timeout(st, deadline - now).unwrap();
                st = guard;
                if res.timed_out() && st.running >= max {
                    st.waiting = st.waiting.saturating_sub(1);
                    return None;
                }
                if st.running < max {
                    break;
                }
            }
            st.waiting = st.waiting.saturating_sub(1);
        }

        let index = st.running;
        st.running += 1;
        Some(SlotGuard {
            gate: self,
            index: index.min(max - 1),
        })
    }
}

impl Default for Gate {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    #[test]
    fn never_exceeds_the_limit() {
        let gate = Arc::new(Gate::new());
        let live = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));

        let mut handles = Vec::new();
        for _ in 0..8 {
            let g = Arc::clone(&gate);
            let l = Arc::clone(&live);
            let p = Arc::clone(&peak);
            handles.push(std::thread::spawn(move || {
                let slot = g.acquire(3, Duration::from_secs(5)).expect("slot");
                let now = l.fetch_add(1, Ordering::SeqCst) + 1;
                p.fetch_max(now, Ordering::SeqCst);
                std::thread::sleep(Duration::from_millis(30));
                l.fetch_sub(1, Ordering::SeqCst);
                assert!(slot.index < 3, "槽位序号必须在 0..max");
            }));
        }
        for h in handles {
            h.join().unwrap();
        }

        assert_eq!(
            peak.load(Ordering::SeqCst),
            3,
            "峰值并发必须正好等于上限（既不能超，也不该浪费）"
        );
        assert_eq!(gate.running(), 0, "全部结束后不能有泄漏");
        assert_eq!(gate.waiting(), 0);
    }

    #[test]
    fn times_out_instead_of_hanging_forever() {
        let gate = Gate::new();
        let _held = gate.acquire(1, Duration::from_secs(1)).expect("first");
        let started = Instant::now();
        let second = gate.acquire(1, Duration::from_millis(120));
        assert!(second.is_none(), "满了应超时返回，而不是永久阻塞");
        assert!(started.elapsed() >= Duration::from_millis(100));
    }

    #[test]
    fn releasing_wakes_a_waiter() {
        let gate = Arc::new(Gate::new());
        let held = gate.acquire(1, Duration::from_secs(1)).expect("first");

        let g = Arc::clone(&gate);
        let waiter = std::thread::spawn(move || {
            let s = g.acquire(1, Duration::from_secs(3));
            assert!(s.is_some(), "释放后等待者应拿到槽位");
        });

        std::thread::sleep(Duration::from_millis(80));
        drop(held);
        waiter.join().unwrap();
    }
}
