//! `mcp::directnode` — 把 `npx -y <包> …` 直接改写成 `node <已缓存的 bin 入口> …`。
//!
//! # 为什么
//! 实测（2026-12-25，本机 `Get-CimInstance Win32_Process`）每条 stdio MCP 的 `npx` 配置
//! 会拉起一整棵进程树，**9 个进程里只有 2 个是真正的服务器**：
//!
//! ```text
//! cmd.exe (npx.cmd 包装，tokio 自动加的)
//! └─ node npx-cli.js            ~68MB
//!    └─ cmd.exe (.bin shim)
//!       └─ node <真正的服务器>   ← 只有这个是必需的
//! ```
//!
//! cloudbase 那条更深一层（`npx → cmd → npm-launcher → cmd → node`）。包装层合计约
//! **212MB 常驻**，且与服务器本体的内存完全无关。
//!
//! # 做什么
//! 命中「单包 + 缓存里已装好」时，直接 `node <包内 bin 入口>` 起进程，包装层整层消失。
//! 任何不确定都**回退到原来的 npx 路径**，绝不猜：
//!
//! * 只认 `npx`（含 `npx.cmd`/`npx.exe`），且只认白名单里的前置开关；
//! * 只处理**单包** spec：后续参数里再出现「像包名」的裸参数一律回退
//!   （`npx -y launcher target@latest` 这种多包形态不动）；
//! * 包必须已经在 npx 缓存（`<npm-cache>/_npx/<hash>/node_modules/<包>`）里，
//!   `package.json` 的 `name`/`version` 对得上，bin 入口是真实存在的 `.js/.cjs/.mjs`；
//! * 版本是范围（`^1.2`/`~1`/`>=2`/`*`）或 dist-tag（`latest`/`next`…）时不做精确校验，
//!   dist-tag 只校验包名，范围直接回退；
//! * `GWORK_MCP_DIRECT_NODE=0` 可整体关闭（排查「直连后起不来」时的一键回退）。
//!
//! 直连会失去 npx 注入的 `npm_config_*` 与 `node_modules/.bin` 的 PATH 前缀，
//! 因此这里把该包的 `.bin` 目录重新前置到子进程 PATH，行为尽量贴近 npx。

use std::ffi::OsString;
use std::path::{Path, PathBuf};

/// 直连改写的结果：可执行程序 + 完整参数表 + 需要前置到 PATH 的 `.bin` 目录。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Direct {
    pub program: String,
    pub args: Vec<String>,
    pub bin_dir: Option<PathBuf>,
    /// 命中的包目录（仅用于日志与诊断）。
    pub package_dir: PathBuf,
}

/// npx 前置开关白名单（出现在包名之前）。其余一律回退，避免误判语义。
const LEADING_FLAGS: &[&str] = &[
    "-y",
    "--yes",
    "--no",
    "--no-install",
    "--prefer-offline",
    "--prefer-online",
    "--ignore-existing",
    "-q",
    "--quiet",
    "--silent",
];

const DIST_TAGS: &[&str] = &[
    "latest", "next", "canary", "beta", "alpha", "rc", "dev", "nightly", "x",
];

/// 进程级开关：`GWORK_MCP_DIRECT_NODE=0` 时整体停用。
pub fn enabled() -> bool {
    !matches!(
        std::env::var("GWORK_MCP_DIRECT_NODE").ok().as_deref(),
        Some("0") | Some("false") | Some("off")
    )
}

/// npx 缓存根（`<npm-cache>/_npx`）。找不到就返回 `None`（调用方回退）。
pub fn npx_cache_root() -> Option<PathBuf> {
    let from_env = std::env::var_os("npm_config_cache")
        .map(PathBuf::from)
        .filter(|p| !p.as_os_str().is_empty());
    let cache = match from_env {
        Some(p) => p,
        None => {
            #[cfg(windows)]
            {
                let local = std::env::var_os("LOCALAPPDATA")?;
                PathBuf::from(local).join("npm-cache")
            }
            #[cfg(not(windows))]
            {
                PathBuf::from(std::env::var_os("HOME")?).join(".npm")
            }
        }
    };
    let root = cache.join("_npx");
    root.is_dir().then_some(root)
}

