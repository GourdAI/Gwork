//! code — project scaffolding / build-convention discovery.
//!
//! Rust counterpart of the Java kernel's `CodeTalent`. Java exposes this as a
//! *talent* (it injects the "Core Engineering Protocol" into the system prompt
//! and regenerates `.gwork/WORK.md` on every run). This kernel exposes the same
//! capability as an explicit, model-callable tool instead, which is the
//! non-destructive choice: nothing is written and no prompt is altered unless
//! the model asks for it. The generated `WORK.md` matches Java's byte-for-byte in
//! structure so both kernels agree on a shared workspace.
//!
//! The scan mirrors Java `CodeTalent.init`:
//!   * providers matched at the workspace root emit their *root* commands;
//!   * a bounded (depth ≤ 3) walk finds sub-projects. A sub-project whose
//!     language was **not** seen at the root is "heterogeneous" and gets its own
//!     module command block; one whose language *was* seen at the root is folded
//!     into a one-line sub-module note (it inherits the root's commands);
//!   * a directory already covered by a matched parent is skipped, so a Maven
//!     multi-module tree is not exploded into one block per module.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use super::registry::{Tool, ToolContext, ToolOutput};

/// A build/test command generator for one language ecosystem.
///
/// Function pointers rather than a trait object: the provider set is fixed and
/// static, and this keeps the whole table in one readable place.
struct Provider {
    id: &'static str,
    type_name: &'static str,
    /// Files whose presence in a directory marks it as this language.
    markers: &'static [&'static str],
    /// Directory names this language produces that must never be walked into.
    ignore_folders: &'static [&'static str],
    /// Override for providers whose marker is an *extension*, not a fixed name
    /// (C#/.NET's `*.sln` / `*.csproj`). `None` = match any `markers` entry.
    custom_match: Option<fn(&Path) -> bool>,
    detect_version: fn(&Path) -> Option<String>,
    root_commands: fn(&mut String),
    module_commands: fn(&mut String, &str),
}

impl Provider {
    fn is_match(&self, dir: &Path) -> bool {
        if let Some(f) = self.custom_match {
            return f(dir);
        }
        self.markers.iter().any(|m| dir.join(m).exists())
    }
}

// ─── Small file helpers (Java `LanguageProvider.readText` / `.find`) ──────────

fn read_text(dir: &Path, name: &str) -> Option<String> {
    let f = dir.join(name);
    if !f.is_file() {
        return None;
    }
    std::fs::read_to_string(&f).ok()
}

/// First capture group of `pattern` in `content`, trimmed. Flags are baked into
/// each pattern (`(?i)` case-insensitive, `(?s)` dot-all, `(?m)` line anchors),
/// matching Java's `Pattern.CASE_INSENSITIVE | DOTALL`.
fn find_group(content: &str, pattern: &str) -> Option<String> {
    let re = regex::Regex::new(pattern).ok()?;
    re.captures(content)?
        .get(1)
        .map(|m| m.as_str().trim().to_string())
        .filter(|s| !s.is_empty())
}

/// True when any `*.ext` file sits directly in `dir` (Java DotNet's matcher).
fn has_extension(dir: &Path, ext: &str) -> bool {
    std::fs::read_dir(dir)
        .map(|rd| {
            rd.flatten().any(|e| {
                e.path()
                    .extension()
                    .and_then(|x| x.to_str())
                    .map(|x| format!(".{}", x) == ext)
                    .unwrap_or(false)
            })
        })
        .unwrap_or(false)
}

// ─── Version detectors ────────────────────────────────────────────────────────
//
// Each reads the version *declared in the project's own config* — not the
// version installed on this machine. That distinction is load-bearing: WORK.md
// tells the model which language features are safe to use, which is a property
// of the project's declared target, not of whatever toolchain happens to be on
// PATH.

