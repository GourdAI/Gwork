/* 契约：侧栏项目内会话「溢出折叠」——默认只露 PROJ_SESSION_PREVIEW(10) 条，更早的留在
   DOM 里由 CSS 隐藏，尾部给「展开更多」按钮。
   口径实现全部在 test/helpers/sidebar-proj-overflow-check.js 的 checkAll(dir)（无 node:test
   依赖，可被子进程 require）；本文件只做：① 主断言 ② 变异必红 ③ 子进程复用自检。 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { checkAll, DESKTOP } = require('./helpers/sidebar-proj-overflow-check.js');

test('侧栏项目会话溢出折叠：全部口径', () => {
    const fails = checkAll(DESKTOP);
    assert.deepStrictEqual(fails, [], fails.join('\n'));
});

/* ---- 变异：每条变异都必须让 checkAll 变红（证明断言不是摆设） ----
   【2026-12 并行竞态修复 · 权威源零写入】
   旧写法：writeFileSync(权威 ui/...) → checkAll(DESKTOP) → finally 还原。
   node --test 默认按文件并行开多个进程，变异窗口里别的测试文件读到的是被改坏的
   app.css / app-history.js：本地实测 EBUSY（写撞读）、干净 worktree 全量实测
   turn-batch-window B2 / turn-batch 接线锁 / tool-args ③b 三处假红（单跑全绿）。
   现改为复制 ui/ 到临时沙箱，只在沙箱里变异并 checkAll(沙箱)，权威源全程零写入。
   与 expand-scroll-and-indent 的 makeSandbox 同手法。 */
const os = require('node:os');
function makeSandbox() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gourd-sbpo-'));
    fs.cpSync(path.join(DESKTOP, 'ui'), path.join(dir, 'ui'), { recursive: true });
    return dir;
}
const MUTANTS = [
    ['阈值改 5', 'js/app-history.js', 'var PROJ_SESSION_PREVIEW = 10;', 'var PROJ_SESSION_PREVIEW = 5;', /PROJ_SESSION_PREVIEW 必须为 10/],
    ['溢出行不打标', 'js/app-history.js', "if (overflow) cls += ' proj-overflow-row';", "if (overflow) cls += '';", /overflow 只能追加/],
    ['去掉活动会话强制展开', 'js/app-history.js', 'var showAll = manual === true || idxActive;', 'var showAll = manual === true;', /活动会话落在溢出区\(17\)：强制全露/],
    ['活动会话在预览区也强制展开', 'js/app-history.js', 'manual === undefined && currentChatIndex >= pm.start + PROJ_SESSION_PREVIEW &&', 'manual === undefined && currentChatIndex >= pm.start &&', /活动会话在预览区/],
    /* codereview 抓出的真缺陷：活动会话在溢出区时手动收起被 idxActive 顶回，按钮失效 */
    ['手动收起被活动会话顶回（收起失效）', 'js/app-history.js', 'var manual = _projShowAll[pm.path];', 'var manual = _projShowAll[pm.path] === true ? true : undefined;', /手动收起：必须真的折叠/],
    ['CSS 隐藏规则选择器写错（不再命中溢出行）', 'css/app.css', '.proj-sessions.overflow .sidebar-item.proj-overflow-row:not([style*="display"]) { display: none; }', '.proj-sessions.overflow .sidebar-item.proj-overflow-rowx:not([style*="display"]) { display: none; }', /必须只隐藏「无 inline display」的溢出行/],
    /* codereview 两轮实证：加 !important 会压掉过滤器的 inline none（搜 s15 露 13 条）；去掉 :not 又压不过 .show() 的 inline flex */
    ['隐藏规则加 !important（压掉过滤器的 inline none，未命中行全露）', 'css/app.css', '.proj-sessions.overflow .sidebar-item.proj-overflow-row:not([style*="display"]) { display: none; }', '.proj-sessions.overflow .sidebar-item.proj-overflow-row:not([style*="display"]) { display: none !important; }', /不得 !important/],
    ['隐藏规则去掉 :not([style*=display])（被 .show() 的 inline flex 复活）', 'css/app.css', '.proj-sessions.overflow .sidebar-item.proj-overflow-row:not([style*="display"]) { display: none; }', '.proj-sessions.overflow .sidebar-item.proj-overflow-row { display: none; }', /不得存在不带 :not/],
    ['过滤态露出规则缺失（溢出区会话搜不到）', 'css/app.css', '.sidebar-list.sidebar-filtering .proj-sessions.overflow .sidebar-item.proj-overflow-row { display: flex; }', '', /过滤态必须有「露出溢出行」规则/],
    ['过滤态露出规则加 !important（未命中行全露）', 'css/app.css', '.sidebar-list.sidebar-filtering .proj-sessions.overflow .sidebar-item.proj-overflow-row { display: flex; }', '.sidebar-list.sidebar-filtering .proj-sessions.overflow .sidebar-item.proj-overflow-row { display: flex !important; }', /不带 !important/],
    ['过滤态按钮不隐藏', 'css/app.css', '.sidebar-list.sidebar-filtering .proj-show-more { display: none !important; }', '', /过滤态必须隐藏「展开更多」/],
    /* 非过滤态不清 inline：清空搜索后溢出行被 .show() 写的 inline flex 复活 */
    ['非过滤态不清溢出行 inline', 'js/app-history.js', "for (var s2 = 0; s2 < stale.length; s2++) stale[s2].style.display = '';", "for (var s2 = 0; s2 < stale.length; s2++) stale[s2].style.display = 'flex';", /非过滤态必须清掉溢出行的 inline display/],
    ['无分组早退挪到清 inline 之前', 'js/app-history.js', "if (!filtering) {\n        var stale =", "if (!historyList.querySelectorAll('.ws-group').length) return;\n    if (!filtering) {\n        var stale =", /不得有任何早退 return/],
    ['箭头不旋转', 'css/app.css', '.proj-show-more[aria-expanded="true"] .proj-show-more-chevron { transform: rotate(-135deg) translate(-1px, 1px); }', '', /箭头必须旋转/],
    ['去掉渐隐条', 'css/app.css', '.proj-show-more::before {', '.proj-show-more-xbefore {', /渐隐条/],
    /* codereview 抓出的真缺陷：overflow:hidden 把盒外的 ::before 渐隐条整个裁掉 */
    ['按钮加回 overflow:hidden（裁掉渐隐条）', 'css/app.css', "position: relative; transition: color 0.15s, background 0.15s;\n}", "position: relative; transition: color 0.15s, background 0.15s;\n    overflow: hidden;\n}", /不得 overflow:hidden/],
    ['文字子元素去掉省略', 'css/app.css', '.proj-show-more-text { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }', '.proj-show-more-text { flex: 1; min-width: 0; white-space: nowrap; }', /文字子元素必须自己承担省略/]
];