/// 命令名是否是 npx（容忍路径与 `.cmd`/`.exe`/`.bat` 扩展名）。
pub fn is_npx(command: &str) -> bool {
    let base = command
        .trim()
        .trim_matches('"')
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    let stem = base
        .strip_suffix(".cmd")
        .or_else(|| base.strip_suffix(".exe"))
        .or_else(|| base.strip_suffix(".bat"))
        .or_else(|| base.strip_suffix(".com"))
        .unwrap_or(&base);
    stem == "npx"
}

/// 把 spec 拆成 `(包名, 可选精确版本)`；形态不合法返回 `None`。
fn split_spec(spec: &str) -> Option<(String, Option<String>)> {
    let s = spec.trim();
    if s.is_empty() || s.contains(char::is_whitespace) || s.contains('\\') {
        return None;
    }
    // 路径形态（./x、/x、../x）不是包名。
    if s.starts_with('.') || s.starts_with('/') {
        return None;
    }
    let (name, version) = if s.starts_with('@') {
        // @scope/name[@version]
        let slash = s.find('/')?;
        let rest = &s[slash + 1..];
        if rest.is_empty() {
            return None;
        }
        match rest.find('@') {
            Some(at) => (
                s[..slash + 1 + at].to_string(),
                Some(rest[at + 1..].to_string()),
            ),
            None => (s.to_string(), None),
        }
    } else {
        match s.find('@') {
            Some(at) => (s[..at].to_string(), Some(s[at + 1..].to_string())),
            None => (s.to_string(), None),
        }
    };
    if name.is_empty() || name.contains("//") || name.ends_with('/') {
        return None;
    }
    Some((name, version.filter(|v| !v.is_empty())))
}

/// 后续参数里是否出现「另一个包名」——出现即判定为多包形态，回退。
fn looks_like_package(arg: &str) -> bool {
    if arg.starts_with('-') || arg.is_empty() {
        return false;
    }
    if arg.contains('=') || arg.contains(char::is_whitespace) {
        return false;
    }
    arg.chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '@' | '.' | '_' | '-' | '/'))
        && arg.chars().any(|c| c.is_ascii_alphabetic())
}

/// 精确版本才做校验；范围与 dist-tag 走不同分支。
enum VersionCheck {
    Exact(String),
    Any,
    Unsupported,
}

fn version_check(version: Option<&str>) -> VersionCheck {
    let Some(v) = version else {
        return VersionCheck::Any;
    };
    if DIST_TAGS.iter().any(|t| v.eq_ignore_ascii_case(t)) {
        return VersionCheck::Any;
    }
    let exact = v
        .chars()
        .all(|c| c.is_ascii_digit() || c == '.' || c == '-' || c.is_ascii_alphabetic())
        && v.chars().next().is_some_and(|c| c.is_ascii_digit());
    if exact {
        VersionCheck::Exact(v.to_string())
    } else {
        // ^1.2 / ~1 / >=2 / * / || 这类范围无法离线核对，一律回退。
        VersionCheck::Unsupported
    }
}

fn read_json(path: &Path) -> Option<serde_json::Value> {
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

/// 从 `package.json` 的 `bin` 字段挑入口：字符串直接用；对象优先取与包名同名的键，
/// 只有一个键时用那个，否则 `None`（多入口不猜）。
fn pick_bin(pkg: &serde_json::Value, name: &str) -> Option<String> {
    match pkg.get("bin")? {
        serde_json::Value::String(s) if !s.trim().is_empty() => Some(s.clone()),
        serde_json::Value::Object(map) => {
            let unscoped = name.rsplit('/').next().unwrap_or(name);
            if let Some(v) = map.get(unscoped).and_then(|v| v.as_str()) {
                return Some(v.to_string());
            }
            if map.len() == 1 {
                return map
                    .values()
                    .next()
                    .and_then(|v| v.as_str())
                    .map(String::from);
            }
            None
        }
        _ => None,
    }
}

fn is_js_entry(path: &Path) -> bool {
    matches!(
        path.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()),
        Some(ext) if ext == "js" || ext == "cjs" || ext == "mjs"
    )
}

