// Postflop engine process around b-inary/postflop-solver (AGPL-3.0-or-later). Native front end of src/lib.rs.
//
// Protocol (JSON lines):
//   stdin line 1: the solve config (built by ../index.js).
//   stdout: {"type":"info",...}, {"type":"progress",...}, then {"type":"done","stats":{...}}.
//   mode "stats": the process exits after "done".
//   mode "full": the process then reads queries {"id":n,"path":[...]} and answers
//   {"id":n,"node":{...}} or {"id":n,"error":"..."} until stdin closes.
//   An export query {"id":n,"export":{...}} is answered with {"id":n,"node":{OGTO chunks, see src/export.rs}}.
//   Errors before "done": {"type":"error","error":"..."} and exit code 1.

use postflop_engine::{build, parse_request, Built, Request};
use serde_json::{json, Value};
use std::io::{self, BufRead, Write};
use std::sync::OnceLock;
use std::time::Instant;

fn emit(v: &Value) {
    let stdout = io::stdout();
    let mut s = stdout.lock();
    let _ = writeln!(s, "{}", v);
    let _ = s.flush();
}

fn fail(msg: &str) -> ! {
    emit(&json!({ "type": "error", "error": msg }));
    std::process::exit(1);
}

static T0: OnceLock<Instant> = OnceLock::new();
fn now_ms() -> f64 {
    T0.get_or_init(Instant::now).elapsed().as_secs_f64() * 1000.0
}

#[cfg(unix)]
fn peak_rss_bytes() -> u64 {
    unsafe {
        let mut ru: libc::rusage = std::mem::zeroed();
        if libc::getrusage(libc::RUSAGE_SELF, &mut ru) == 0 {
            let v = ru.ru_maxrss as u64;
            if cfg!(target_os = "macos") { v } else { v * 1024 }
        } else {
            0
        }
    }
}

// Windows: peak working set of this process (the same idea as ru_maxrss), from kernel32. No extra crate.
#[cfg(windows)]
fn peak_rss_bytes() -> u64 {
    #[repr(C)]
    struct ProcessMemoryCounters {
        cb: u32,
        page_fault_count: u32,
        peak_working_set_size: usize,
        working_set_size: usize,
        quota_peak_paged_pool_usage: usize,
        quota_paged_pool_usage: usize,
        quota_peak_non_paged_pool_usage: usize,
        quota_non_paged_pool_usage: usize,
        pagefile_usage: usize,
        peak_pagefile_usage: usize,
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentProcess() -> isize;
        fn K32GetProcessMemoryInfo(process: isize, counters: *mut ProcessMemoryCounters, cb: u32) -> i32;
    }
    unsafe {
        let mut c: ProcessMemoryCounters = std::mem::zeroed();
        c.cb = std::mem::size_of::<ProcessMemoryCounters>() as u32;
        if K32GetProcessMemoryInfo(GetCurrentProcess(), &mut c, c.cb) != 0 { c.peak_working_set_size as u64 } else { 0 }
    }
}

#[cfg(not(any(unix, windows)))]
fn peak_rss_bytes() -> u64 {
    0
}

// Exit when the parent (Node) dies, even if it was killed with SIGKILL: no orphan solver processes.
// Unix only (getppid changes when the parent dies). On Windows there is no such check: in "full" mode the process
// ends when stdin closes; in "stats" mode it ends when its solve ends (maxSeconds), so a killed parent can leave
// a solve running until then.
#[cfg(unix)]
fn exit_when_parent_dies() {
    let parent = unsafe { libc::getppid() };
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_millis(500));
        if unsafe { libc::getppid() } != parent {
            std::process::exit(2);
        }
    });
}

#[cfg(not(unix))]
fn exit_when_parent_dies() {}

fn main() {
    exit_when_parent_dies();
    let stdin = io::stdin();
    let mut lines = stdin.lock().lines();
    let first = match lines.next() {
        Some(Ok(l)) => l,
        _ => fail("no config on stdin"),
    };
    let cfg: Value = serde_json::from_str(&first).unwrap_or_else(|e| fail(&format!("bad config: {e}")));
    let t_start = now_ms();

    let threads = cfg["threads"].as_u64().unwrap_or(8).max(1) as usize;
    let _ = rayon::ThreadPoolBuilder::new().num_threads(threads).build_global();

    let mut solve = match build(&cfg, threads, t_start, &now_ms) {
        Ok(Built::Estimate(v)) => {
            emit(&v);
            return;
        }
        Ok(Built::Ready(s)) => s,
        Err(e) => fail(&e),
    };
    emit(&solve.info());
    let done = solve.run(&mut |v| emit(&v), &now_ms, &peak_rss_bytes);
    emit(&done);

    if solve.stats_only() {
        return;
    }
    for line in lines {
        let line = match line {
            Ok(l) => l,
            Err(_) => break,
        };
        if line.trim().is_empty() {
            continue;
        }
        let (id, res) = match parse_request(&line) {
            Ok(Request::Node(id, path)) => (id, std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| solve.node(&path)))),
            Ok(Request::Export(id, opts)) => (id, std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| solve.export(&opts)))),
            Err(answer) => {
                emit(&answer);
                continue;
            }
        };
        match res {
            Ok(Ok(node)) => emit(&json!({ "id": id, "node": node })),
            Ok(Err(e)) => emit(&json!({ "id": id, "error": e })),
            Err(_) => emit(&json!({ "id": id, "error": "solver panic on this node" })),
        }
    }
}