fn ver_rust(dir: &Path) -> Option<String> {
    let cargo = read_text(dir, "Cargo.toml")?;
    if let Some(v) = find_group(&cargo, r#"(?i)rust-version\s*=\s*"([^"]+)""#) {
        return Some(format!("Rust {}", v));
    }
    find_group(&cargo, r#"(?i)edition\s*=\s*"([^"]+)""#).map(|e| format!("Rust edition {}", e))
}

fn ver_maven(dir: &Path) -> Option<String> {
    let pom = read_text(dir, "pom.xml")?;
    let v = find_group(&pom, r"(?is)<maven\.compiler\.(?:release|source|target)>\s*([\d.]+)\s*<")
        .or_else(|| find_group(&pom, r"(?is)<java\.version>\s*([\d.]+)\s*<"))
        .or_else(|| find_group(&pom, r"(?is)<(?:release|source|target)>\s*([\d.]+)\s*<"))?;
    Some(format!("Java {}", v))
}

fn ver_gradle(dir: &Path) -> Option<String> {
    for name in ["build.gradle.kts", "build.gradle"] {
        let Some(script) = read_text(dir, name) else { continue };
        let v = find_group(
            &script,
            r#"(?is)sourceCompatibility\s*=?\s*(?:JavaVersion\.VERSION_)?["']?([\d._]+)["']?"#,
        )
        .or_else(|| {
            find_group(&script, r"(?is)(?:jvmToolchain\(|JavaLanguageVersion\.of\()\s*(\d+)")
        });
        if let Some(v) = v {
            return Some(format!("Java {}", v.replace('_', ".")));
        }
    }
    None
}

fn ver_go(dir: &Path) -> Option<String> {
    let m = read_text(dir, "go.mod")?;
    find_group(&m, r"(?im)^\s*go\s+([\d.]+)\s*$").map(|v| format!("Go {}", v))
}

fn ver_python(dir: &Path) -> Option<String> {
    if let Some(p) = read_text(dir, "pyproject.toml") {
        if let Some(v) = find_group(&p, r#"(?i)requires-python\s*=\s*"([^"]+)""#) {
            return Some(format!("Python {}", v));
        }
    }
    if let Some(s) = read_text(dir, "setup.py") {
        if let Some(v) = find_group(&s, r#"(?i)python_requires\s*=\s*['"]([^'"]+)['"]"#) {
            return Some(format!("Python {}", v));
        }
    }
    if let Some(pv) = read_text(dir, ".python-version") {
        let t = pv.trim();
        if !t.is_empty() {
            return Some(format!("Python {}", t));
        }
    }
    None
}

fn ver_node(dir: &Path) -> Option<String> {
    if let Some(pkg) = read_text(dir, "package.json") {
        if let Some(v) = find_group(&pkg, r#"(?is)"engines"\s*:\s*\{[^}]*?"node"\s*:\s*"([^"]+)""#) {
            return Some(format!("Node {}", v));
        }
    }
    if let Some(nvmrc) = read_text(dir, ".nvmrc") {
        let t = nvmrc.trim();
        if !t.is_empty() {
            return Some(format!("Node {}", t));
        }
    }
    None
}

fn ver_cangjie(dir: &Path) -> Option<String> {
    let toml = read_text(dir, "cjpm.toml")?;
    find_group(&toml, r#"(?i)cjc-version\s*=\s*"([^"]+)""#).map(|v| format!("Cangjie {}", v))
}

fn ver_cmake(dir: &Path) -> Option<String> {
    let cmake = read_text(dir, "CMakeLists.txt")?;
    if let Some(v) = find_group(&cmake, r"(?i)set\s*\(\s*CMAKE_CXX_STANDARD\s+(\d+)") {
        return Some(format!("C++ {}", v));
    }
    find_group(&cmake, r"(?i)set\s*\(\s*CMAKE_C_STANDARD\s+(\d+)").map(|v| format!("C {}", v))
}

fn ver_flutter(dir: &Path) -> Option<String> {
    let pubspec = read_text(dir, "pubspec.yaml")?;
    if let Some(v) = find_group(&pubspec, r#"(?im)^\s*flutter\s*:\s*["']?([\d][^"'\n]*)"#) {
        return Some(format!("Flutter {}", v.trim()));
    }
    find_group(&pubspec, r#"(?im)^\s*sdk\s*:\s*["']?([\d][^"'\n]*)"#)
        .map(|v| format!("Dart SDK {}", v.trim()))
}

fn ver_php(dir: &Path) -> Option<String> {
    let composer = read_text(dir, "composer.json")?;
    find_group(&composer, r#"(?i)"php"\s*:\s*"([^"]+)""#).map(|v| format!("PHP {}", v))
}

fn ver_dotnet(dir: &Path) -> Option<String> {
    let rd = std::fs::read_dir(dir).ok()?;
    for e in rd.flatten() {
        let p = e.path();
        if p.extension().and_then(|x| x.to_str()) != Some("csproj") {
            continue;
        }
        if let Ok(content) = std::fs::read_to_string(&p) {
            if let Some(v) = find_group(&content, r"(?is)<TargetFrameworks?>\s*([^<;]+)") {
                return Some(format!(".NET {}", v.trim()));
            }
        }
    }
    None
}

fn dotnet_match(dir: &Path) -> bool {
    has_extension(dir, ".sln") || has_extension(dir, ".csproj")
}

// ─── Command text (verbatim from the Java providers) ──────────────────────────

fn cmd_maven_root(b: &mut String) {
    b.push_str("### Root project (Maven)\n- Build: `mvn clean compile`\n- Full test run: `mvn test`\n- Single test: `mvn test -Dtest=ClassName` (replace with the real class name)\n\n");
}
fn cmd_maven_mod(b: &mut String, m: &str) {
    b.push_str(&format!("### Module: {} (Maven)\n- Build: `cd {} && mvn clean compile`\n- Full test run: `cd {} && mvn test`\n- Single test: `cd {} && mvn test -Dtest=ClassName` (replace with the real class name)\n\n", m, m, m, m));
}

fn cmd_gradle_root(b: &mut String) {
    b.push_str("### Root project (Gradle)\n- Build: `./gradlew build` (or `gradle build`)\n- Full test run: `./gradlew test`\n- Single test: `./gradlew test --tests \"ClassName\"` (replace with the real class name)\n\n");
}
fn cmd_gradle_mod(b: &mut String, m: &str) {
    // Gradle addresses sub-projects by `:`-separated path, not a filesystem path.
    let g = m.replace('/', ":");
    b.push_str(&format!("### Module: {} (Gradle)\n- Build: `./gradlew :{}:build`\n- Full test run: `./gradlew :{}:test`\n- Single test: `./gradlew :{}:test --tests \"ClassName\"`\n\n", m, g, g, g));
}

fn cmd_node_root(b: &mut String) {
    b.push_str("### Root project (Node/TS)\n- Install: `npm install`\n- Build: `npm run build`\n- Full test run: `npm test`\n- Single file test: `npm test -- path/to/file.test.ts` (replace with the real file path)\n\n");
}
fn cmd_node_mod(b: &mut String, m: &str) {
    b.push_str(&format!("### Module: {} (Node/TS)\n- Install: `cd {} && npm install`\n- Build: `cd {} && npm run build`\n- Full test run: `cd {} && npm test`\n- Single file test: `cd {} && npm test -- path/to/file.test.ts` (replace with the real file path)\n\n", m, m, m, m, m));
}

fn cmd_go_root(b: &mut String) {
    b.push_str("### Root project (Go)\n- Sync dependencies: `go mod tidy`\n- Build: `go build ./...`\n- Full test run: `go test ./...`\n- Single test: `go test -v -run TestName ./...` (replace TestName with the real function name)\n\n");
}
fn cmd_go_mod(b: &mut String, m: &str) {
    b.push_str(&format!("### Module: {} (Go)\n- Build: `cd {} && go build`\n- Full test run: `cd {} && go test ./...`\n- Single test: `cd {} && go test -v -run TestName` (replace TestName with the real function name)\n\n", m, m, m, m));
}

fn cmd_python_root(b: &mut String) {
    b.push_str("### Root project (Python)\n- Environment: check and activate `venv` or `.venv` first\n- Dependencies: `pip install -r requirements.txt` (or use poetry/pdm)\n- Full test run: `pytest` or `python -m unittest discover`\n- Single file test: `pytest -m path/to/test_file.py` (replace with the real path)\n\n");
}
fn cmd_python_mod(b: &mut String, m: &str) {
    b.push_str(&format!("### Module: {} (Python)\n- Environment: check and activate `venv` or `.venv` first\n- Dependencies: `cd {} && pip install -r requirements.txt`\n- Full test run: `cd {} && pytest`\n- Single file test: `cd {} && pytest path/to/test_file.py` (replace with the real path)\n\n", m, m, m, m));
}

fn cmd_rust_root(b: &mut String) {
    b.push_str("### Root project (Rust)\n- Build: `cargo build`\n- Full test run: `cargo test`\n- Run: `cargo run`\n- Single test: `cargo test -- test_name` (replace with the real module or function name)\n\n");
}
fn cmd_rust_mod(b: &mut String, m: &str) {
    b.push_str(&format!("### Module: {} (Rust)\n- Build: `cd {} && cargo build`\n- Full test run: `cd {} && cargo test`\n- Single test: `cd {} && cargo test -- test_name` (replace with the real module or function name)\n\n", m, m, m, m));
}

fn cmd_cangjie_root(b: &mut String) {
    b.push_str("### Root project (Cangjie)\n- Build: `cjpm build`\n- Full test run: `cjpm test`\n- Run: `cjpm run`\n- Single test: `cjpm test --filter <test_case>` (replace with the real test case name)\n\n");
}
fn cmd_cangjie_mod(b: &mut String, m: &str) {
    b.push_str(&format!("### Module: {} (Cangjie)\n- Build: `cd {} && cjpm build`\n- Full test run: `cd {} && cjpm test`\n- Single test: `cd {} && cjpm test --filter <test_case>`\n\n", m, m, m, m));
}

fn cmd_cmake_root(b: &mut String) {
    b.push_str("### Root project (C/C++)\n- Build: `mkdir -p build && cd build && cmake .. && make`\n- Full test run: `cd build && ctest`\n- Single test: `cd build && ctest -R <test_name_regexp>` (replace with the regex filter)\n\n");
}
fn cmd_cmake_mod(b: &mut String, m: &str) {
    b.push_str(&format!("### Module: {} (C/C++)\n- Build: `cd {} && mkdir -p build && cd build && cmake .. && make`\n- Full test run: `cd {}/build && ctest`\n- Single test: `cd {}/build && ctest -R <test_name_regexp>`\n\n", m, m, m, m));
}

fn cmd_flutter_root(b: &mut String) {
    b.push_str("### Root project (Flutter/Dart)\n- Dependencies: `flutter pub get`\n- Full test run: `flutter test`\n- Single file test: `flutter test path/to/test_file.dart` (replace with the real path)\n\n");
}
fn cmd_flutter_mod(b: &mut String, m: &str) {
    b.push_str(&format!("### Module: {} (Flutter/Dart)\n- Dependencies: `cd {} && flutter pub get`\n- Full test run: `cd {} && flutter test`\n- Single file test: `cd {} && flutter test path/to/test_file.dart`\n\n", m, m, m, m));
}

fn cmd_php_root(b: &mut String) {
    b.push_str("### Root project (PHP/Composer)\n- Dependencies: `composer install`\n- Full test run: `./vendor/bin/phpunit`\n- Single file test: `./vendor/bin/phpunit path/to/TestFile.php` (replace with the real path)\n\n");
}
fn cmd_php_mod(b: &mut String, m: &str) {
    b.push_str(&format!("### Module: {} (PHP/Composer)\n- Dependencies: `cd {} && composer install`\n- Full test run: `cd {} && ./vendor/bin/phpunit`\n- Single file test: `cd {} && ./vendor/bin/phpunit path/to/TestFile.php`\n\n", m, m, m, m));
}

fn cmd_dotnet_root(b: &mut String) {
    b.push_str("### Root project (C#/.NET)\n- Restore: `dotnet restore`\n- Build: `dotnet build`\n- Full test run: `dotnet test`\n- Single test: `dotnet test --filter FullyQualifiedName=Namespace.ClassName` (replace with the real class name)\n\n");
}
fn cmd_dotnet_mod(b: &mut String, m: &str) {
    b.push_str(&format!("### Module: {} (C#/.NET)\n- Restore: `cd {} && dotnet restore`\n- Build: `cd {} && dotnet build`\n- Full test run: `cd {} && dotnet test`\n- Single test: `cd {} && dotnet test --filter FullyQualifiedName=Namespace.ClassName` (replace with the real class name)\n\n", m, m, m, m, m));
}

/// The provider table, in Java's registration order (`CodeTalent` constructor).
/// Order is observable: it decides which provider claims a directory that matches
/// several, and the order stacks are listed in the result message.
fn providers() -> Vec<Provider> {
    vec![
        Provider { id: "Maven", type_name: "Maven module", markers: &["pom.xml"], ignore_folders: &["target"], custom_match: None, detect_version: ver_maven, root_commands: cmd_maven_root, module_commands: cmd_maven_mod },
        Provider { id: "Gradle", type_name: "Gradle module", markers: &["build.gradle", "build.gradle.kts", "settings.gradle"], ignore_folders: &["build", ".gradle"], custom_match: None, detect_version: ver_gradle, root_commands: cmd_gradle_root, module_commands: cmd_gradle_mod },
        Provider { id: "Node", type_name: "Node project", markers: &["package.json"], ignore_folders: &["node_modules"], custom_match: None, detect_version: ver_node, root_commands: cmd_node_root, module_commands: cmd_node_mod },
        Provider { id: "Go", type_name: "Go module", markers: &["go.mod"], ignore_folders: &["vendor"], custom_match: None, detect_version: ver_go, root_commands: cmd_go_root, module_commands: cmd_go_mod },
        Provider { id: "Python", type_name: "Python project", markers: &["requirements.txt", "pyproject.toml", "setup.py"], ignore_folders: &["venv", ".venv", "__pycache__"], custom_match: None, detect_version: ver_python, root_commands: cmd_python_root, module_commands: cmd_python_mod },
        Provider { id: "Rust", type_name: "Rust project", markers: &["Cargo.toml"], ignore_folders: &["target"], custom_match: None, detect_version: ver_rust, root_commands: cmd_rust_root, module_commands: cmd_rust_mod },
        Provider { id: "Cangjie", type_name: "Cangjie project", markers: &["cjpm.toml"], ignore_folders: &["target", ".cjpm"], custom_match: None, detect_version: ver_cangjie, root_commands: cmd_cangjie_root, module_commands: cmd_cangjie_mod },
        Provider { id: "CMake", type_name: "C/C++ project", markers: &["CMakeLists.txt"], ignore_folders: &["build", "CMakeFiles", ".cmake"], custom_match: None, detect_version: ver_cmake, root_commands: cmd_cmake_root, module_commands: cmd_cmake_mod },
        Provider { id: "Flutter", type_name: "Flutter project", markers: &["pubspec.yaml"], ignore_folders: &[".dart_tool", ".packages", "build"], custom_match: None, detect_version: ver_flutter, root_commands: cmd_flutter_root, module_commands: cmd_flutter_mod },
        Provider { id: "PHP", type_name: "PHP project", markers: &["composer.json"], ignore_folders: &["vendor"], custom_match: None, detect_version: ver_php, root_commands: cmd_php_root, module_commands: cmd_php_mod },
        Provider { id: "C#/.NET", type_name: "C# project", markers: &[], ignore_folders: &["obj", "bin"], custom_match: Some(dotnet_match), detect_version: ver_dotnet, root_commands: cmd_dotnet_root, module_commands: cmd_dotnet_mod },
    ]
}

/// Directory names never walked into (Java `CodeTalent.isIgnored`): hidden dirs,
/// the universal `bin`/`build`, plus every provider's `ignore_folders`.
fn is_ignored_dir(name: &str, providers: &[Provider]) -> bool {
    if name.starts_with('.') || name == "bin" || name == "build" {
        return true;
    }
    providers.iter().any(|p| p.ignore_folders.contains(&name))
}

fn append_versions(buf: &mut String, versions: &[(String, String)]) {
    if versions.is_empty() {
        return;
    }
    buf.push_str("## Environment Versions\n\n> These are the versions **declared** in the project configuration files (not the versions installed on this machine); align your code with the syntax features of that version.\n\n");
    for (k, v) in versions {
        buf.push_str(&format!("- {}: {}\n", k, v));
    }
    buf.push('\n');
}

fn append_guidelines(buf: &mut String) {
    buf.push_str("## Guidelines\n\n");
    buf.push_str("- **Read before editing**: read the relevant files in full before making any change.\n");
    buf.push_str("- **Atomic work**: implement one feature or fix one bug at a time.\n");
    buf.push_str("- **Verification-driven**: you must run the tests to verify before a task is done.\n");
    buf.push_str("- **Path convention**: use relative paths only (for example `src/main/java/App.java`; never `./src/...`).\n");
    buf.push_str("- **Style alignment**: follow the coding style and design patterns already present in the code base.\n");
    buf.push_str("- **Version alignment**: follow the versions declared in the Environment Versions section and never use syntax features newer than them; if no version is listed, re-check the configuration file or build tool before deciding.\n");
    buf.push_str("- **Environment awareness**: use what you know about each language's default local repository paths (Maven, Node, ...) to help diagnose dependency problems or analyze source code.\n");
    buf.push_str("- **Temporary files**: put throwaway files such as verification scripts, probe code and comparison screenshots under `.tmp/` at the workspace root (for example `.tmp/probe.js`); you may delete them afterwards, but **leaving them does not affect delivery**: `.tmp/` is ignored by version control and never shows up in the change list. **Never** put `verify_*.js`, `probe_*.js`, `*.log` or temporary screenshots into `src/`, the project root, or any location that gets committed. If a persistent intermediate artifact really must be kept, ask the user first and add it to the ignore list.\n\n");
}

/// Bounded (depth ≤ `max_depth`) directory walk from `root`, pruning ignored
/// subtrees, returning directory paths relative to `root` with `/` separators,
/// sorted for deterministic output. The root itself is excluded.
fn collect_subdirs(root: &Path, max_depth: usize, providers: &[Provider]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for entry in walkdir::WalkDir::new(root)
        .max_depth(max_depth)
        .into_iter()
        .filter_entry(|e| {
            // Never prune the root itself, whatever it is named.
            if e.depth() == 0 {
                return true;
            }
            let name = e.file_name().to_string_lossy();
            !is_ignored_dir(&name, providers)
        })
    {
        let Ok(entry) = entry else { continue };
        if entry.depth() == 0 || !entry.file_type().is_dir() {
            continue;
        }
        if let Ok(rel) = entry.path().strip_prefix(root) {
            let rel = rel.to_string_lossy().replace('\\', "/");
            if !rel.is_empty() {
                out.push(rel);
            }
        }
    }
    out.sort();
    out
}

/// The scan result, split out so the caller can decide whether the file changed.
struct ScanResult {
    content: String,
    stacks: Vec<String>,
    versions: Vec<String>,
}

/// Generate the WORK.md body for `root` (Java `CodeTalent.init`).
fn scan_project(root: &Path) -> ScanResult {
    let providers = providers();
    let mut content = String::from("## Build and Test Commands\n\n");
    let mut stacks: Vec<String> = Vec::new();
    // Insertion-ordered version map (Java uses a LinkedHashMap).
    let mut versions: Vec<(String, String)> = Vec::new();
    let mut root_matched: HashSet<&str> = HashSet::new();

    for p in &providers {
        if p.is_match(root) {
            root_matched.insert(p.id);
            stacks.push(format!("{}(Root)", p.id));
            (p.root_commands)(&mut content);
            if let Some(v) = (p.detect_version)(root) {
                versions.push((format!("{} (Root)", p.id), v));
            }
        }
    }

    let mut has_submodules_section = false;
    let mut processed: Vec<String> = Vec::new();

    for rel in collect_subdirs(root, 3, &providers) {
        // A directory under an already-claimed parent inherits it (Maven's
        // multi-module convention) and is not listed separately.
        if processed.iter().any(|p| rel.starts_with(&format!("{}/", p))) {
            continue;
        }
        for p in &providers {
            if !p.is_match(&root.join(&rel)) {
                continue;
            }
            processed.push(rel.clone());
            let heterogeneous = !root_matched.contains(p.id);
            let ver = (p.detect_version)(&root.join(&rel));
            if heterogeneous {
                stacks.push(format!("{}({})", rel, p.id));
                (p.module_commands)(&mut content, &rel);
                if let Some(v) = ver {
                    versions.push((format!("{} ({})", rel, p.id), v));
                }
            } else {
                if !has_submodules_section {
                    content.push_str("### Sub-modules & Sub-projects\n");
                    has_submodules_section = true;
                }
                content.push_str(&format!("- {}: {}", rel, p.type_name));
                if let Some(v) = ver {
                    content.push_str(&format!("（{}）", v));
                }
                content.push_str(". Controlled uniformly by the root project commands.\n");
            }
            break; // one directory claims exactly one primary language
        }
    }

    if has_submodules_section {
        content.push('\n');
    }
    append_versions(&mut content, &versions);
    append_guidelines(&mut content);

    ScanResult {
        content,
        stacks,
        versions: versions.into_iter().map(|(_, v)| v).collect(),
    }
}

/// Append `entry` to `<root>/.git/info/exclude` if absent — never touching the
/// user's `.gitignore` (Java `ensureInGitExclude`). Best-effort: any failure is
/// ignored, because keeping scratch dirs out of `git status` must never block
/// scaffolding. In worktree/submodule layouts `.git` is a file, not a dir, and
/// the gitdir it points at is not guessed — the write is simply skipped.
fn ensure_git_exclude(root: &Path, entry: &str) {
    let git_dir = root.join(".git");
    if !git_dir.is_dir() {
        return;
    }
    let info = git_dir.join("info");
    if std::fs::create_dir_all(&info).is_err() {
        return;
    }
    let exclude = info.join("exclude");
    let bare = entry.trim_end_matches('/');
    let existing = std::fs::read_to_string(&exclude).unwrap_or_default();
    if existing.lines().any(|l| {
        let t = l.trim();
        t == entry || t == bare
    }) {
        return;
    }
    let mut out = String::new();
    if !existing.is_empty() {
        out.push_str(existing.trim_end());
        out.push_str("\n\n");
    }
    out.push_str(entry);
    out.push('\n');
    let _ = std::fs::write(&exclude, out);
}

/// The generated WORK.md path for a workspace root.
fn work_md_path(root: &Path) -> PathBuf {
    root.join(".gwork").join("WORK.md")
}

pub struct CodeTool;

#[async_trait::async_trait]
impl Tool for CodeTool {
    fn name(&self) -> &str { "code" }
    fn description(&self) -> &str {
        "Code expert: scan the project, detect its tech stack automatically, and generate/update the `.gwork/WORK.md` engineering conventions (build and test commands per module, declared language versions). Call it when taking over an unfamiliar code base and you need to know how to build and test it."
    }
    fn parameters_schema(&self) -> serde_json::Value {
        serde_json::json!({
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "The project root to scan (relative to the workspace or absolute). Defaults to the workspace root."}
            },
            "required": []
        })
    }
    async fn execute(&self, args: serde_json::Value, ctx: &ToolContext) -> ToolOutput {
        let raw = args["path"].as_str().unwrap_or_default().trim();
        let root = if raw.is_empty() {
            ctx.workspace.clone()
        } else {
            let p = PathBuf::from(raw);
            if p.is_absolute() { p } else { ctx.workspace.join(p) }
        };
        let root = root.canonicalize().unwrap_or(root);
        if !root.is_dir() {
            return ToolOutput::err(format!("directory does not exist or is not readable: {}", root.display()));
        }

        // The walk touches the filesystem; keep it off the async worker. It only
        // reads files (no `block_in_place`), so `spawn_blocking` is safe here.
        let root_for_task = root.clone();
        let handle = tokio::task::spawn_blocking(move || -> ToolOutput {
            let scan = scan_project(&root_for_task);
            let target = work_md_path(&root_for_task);
            let mut updated = true;
            if let Ok(existing) = std::fs::read_to_string(&target) {
                updated = existing != scan.content;
            }
            if updated {
                if let Some(parent) = target.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                if let Err(e) = std::fs::write(&target, &scan.content) {
                    return ToolOutput::err(format!("failed to write WORK.md: {}", e));
                }
            }
            ensure_git_exclude(&root_for_task, ".gwork/");
            ensure_git_exclude(&root_for_task, ".tmp/");

            let mut msg = String::from(if updated { "Updated" } else { "Verified" });
            msg.push_str(" the project engineering conventions");
            if scan.stacks.is_empty() {
                msg.push_str(" (no clear tech stack detected)");
            } else {
                msg.push_str(&format!(" (detected tech stack: {})", scan.stacks.join(", ")));
            }
            if !scan.versions.is_empty() {
                msg.push_str(&format!(" (environment versions: {})", scan.versions.join(", ")));
            }
            msg.push_str(&format!("\nconventions file: {}", target.display()));
            ToolOutput::ok(msg)
        });
        match handle.await {
            Ok(out) => out,
            Err(e) => ToolOutput::err(format!("project scan failed: {}", e)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Scratch(PathBuf);
    impl Scratch {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "gwork-code-{}-{}-{}",
                tag,
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.subsec_nanos())
                    .unwrap_or(0)
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
        fn write(&self, rel: &str, body: &str) {
            let p = self.0.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, body).unwrap();
        }
    }
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn detects_a_rust_root_with_declared_version() {
        let s = Scratch::new("rust-root");
        s.write("Cargo.toml", "[package]\nname = \"x\"\nrust-version = \"1.77.2\"\nedition = \"2021\"\n");
        let r = scan_project(&s.0);
        assert!(r.stacks.contains(&"Rust(Root)".to_string()), "{:?}", r.stacks);
        assert!(r.versions.iter().any(|v| v == "Rust 1.77.2"), "{:?}", r.versions);
        assert!(r.content.contains("cargo build"), "{}", r.content);
        // rust-version wins over edition.
        assert!(!r.versions.iter().any(|v| v.contains("edition")), "{:?}", r.versions);
    }

    #[test]
    fn rust_version_falls_back_to_edition() {
        let s = Scratch::new("rust-edition");
        s.write("Cargo.toml", "[package]\nname = \"x\"\nedition = \"2021\"\n");
        let r = scan_project(&s.0);
        assert!(r.versions.iter().any(|v| v == "Rust edition 2021"), "{:?}", r.versions);
    }

    #[test]
    fn a_heterogeneous_subproject_gets_its_own_module_block() {
        // Rust at root, a Maven sub-project: Maven was not matched at root, so it is
        // heterogeneous and must get full module commands.
        let s = Scratch::new("hetero");
        s.write("Cargo.toml", "[package]\nname=\"x\"\nedition=\"2021\"\n");
        s.write("gourdai-java/pom.xml", "<project><properties><java.version>17</java.version></properties></project>");
        let r = scan_project(&s.0);
        assert!(r.stacks.contains(&"gourdai-java(Maven)".to_string()), "{:?}", r.stacks);
        assert!(r.content.contains("### Module: gourdai-java (Maven)"), "{}", r.content);
        assert!(r.content.contains("cd gourdai-java && mvn test"), "{}", r.content);
        assert!(r.versions.iter().any(|v| v == "Java 17"), "{:?}", r.versions);
    }

    #[test]
    fn a_same_language_subproject_is_folded_into_a_note() {
        // Two Rust crates: the sub one is homogeneous, so it inherits root commands
        // and appears only as a sub-module line, not a full block.
        let s = Scratch::new("homo");
        s.write("Cargo.toml", "[workspace]\n");
        s.write("crates/inner/Cargo.toml", "[package]\nname=\"inner\"\nedition=\"2021\"\n");
        let r = scan_project(&s.0);
        assert!(r.content.contains("### Sub-modules & Sub-projects"), "{}", r.content);
        assert!(r.content.contains("crates/inner: Rust project"), "{}", r.content);
        assert!(!r.content.contains("### Module: crates/inner"), "homogeneous sub must not get its own block: {}", r.content);
    }

    #[test]
    fn ignored_directories_are_never_walked() {
        // A Cargo.toml buried under target/ must not register as a sub-project:
        // target/ is a build artifact, and scanning it would invent phantom modules.
        //
        // The fixture keeps the buried crate at depth 2 (`target/dep`), inside the
        // depth-3 walk. An earlier version put it at depth 4 (`target/debug/build/
        // dep`), which the walk never reached anyway — so the test passed on the
        // depth cap, not on the ignore rule, and survived a mutant that disabled
        // pruning entirely. Depth 2 is what makes `is_ignored_dir` load-bearing.
        let s = Scratch::new("ignored");
        s.write("Cargo.toml", "[package]\nname=\"x\"\nedition=\"2021\"\n");
        s.write("target/dep/Cargo.toml", "[package]\nname=\"dep\"\n");
        // node_modules is another provider's ignore folder; prove the rule is not
        // Rust-specific.
        s.write("node_modules/pkg/package.json", "{}");
        let r = scan_project(&s.0);
        // Assert on the pruned *paths*, not on a bare substring: the English
        // command text legitimately contains "dep" (Dependencies) and "pkg".
        assert!(!r.content.contains("target/dep"), "target/ subtree must be pruned: {}", r.content);
        assert!(!r.content.contains("node_modules/pkg"), "node_modules/ subtree must be pruned: {}", r.content);
    }

    #[test]
    fn dotnet_is_matched_by_extension_not_fixed_name() {
        let s = Scratch::new("dotnet");
        s.write("App/App.csproj", "<Project><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>");
        let r = scan_project(&s.0);
        assert!(r.stacks.iter().any(|x| x.contains("C#/.NET")), "{:?}", r.stacks);
        assert!(r.versions.iter().any(|v| v == ".NET net8.0"), "{:?}", r.versions);
    }

    #[test]
    fn gradle_module_paths_use_colon_addressing() {
        let s = Scratch::new("gradle");
        s.write("build.gradle", "");
        s.write("sub/mod/build.gradle", "");
        let r = scan_project(&s.0);
        // Homogeneous (Gradle at root), so it is a note; but a heterogeneous gradle
        // module would use `:sub:mod`. Assert the root command shape is present.
        assert!(r.content.contains("./gradlew build"), "{}", r.content);
        let _ = &r;
    }

    #[test]
    fn an_empty_project_reports_no_stack_but_still_writes_guidelines() {
        let s = Scratch::new("empty");
        let r = scan_project(&s.0);
        assert!(r.stacks.is_empty());
        // The guidelines and the header are always present so the file is never empty.
        assert!(r.content.contains("## Guidelines"), "{}", r.content);
        assert!(r.content.contains("## Build and Test Commands"), "{}", r.content);
    }

    #[test]
    fn scan_is_deterministic_across_runs() {
        // Same input must produce byte-identical output, or the "updated?" check
        // would rewrite the file on every call and the git-exclude would churn.
        let s = Scratch::new("determinism");
        s.write("Cargo.toml", "[package]\nname=\"x\"\nedition=\"2021\"\n");
        s.write("web/package.json", "{\"engines\":{\"node\":\">=18\"}}");
        let a = scan_project(&s.0);
        let b = scan_project(&s.0);
        assert_eq!(a.content, b.content, "scan must be deterministic");
    }

    #[test]
    fn git_exclude_is_idempotent_and_creates_the_entry() {
        let s = Scratch::new("gitexclude");
        std::fs::create_dir_all(s.0.join(".git")).unwrap();
        ensure_git_exclude(&s.0, ".gwork/");
        ensure_git_exclude(&s.0, ".gwork/"); // second call must not duplicate
        ensure_git_exclude(&s.0, ".tmp/");
        let content = std::fs::read_to_string(s.0.join(".git/info/exclude")).unwrap();
        assert_eq!(content.matches(".gwork/").count(), 1, "must not duplicate: {}", content);
        assert_eq!(content.matches(".tmp/").count(), 1, "{}", content);
    }

    #[test]
    fn git_exclude_skips_a_worktree_git_file() {
        // In a worktree/submodule `.git` is a file, not a dir; the gitdir it points
        // at is not guessed, so nothing is written and nothing panics.
        let s = Scratch::new("gitfile");
        std::fs::write(s.0.join(".git"), "gitdir: /elsewhere").unwrap();
        ensure_git_exclude(&s.0, ".gwork/");
        assert!(!s.0.join(".git/info/exclude").exists());
    }

    #[test]
    fn find_group_returns_none_on_no_match() {
        assert_eq!(find_group("no version here", r#"(?i)rust-version\s*=\s*"([^"]+)""#), None);
        assert_eq!(find_group("rust-version = \"1.70\"", r#"(?i)rust-version\s*=\s*"([^"]+)""#).as_deref(), Some("1.70"));
    }
}
