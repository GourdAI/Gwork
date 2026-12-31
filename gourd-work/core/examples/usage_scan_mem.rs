//! 内存实测：`sum_usage` 流式逐行读 vs 旧「整份 read_to_string」的峰值私有内存。
//!
//! 用户报障「桌面端消息加载瞬时 2G 内存」。归因发现内核主进程私有内存 2341MB，
//! 其中一条路径是用量统计：`sum_usage` 旧实现把整份 stream.ndjson（本机最大 81MB）
//! 一次性 read_to_string，再逐行 serde_json::from_str::<Value>。本 example 对同一批
//! 真实文件跑两种读法，用 Windows GetProcessMemoryInfo 读 PrivateUsage / PeakWorkingSet。
//!
//! **两种读法必须分进程跑**（`--mode=stream|whole`）：同进程里先跑的那种会把系统堆
//! 高水位抬上去，后跑的那种即便不申请大块也照样显示高占用，A/B 就失去意义。
//!
//! 运行：cargo run -p gourd-work-core --example usage_scan_mem -- --mode=stream <file...>
use std::path::Path;

#[cfg(windows)]
#[repr(C)]
struct ProcessMemoryCountersEx {
    cb: u32,
    page_fault_count: u32,
    peak_working_set_size: usize,
    working_set_size: usize,
    quota_peak_paged_pool: usize,
    quota_paged_pool: usize,
    quota_peak_nonpaged_pool: usize,
    quota_nonpaged_pool: usize,
    pagefile_usage: usize,
    peak_pagefile_usage: usize,
    private_usage: usize,
}

#[cfg(windows)]
#[link(name = "kernel32")]
extern "system" {
    fn GetCurrentProcess() -> isize;
    fn K32GetProcessMemoryInfo(process: isize, counters: *mut ProcessMemoryCountersEx, cb: u32) -> i32;
}

/// (private_mb, peak_working_set_mb, working_set_mb, ok)
#[cfg(windows)]
fn mem() -> (f64, f64, f64, bool) {
    unsafe {
        let mut c: ProcessMemoryCountersEx = std::mem::zeroed();
        c.cb = std::mem::size_of::<ProcessMemoryCountersEx>() as u32;
        let ok = K32GetProcessMemoryInfo(GetCurrentProcess(), &mut c, c.cb) != 0;
        let m = |v: usize| (v as f64 / 1048576.0 * 10.0).round() / 10.0;
        (
            m(c.private_usage),
            m(c.peak_working_set_size),
            m(c.working_set_size),
            ok,
        )
    }
}

#[cfg(not(windows))]
fn mem() -> (f64, f64, f64, bool) {
    (-1.0, -1.0, -1.0, false)
}

/// 旧实现：整份读进 String，再逐行解析（与改造前 sum_usage 同形）。
fn old_whole_buffer(path: &Path, sid: &str) -> gourd_work_core::session_usage::SessionUsageSum {
    let content = std::fs::read_to_string(path).unwrap_or_default();
    gourd_work_core::session_usage::scan_usage(&content, sid)
}

fn main() {
    let mut mode = String::from("stream");
    let mut files: Vec<String> = Vec::new();
    for a in std::env::args().skip(1) {
        if let Some(m) = a.strip_prefix("--mode=") {
            mode = m.to_string();
        } else {
            files.push(a);
        }
    }
    if files.is_empty() || (mode != "stream" && mode != "whole") {
        eprintln!("usage: usage_scan_mem --mode=stream|whole <stream.ndjson...>");
        std::process::exit(2);
    }
    let (p0, w0, _, ok) = mem();
    println!("mode={mode} api_ok={ok} baseline priv={p0}MB peakWS={w0}MB");
    let mut total_ms = 0u128;
    for f in &files {
        let p = Path::new(f);
        let sid = p
            .parent()
            .and_then(|d| d.file_name())
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default();
        let mb = std::fs::metadata(p).map(|m| m.len() as f64 / 1048576.0).unwrap_or(0.0);
        let t = std::time::Instant::now();
        let sum = if mode == "stream" {
            gourd_work_core::session_usage::sum_usage(p)
        } else {
            old_whole_buffer(p, &sid)
        };
        let ms = t.elapsed().as_millis();
        total_ms += ms;
        let (priv_mb, peak_ws, ws, _) = mem();
        println!(
            "{sid} file={mb:.1}MB {ms}ms priv={priv_mb}MB ws={ws}MB peakWS={peak_ws}MB in={}",
            sum.input_tokens()
        );
    }
    let (priv_mb, peak_ws, ws, _) = mem();
    println!("TOTAL mode={mode} files={} ms={total_ms} priv={priv_mb}MB ws={ws}MB peakWS={peak_ws}MB", files.len());
}