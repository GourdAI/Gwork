//! Tauri build script.
//!
//! Must exist: `Cargo.toml` declares `[build-dependencies] tauri-build`, and
//! without this file `tauri_build::build()` never runs, so neither the context
//! (`generate_context!`) nor the ACL manifest is generated and compilation fails.
//!
//! ## Why the commands must be declared explicitly
//!
//! Tauri v2 only auto-generates `allow-<cmd>` / `deny-<cmd>` permissions for
//! commands registered through `AppManifest::commands(...)`. A bare
//! `tauri_build::build()` registers none, so `capabilities/default.json`
//! referencing `allow-get-kernel-port` fails the build with
//! "Permission allow-get-kernel-port not found".
//!
//! **When adding a `#[tauri::command]`, also add its snake_case name below** —
//! otherwise the command is silently rejected by the ACL at runtime (the invoke
//! promise rejects, and because every frontend call site is guarded it looks like
//! the feature simply does nothing).
//!
//! ## bundle.resources
//!
//! There is one entry: `../build/extraResources/kernels/` → `extraResources/kernels/`,
//! carrying the Linux kernel binaries the remote-workspace deploy chain ships
//! (see `.github/workflows/build-gourd-work.yml`'s `kernel-assets` job and
//! `paths.rs::remote_kernel_candidates`). It is deliberately small — a couple of
//! static ELF binaries — not the ~150 MB JRE+jar tree the Java-backed shell
//! bundled, so the read-only-file unlocking workaround that shell needed still
//! does not apply here.
//!
//! `tauri_build` validates that source path at **compile** time, so it must exist
//! for even `cargo check`/`cargo test` to run. `main()` below creates it (empty)
//! before `try_build`; CI fills it via `download-artifact` before bundling, and a
//! plain local build still succeeds with nothing bundled (remote deploy then reports
//! "kernel asset not found" at connect time rather than the build breaking).
//! `desktop/build/` is git-ignored: only CI ever puts files in it.

/// Every custom command exposed to the frontend, in snake_case, matching the
/// `tauri::generate_handler!` list in `src/lib.rs` one-for-one.
const COMMANDS: &[&str] = &[
    // kernel addressing (the page is served from tauri.localhost, so the
    // frontend needs the in-process kernel's absolute origin)
    "get_kernel_port",
    "get_kernel_origin",
    "get_workspace",
    "get_app_version",
    // boot gate
    "get_backend_state",
    "get_backend_detail",
    // window / titlebar
    "set_window_title",
    // custom-drawn window controls (Windows/Linux run with decorations off, so
    // minimize/maximize/close are driven from the frontend through these)
    "window_minimize",
    "window_toggle_maximize",
    "window_close",
    "window_get_chrome",
    // native pickers
    "pick_directory",
    "pick_file",
    // open a local folder in the system file manager (sidebar project menu)
    "open_local_folder",
    // ─── 远程工作区（remote/ 子系统）───────────────────────────────────
    // 与 src/remote/mod.rs 的 #[tauri::command] 一一对应，共 9 个。
    //
    // 【移植修正】旧壳（gourd-ai-tauri）的 build.rs COMMANDS 与
    // capabilities/default.json 都漏登了 remote_forget_host，而前端
    // app-remote.js:422 确实调用它 —— 指纹拒绝后的「忘记该主机」入口在旧壳
    // 下被 ACL 静默拒绝（invoke reject，前端 catch 后无提示）。此处补齐。
    "remote_connect",
    "remote_disconnect",
    "remote_reconnect",
    "remote_state",
    "remote_list",
    "remote_forget_host",
    "remote_mirror_sync",
    "remote_bind_scope",
    "remote_wsl_list",
    // ─── 账号登录态（auth.rs）────────────────────────────────────────
    // 与 src/lib.rs 的 generate_handler! 一一对应；漏登会被 ACL 静默拒绝。
    "auth_status",
    "auth_login",
    "auth_register",
    "auth_send_code",
    "auth_config",
    "auth_captcha_required",
    "auth_captcha_challenge",
    "auth_captcha_verify",
    "auth_logout",
    "auth_refresh",
    "auth_self",
    "auth_subscription_plans",
    "auth_subscription_self",
    "auth_topup_info",
    "auth_site_status",
    "auth_subscription_balance_pay",
    "auth_subscription_checkout",
    "auth_official_refresh",
    // ─── 设备中转（device_link.rs）──────────────────────────────────
    // 移动端串联的状态查询命令；start/stop 由 auth 生命周期内部驱动。
    "device_link_status",
    // ─── 自动更新（updater.rs）───────────────────────────────────────
    // 与 src/lib.rs 的 generate_handler! 一一对应；漏登会被 ACL 静默拒绝，
    // 表现为「检查更新按钮点了没反应」而非报错。
    "updater_get_version",
    "updater_get_state",
    "updater_check",
    "updater_download",
    "updater_install",
    // ─── 系统通知（notify.rs）────────────────────────────────────────
    // 任务收尾提醒；前端经 __GOURD_IPC__.notifyTaskFinished 调用，窗口未聚焦时才触发。
    "notify_task_finished",
];