for (const [name, relFile, from, to, expect] of MUTANTS) {
    test('变异必红：' + name, () => {
        const sandbox = makeSandbox();
        let fails = [];
        try {
            const file = path.join(sandbox, 'ui', relFile);
            /* 【2026-12 CI 修复】沙箱副本先归一成 LF 再匹配：仓库 blob 是 LF，
               Linux CI checkout 是 LF，Windows 本地靠 autocrlf 才是 CRLF。锚点统一
               写 LF，任一行尾下都能真实命中，不会在 CI 上静默落空。 */
            const orig = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
            assert.ok(orig.indexOf(from) >= 0, '变异锚点不存在: ' + from.slice(0, 60));
            fs.writeFileSync(file, orig.replace(from, to));
            fails = checkAll(sandbox);
        } finally {
            fs.rmSync(sandbox, { recursive: true, force: true });
        }
        assert.ok(fails.some((f) => expect.test(f)), '变异未被捕获: ' + name + ' fails=' + JSON.stringify(fails));
    });
}

/* 变异 harness 自检：checkAll 必须能被独立进程 require 并返回 0 条失败。
   helper 模块不含 test()，子进程 require 不会递归执行测试。 */
test('checkAll 可被外部进程复用（变异 harness 自检）', () => {
    const helper = path.join(__dirname, 'helpers', 'sidebar-proj-overflow-check.js');
    const script = path.join(__dirname, '..', '..', '.tmp', 'check-all-probe.js');
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(script, 'const m=require(' + JSON.stringify(helper) + ');process.stdout.write(String(m.checkAll(' + JSON.stringify(DESKTOP) + ').length));');
    try {
        const out = execFileSync(process.execPath, [script], { encoding: 'utf8' });
        assert.strictEqual(out.trim(), '0');
    } finally {
        fs.rmSync(script, { force: true });
    }
});