/// 在 `<cache_root>/<hash>/node_modules/<包名>` 里找匹配的已安装包。
/// 多个命中时取目录修改时间最新的那个（npx 每次 install 都会新开 hash 目录）。
fn find_installed(cache_root: &Path, name: &str, check: &VersionCheck) -> Option<PathBuf> {
    let mut hits: Vec<(std::time::SystemTime, PathBuf)> = Vec::new();
    let entries = std::fs::read_dir(cache_root).ok()?;
    for entry in entries.flatten() {
        let pkg_dir = entry.path().join("node_modules").join(name);
        if !pkg_dir.join("package.json").is_file() {
            continue;
        }
        let Some(pkg) = read_json(&pkg_dir.join("package.json")) else {
            continue;
        };
        let pkg_name = pkg.get("name").and_then(|v| v.as_str()).unwrap_or("");
        if pkg_name != name {
            continue;
        }
        if let VersionCheck::Exact(want) = check {
            let got = pkg.get("version").and_then(|v| v.as_str()).unwrap_or("");
            if got != want {
                continue;
            }
        }
        let mtime = std::fs::metadata(&pkg_dir)
            .and_then(|m| m.modified())
            .unwrap_or(std::time::UNIX_EPOCH);
        hits.push((mtime, pkg_dir));
    }
    hits.sort_by(|a, b| b.0.cmp(&a.0));
    hits.into_iter().next().map(|(_, p)| p)
}

/// 解析 npx 缓存根后改写。`resolve_program` 由调用方注入（与 spawn 同一套 PATH 解析）。
pub fn rewrite<F>(command: &str, args: &[String], resolve_program: F) -> Option<Direct>
where
    F: Fn(&str) -> String,
{
    if !enabled() || !is_npx(command) {
        return None;
    }
    let root = npx_cache_root()?;
    rewrite_with(&root, args, resolve_program)
}