fn main() {
    // `tauri_build` validates every `bundle.resources` source path at **compile**
    // time — not just when bundling — so `cargo check/test/build -p gourd-work-desktop`
    // panics with "resource path `..\build\extraResources\kernels` doesn't exist"
    // unless that directory is present. The remote kernel assets land there via CI's
    // `download-artifact`, but a plain local build (and every `cargo test`, which never
    // downloads them) must still compile.
    //
    // Creating it here — before `try_build` — is the fix, because build.rs is the one
    // choke point every build path goes through. Doing it in `tauri.conf.json`'s
    // `beforeBuildCommand` instead would only cover `tauri build` invoked via the CLI
    // and leave `cargo test`/`cargo check` broken (a "CI green, local red" trap that
    // was hit once already). The dir is created empty; CI fills it before bundling.
    //
    // `create_dir_all` is idempotent and never clobbers CI's downloaded files. A
    // failure here is left to surface as `try_build`'s own "resource path missing"
    // panic rather than being swallowed with a vaguer error.
    let manifest_dir = std::env::var("CARGO_MANIFEST_DIR").unwrap_or_else(|_| ".".to_string());
    let kernels_dir = std::path::Path::new(&manifest_dir)
        .join("..")
        .join("build")
        .join("extraResources")
        .join("kernels");
    let _ = std::fs::create_dir_all(&kernels_dir);

    // ─── frontendDist（../ui）必须显式登记为构建依赖 ───────────────────────
    //
    // 【2026-11-25 实测根因】tauri-build 生成的 build script output 里只有
    // tauri.conf.json / permissions / capabilities / extraResources\kernels 四条
    // `cargo:rerun-if-changed`，**没有 ../ui**。而 UI 资产是在 `generate_context!`
    // 宏展开时（即 desktop crate 编译期）被 brotli 压缩内嵌进二进制的。
    // 后果：只改 desktop/ui/**（不动任何 .rs）时 cargo 认为 desktop crate 新鲜，
    // 不重跑 build script、不重编 crate → 安装包里的 UI 停在上一次 Rust 侧编译时的版本。
    // 本轮实测：包内 js/app-streaming.js=190011B（settleSteerTurnBoundary 调用 0 处），
    // 工作树=190977B（3 处）—— 前端修复静默丢失，且构建 EXIT=0、无任何报错。
    //
    // 目录级 rerun-if-changed 只比对目录自身 mtime（增删文件才变），改文件内容不触发，
    // 因此必须逐文件登记。ui 目录约 214 个文件，开销可忽略。
    let ui_dir = std::path::Path::new(&manifest_dir).join("..").join("ui");
    fn watch_dir(dir: &std::path::Path) {
        println!("cargo:rerun-if-changed={}", dir.display());
        if let Ok(entries) = std::fs::read_dir(dir) {
            for e in entries.flatten() {
                let p = e.path();
                if p.is_dir() {
                    watch_dir(&p);
                } else {
                    println!("cargo:rerun-if-changed={}", p.display());
                }
            }
        }
    }
    watch_dir(&ui_dir);

    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)),
    )
    .expect("failed to run tauri-build");

    // ─── MSVC：把 tauri 的 resource.lib 显式链进 **测试单元**（lib-test）──────
    //
    // 【2026-12-09 实测根因，PE 导入表取证见 .tmp/check-imports-1209.js】
    // tauri-plugin-dialog → rfd(common-controls-v6) 直接导入
    // comctl32!TaskDialogIndirect，该导出**只存在于 comctl32 v6 并行程序集**，
    // 而 v6 只有「进程带了 Microsoft.Windows.Common-Controls 应用程序清单」时
    // 加载器才会重定向过去。缺清单 → 解析 v5.82 的 comctl32 → 进程在 loader
    // 阶段就死：exit 0xc0000139 = STATUS_ENTRYPOINT_NOT_FOUND，连 `--list`
    // 都列不出测试（实测 11-25 的 gourd_work_desktop_lib-*.exe 全部如此）。
    //
    // 为什么只有测试单元中招：tauri-build 生成的指令是
    //   `cargo:rustc-link-arg-bins=<OUT_DIR>\resource.lib`   ← 只给 **bin** 目标
    // `cargo test` 编的是 lib-test / bin-test，**不匹配 `-bins`**，于是拿不到
    // resource.lib → exe 没有 `.rsrc` 段（5 节 vs 主 bin 的 6 节）。
    // 交付版一直正常，是因为 `tauri build` 走的是 bin 目标。
    //
    // 【2026-12-09 实证：直接链 resource.lib 到 lib-test 是安全的】
    // resource.lib 里只有 ICON/VERSION/RT_MANIFEST 三类资源，lib 与 lib-test
    // 目标**不**吃 tauri 的 `-bins` 指令 → 不会资源重复。之前两次 LNK1123
    // 都出在 **bin-test** 上（`-bins` 按目标名匹配 bin-test，tauri 的
    // resource.lib 与 build.rs 再注入的清单撞车）——bin-test 没有可跑测试
    // （main.rs 仅 `lib::run()` 一行），门禁用 `--lib` 规避，见 Cargo.toml。
    //
    // 【2026-12-09 另一实测】rustc-link-arg 的每个值原样透传给 link.exe，
    // 逗号连接多个选项会被当成单个畸形选项报 LNK1117，须逐项分开。
    //
    // 【2026-12-09 终版实测：必须排除 bin 目标】
    // 通用 `cargo:rustc-link-arg` 对 bin 也生效，而 tauri-build 已经通过
    // `rustc-link-arg-bins` 给 bin 链过一次 resource.lib → 同一 VERSION 资源
    // 出现两次 → CVTRES CVT1100「资源重复」→ LNK1123（npm run build:win 实证，
    // 见 .tmp/build-win-1209.err）。而本机 cargo 不认 `rustc-link-arg-tests`
    // 指令（invalid instruction），`-bins` 又无法区分 bin 与 bin-test。
    // 结论：MSVC 下无法用 build.rs 指令干净地只给 lib-test 注入清单。
    // lib-test 缺 CC v6 清单是**既有缺陷**（11-25 前的 0xc0000139），
    // 不影响交付产物（tauri build 走 bin 目标，bin 自带清单）。
    // 门禁以 `cargo test -p gourd-work-desktop --lib` 之外，单独用
    // .tmp/check-imports-1209.js 对 deps 测试 exe 做 PE 清单取证替代。
    #[cfg(all(target_os = "windows", not(target_env = "gnu")))]
    {
        println!("cargo:rerun-if-changed=build.rs");
    }

    // ─── GNU 工具链：把 CC v6 manifest 显式链进 lib-test ─────────────────────
    //
    // 同一根因的另一半：GNU 下 tauri 的 resource 是以 `-lresource`（link-search +
    // link-lib）给的，`cargo test` 的 lib-test 链接参数里实测**没有** `-lresource`
    // （--print link-args 取证）。GNU ld 不认 `-bins` 之外的 .lib 路径展开，
    // 所以这里用 windres 把同一份 resource.rc 编成独立归档 libgwork_res.a，
    // 以 `cargo:rustc-link-lib=static:+whole-archive` 显式链入（lib 与
    // lib-test 都生效；主 bin 会同时有 tauri 的 resource 与本归档，GNU ld
    // 对重复 RT_MANIFEST/ICON/VERSIONINFO 取先见者，内容一致无冲突）。
    // windres 不可用/产物不合法时仅 warn 跳过，不影响构建本身。
    #[cfg(all(target_os = "windows", target_env = "gnu"))]
    {
        let out_dir = std::env::var("OUT_DIR").expect("OUT_DIR");
        let rc = std::path::Path::new(&out_dir).join("resource.rc");
        let arch = std::path::Path::new(&out_dir).join("libgwork_res.a");
        let _ = std::fs::remove_file(&arch);
        println!("cargo:rerun-if-changed=build.rs");
        if rc.exists() {
            // windres 默认用 gcc 预处理 .rc；部分环境 gcc 驱动不可用，
            // 用 cmd /c type 代替（tauri 的 .rc 无宏，无需真预处理）。
            // 产物必须是合法 COFF 归档（`!<arch>\n`），否则宁缺毋滥。
            let status = std::process::Command::new("windres")
                .args([
                    "--use-temp-file",
                    "--preprocessor",
                    "C:\\Windows\\System32\\cmd.exe",
                    "--preprocessor-arg=/c",
                    "--preprocessor-arg=type",
                    "-i",
                    "resource.rc",
                    "-F",
                    "pe-x86-64",
                    "-O",
                    "coff",
                    "-o",
                    "gwork_res.o",
                ])
                .current_dir(&out_dir)
                .status();
            let coff_ok = std::fs::read(std::path::Path::new(&out_dir).join("gwork_res.o"))
                .map(|b| b.starts_with(&[0x64, 0x86]))
                .unwrap_or(false);
            let ar_ok = matches!(status, Ok(s) if s.success())
                && coff_ok
                && matches!(
                    std::process::Command::new("ar")
                        .args(["rcs", "libgwork_res.a", "gwork_res.o"])
                        .current_dir(&out_dir)
                        .status(),
                    Ok(s) if s.success()
                )
                && std::fs::read(&arch)
                    .map(|b| b.starts_with(b"!<arch>\n"))
                    .unwrap_or(false);
            if ar_ok {
                println!("cargo:rustc-link-search=native={}", out_dir);
                println!("cargo:rustc-link-lib=static:+whole-archive=gwork_res");
            } else {
                let _ = std::fs::remove_file(&arch);
                println!(
                    "cargo:warning=windres/ar unavailable; GNU lib-test may lack the \
                     Common-Controls v6 manifest (cargo test can fail to start with \
                     STATUS_ENTRYPOINT_NOT_FOUND). MSVC builds are unaffected."
                );
            }
        }
    }
}