/// 纯函数版本（测试用）：缓存根由调用方给定。
pub fn rewrite_with<F>(cache_root: &Path, args: &[String], resolve_program: F) -> Option<Direct>
where
    F: Fn(&str) -> String,
{
    // 1. 前置开关 + 包 spec
    let mut idx = 0usize;
    while idx < args.len() {
        let a = args[idx].trim();
        if a == "-p" || a == "--package" || a == "--" {
            return None; // 显式包列表 / 分隔符：语义不明确，回退
        }
        if LEADING_FLAGS.iter().any(|f| a.eq_ignore_ascii_case(f)) {
            idx += 1;
            continue;
        }
        if a.starts_with('-') {
            return None; // 未知开关，回退
        }
        break;
    }
    let spec = args.get(idx)?.clone();
    let rest = &args[idx + 1..];
    // 2. 多包形态回退（`npx -y launcher target@latest`）
    if rest.iter().any(|a| looks_like_package(a)) {
        return None;
    }
    let (name, version) = split_spec(&spec)?;
    let check = version_check(version.as_deref());
    if matches!(check, VersionCheck::Unsupported) {
        return None;
    }
    // 3. 缓存里必须已装好
    let pkg_dir = find_installed(cache_root, &name, &check)?;
    let pkg = read_json(&pkg_dir.join("package.json"))?;
    let bin_rel = pick_bin(&pkg, &name)?;
    let entry = pkg_dir.join(bin_rel.replace('\\', "/"));
    // 入口必须落在包目录内、是真实文件、且是 JS（原生可执行 / .cmd shim 一律回退）
    //
    // 【2026-12-25 code review 修正】`starts_with` 是按**组件**比较的，挡不住 `..`：
    // `pkg_dir.join("../../../evil.js")` 的组件序列仍然以 pkg_dir 开头，随后 `is_file()`
    // 会顺着 `..` 解析到包目录之外 —— 等于让 package.json 的 bin 字段指到任意文件并
    // 由 node 以 MCP 服务器的权限执行。含 `..` 组件的 bin 一律回退。
    if bin_rel.split(['/', '\\']).any(|c| c == "..") {
        return None;
    }
    if !entry.starts_with(&pkg_dir) || !entry.is_file() || !is_js_entry(&entry) {
        return None;
    }
    // 4. node 本体必须是真 exe（不能是 node.cmd，否则又套一层 cmd）
    let node = locate_node(resolve_program("node"))?;
    #[cfg(windows)]
    {
        let lower = node.to_ascii_lowercase();
        if !(lower.ends_with(".exe") || lower.ends_with(".com")) {
            return None;
        }
    }
    if matches!(check, VersionCheck::Any) {
        // spec 没钉精确版本（无版本 / dist-tag）：按缓存目录的 mtime 取最新的一份，
        // 不等于 npx 自己去 registry 解析 dist-tag 的结果。命中时留一行日志，版本
        // 出现偏差时排查有据可查。
        tracing::info!(
            package = %name,
            dir = %pkg_dir.display(),
            "MCP 直连命中缓存：spec 未钉精确版本，取缓存中最新的一份（可能与 npx 解析的 dist-tag 不同）"
        );
    }
    let mut new_args = Vec::with_capacity(rest.len() + 1);
    new_args.push(entry.to_string_lossy().into_owned());
    new_args.extend(rest.iter().cloned());
    Some(Direct {
        program: node,
        args: new_args,
        // 【2026-12-25 code review 修正】npx 注入 PATH 的是**缓存根**的
        // `<hash>/node_modules/.bin`（同级依赖的 shim 都在那里），不是包自己的嵌套
        // `node_modules/.bin`（几乎从不存在，等于把这段补偿变成了死代码）。作用域包
        // 要多上一级（`node_modules/@scope/name`），所以按「最近的 node_modules 祖先」找。
        bin_dir: pkg_dir
            .ancestors()
            .skip(1)
            .find(|p| p.file_name().is_some_and(|n| n == "node_modules"))
            .map(|p| p.join(".bin")),
        package_dir: pkg_dir,
    })
}

/// 定位真正的 node 可执行文件。
///
/// 非 Windows 上 `resolve_stdio_program` 只回裸名（没有 PATHEXT 解析那一套），
/// 直接 `is_file()` 恒为 false —— 直连优化在 macOS/Linux 上会静默失效。这里按 PATH
/// 补找一次；找不到就 `None`，调用方回退到 npx。
fn locate_node(candidate: String) -> Option<String> {
    if Path::new(&candidate).is_file() {
        return Some(candidate);
    }
    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path) {
        let p = dir.join("node");
        if p.is_file() {
            return Some(p.to_string_lossy().into_owned());
        }
    }
    None
}

/// 把 `.bin` 目录前置到子进程 PATH（贴近 npx 的行为：服务器 spawn 同级命令时能找到）。
pub fn prepend_bin_dir(cmd: &mut tokio::process::Command, bin_dir: Option<&Path>) {
    let Some(dir) = bin_dir else { return };
    if !dir.is_dir() {
        return;
    }
    let current = std::env::var_os("PATH").unwrap_or_default();
    let mut joined = OsString::from(dir.as_os_str());
    joined.push(if cfg!(windows) { ";" } else { ":" });
    joined.push(current);
    cmd.env("PATH", joined);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    fn tmp_root(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "gwork-directnode-{}-{}-{}",
            tag,
            std::process::id(),
            nanos
        ));
        std::fs::create_dir_all(&dir).expect("tmp root");
        dir
    }

    fn install_pkg(root: &Path, hash: &str, name: &str, version: &str, bin: &str) -> PathBuf {
        let pkg_dir = root.join(hash).join("node_modules").join(name);
        std::fs::create_dir_all(pkg_dir.join("dist")).expect("pkg dir");
        let entry = pkg_dir.join(bin.replace('\\', "/"));
        if let Some(parent) = entry.parent() {
            std::fs::create_dir_all(parent).expect("entry dir");
        }
        std::fs::write(&entry, "console.log('server');").expect("entry file");
        let manifest = serde_json::json!({
            "name": name,
            "version": version,
            "bin": bin,
        });
        std::fs::write(
            pkg_dir.join("package.json"),
            serde_json::to_string(&manifest).unwrap(),
        )
        .expect("manifest");
        pkg_dir
    }

    fn fake_node(_: &str) -> String {
        // 测试里只需要「是个存在的文件」；Windows 分支还要求 .exe/.com 扩展名。
        let dir = tmp_root("node");
        let path = dir.join(if cfg!(windows) { "node.exe" } else { "node" });
        std::fs::write(&path, b"fake").expect("fake node");
        path.to_string_lossy().into_owned()
    }

    #[test]
    fn only_npx_is_recognised() {
        assert!(is_npx("npx"));
        assert!(is_npx("NPX"));
        assert!(is_npx("npx.cmd"));
        assert!(is_npx(r"C:\nvm4w\nodejs\npx.cmd"));
        assert!(!is_npx("uvx"));
        assert!(!is_npx("node"));
        assert!(!is_npx("npm"));
    }

    #[test]
    fn spec_parsing_handles_scoped_and_versioned_names() {
        assert_eq!(
            split_spec("figma-developer-mcp"),
            Some(("figma-developer-mcp".into(), None))
        );
        assert_eq!(
            split_spec("pkg@1.2.3"),
            Some(("pkg".into(), Some("1.2.3".into())))
        );
        assert_eq!(
            split_spec("@cloudbase/npm-launcher@1.3.0"),
            Some(("@cloudbase/npm-launcher".into(), Some("1.3.0".into())))
        );
        assert_eq!(
            split_spec("@scope/name"),
            Some(("@scope/name".into(), None))
        );
        assert_eq!(split_spec("./local.js"), None);
        assert_eq!(split_spec("C:\\pkg"), None);
        assert_eq!(split_spec("a b"), None);
    }

    #[test]
    fn multi_package_invocations_fall_back() {
        let root = tmp_root("multi");
        install_pkg(&root, "h1", "@cloudbase/npm-launcher", "1.3.0", "index.js");
        // 第二个裸参数像包名 → 判定多包形态，回退 npx
        assert!(rewrite_with(
            &root,
            &args(&[
                "-y",
                "@cloudbase/npm-launcher@1.3.0",
                "@cloudbase/cloudbase-mcp@latest"
            ]),
            fake_node
        )
        .is_none());
    }

    #[test]
    fn unknown_leading_flags_fall_back() {
        let root = tmp_root("flags");
        install_pkg(&root, "h1", "figma-developer-mcp", "1.0.0", "dist/bin.js");
        assert!(
            rewrite_with(&root, &args(&["--call", "figma-developer-mcp"]), fake_node).is_none()
        );
        assert!(rewrite_with(&root, &args(&["-p", "figma-developer-mcp"]), fake_node).is_none());
    }

    #[test]
    fn cached_package_is_rewritten_to_node_plus_bin_entry() {
        let root = tmp_root("hit");
        let pkg_dir = install_pkg(
            &root,
            "e05028111420be70",
            "figma-developer-mcp",
            "1.2.3",
            "dist/bin.js",
        );
        let node = fake_node("node");
        let direct = rewrite_with(
            &root,
            &args(&[
                "-y",
                "figma-developer-mcp@1.2.3",
                "--figma-api-key=k",
                "--stdio",
            ]),
            |_| node.clone(),
        )
        .expect("应命中缓存并改写");
        assert_eq!(direct.program, node);
        assert_eq!(
            direct.args,
            vec![
                pkg_dir.join("dist/bin.js").to_string_lossy().into_owned(),
                "--figma-api-key=k".to_string(),
                "--stdio".to_string(),
            ]
        );
        assert_eq!(direct.package_dir, pkg_dir);
    }

    #[test]
    fn version_mismatch_or_range_falls_back() {
        let root = tmp_root("ver");
        install_pkg(&root, "h1", "pkg", "1.0.0", "dist/bin.js");
        // 缓存里是 1.0.0，spec 要 2.0.0 → 回退
        assert!(rewrite_with(&root, &args(&["-y", "pkg@2.0.0"]), fake_node).is_none());
        // 范围无法离线核对 → 回退
        assert!(rewrite_with(&root, &args(&["-y", "pkg@^1.0.0"]), fake_node).is_none());
        // dist-tag 只校验包名 → 命中
        assert!(rewrite_with(&root, &args(&["-y", "pkg@latest"]), fake_node).is_some());
    }

    #[test]
    fn non_js_or_missing_entry_falls_back() {
        let root = tmp_root("entry");
        install_pkg(&root, "h1", "pkg", "1.0.0", "dist/bin.js");
        // 把入口换成原生可执行 → 回退（node 跑不了）
        let pkg_dir = root.join("h1").join("node_modules").join("pkg");
        std::fs::write(pkg_dir.join("dist/bin.exe"), b"x").unwrap();
        let manifest = serde_json::json!({"name":"pkg","version":"1.0.0","bin":"dist/bin.exe"});
        std::fs::write(
            pkg_dir.join("package.json"),
            serde_json::to_string(&manifest).unwrap(),
        )
        .unwrap();
        assert!(rewrite_with(&root, &args(&["-y", "pkg"]), fake_node).is_none());

        // bin 指向不存在的文件 → 回退
        let manifest = serde_json::json!({"name":"pkg","version":"1.0.0","bin":"dist/nope.js"});
        std::fs::write(
            pkg_dir.join("package.json"),
            serde_json::to_string(&manifest).unwrap(),
        )
        .unwrap();
        assert!(rewrite_with(&root, &args(&["-y", "pkg"]), fake_node).is_none());
    }

    #[test]
    fn object_bin_prefers_name_key_then_single_entry() {
        let root = tmp_root("objbin");
        let pkg_dir = root.join("h1").join("node_modules").join("pkg");
        std::fs::create_dir_all(pkg_dir.join("dist")).unwrap();
        std::fs::write(pkg_dir.join("dist/main.js"), b"x").unwrap();
        std::fs::write(pkg_dir.join("dist/other.js"), b"x").unwrap();
        let manifest = serde_json::json!({
            "name": "pkg",
            "version": "1.0.0",
            "bin": {"pkg": "dist/main.js", "other": "dist/other.js"}
        });
        std::fs::write(
            pkg_dir.join("package.json"),
            serde_json::to_string(&manifest).unwrap(),
        )
        .unwrap();
        let direct = rewrite_with(&root, &args(&["-y", "pkg"]), fake_node).expect("同名键应命中");
        assert!(
            direct.args[0].ends_with("dist/main.js") || direct.args[0].ends_with("dist\\main.js")
        );

        // 两个键且没有同名键 → 不猜，回退
        let manifest = serde_json::json!({
            "name": "pkg",
            "version": "1.0.0",
            "bin": {"a": "dist/main.js", "b": "dist/other.js"}
        });
        std::fs::write(
            pkg_dir.join("package.json"),
            serde_json::to_string(&manifest).unwrap(),
        )
        .unwrap();
        assert!(rewrite_with(&root, &args(&["-y", "pkg"]), fake_node).is_none());
    }

    #[test]
    fn node_must_be_a_real_executable_not_a_cmd_shim() {
        let root = tmp_root("nodeshim");
        install_pkg(&root, "h1", "pkg", "1.0.0", "dist/bin.js");
        let dir = tmp_root("nodeshim2");
        let shim = dir.join("node.cmd");
        std::fs::write(&shim, b"@echo off").unwrap();
        assert!(rewrite_with(&root, &args(&["-y", "pkg"]), |_| shim
            .to_string_lossy()
            .into_owned())
        .is_none());
    }
}
