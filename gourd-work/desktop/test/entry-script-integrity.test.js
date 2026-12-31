// 入口页脚本引用完整性契约。
//
// 【为什么需要】2026-12-30 codereview 实测：ui/index.html 里挂着一行
//   `<script src="/js/app-history-row-park.js"></script>`
// 而该文件在磁盘上根本不存在、也从未被 git 跟踪过（历史里搜不到任何提交）。
// 后果是**每次启动都打一条 404**，且没有任何测试能发现 —— 现有契约只断言
// app-bootstrap.js 的 APP_SCRIPTS 列表，不检查 index.html 自己的 <script>。
//
// 这条契约把「入口页引用的每个本地 js 都必须真实存在」钉死，杜绝同类残留。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const UI = path.join(__dirname, '..', 'ui');
const INDEX = path.join(UI, 'index.html');

/* 只取「同源 /js/...」形态；第三方目录（highlight/、monaco/）由各自的加载器自举，
   不在此契约范围内。 */
const LOCAL_SCRIPT_RE = /<script\s+src="\/(js\/[^"?]+\.js)"/g;

test('index.html 引用的每个本地 js 都必须真实存在（不得留下 404 残留）', () => {
    const html = fs.readFileSync(INDEX, 'utf8');
    const refs = [];
    let m;
    while ((m = LOCAL_SCRIPT_RE.exec(html)) !== null) refs.push(m[1]);

    assert.ok(refs.length > 0, 'index.html 未引用任何 /js/ 脚本，正则或页面结构可能已变');
    const missing = refs.filter((rel) => !fs.existsSync(path.join(UI, rel)));
    assert.deepEqual(
        missing, [],
        'index.html 引用了不存在的脚本（启动必 404）：' + missing.join(', ')
    );
});

test('app-bootstrap.js 的 APP_SCRIPTS 同样必须逐个存在（装配期才加载，404 更隐蔽）', () => {
    const boot = fs.readFileSync(path.join(UI, 'js', 'app-bootstrap.js'), 'utf8');
    const start = boot.indexOf('var APP_SCRIPTS = [');
    assert.ok(start >= 0, 'app-bootstrap.js 里找不到 APP_SCRIPTS');
    const end = boot.indexOf('];', start);
    const list = boot.slice(start, end);
    const refs = [];
    const re = /'(\/js\/[^'?]+\.js)'/g;
    let m;
    while ((m = re.exec(list)) !== null) refs.push(m[1]);

    assert.ok(refs.length > 0, 'APP_SCRIPTS 为空，装配链可能已改');
    const missing = refs.filter((rel) => !fs.existsSync(path.join(UI, rel.replace(/^\//, ''))));
    assert.deepEqual(missing, [], 'APP_SCRIPTS 引用了不存在的脚本：' + missing.join(', '));
});

/* 【2026-12-30 codereview · 未跟踪文件是「本地能跑、发布必炸」的隐形雷】
   app-event-delegate.js / app-lazy-turn.js 本轮之前【只存在于工作区】、从未被 git 跟踪：
   · 本机 `node --test` 全绿、桌面壳本地也能跑（文件就在磁盘上）；
   · 但任何「按 git 索引取文件」的流程——CI 检出、release 打包、协作者克隆——都拿不到它。
     装配链一缺这两个文件，委托层的动作表无处注册，**整个消息流的点击全部失效**
     （工具卡/思考/智能体卡/批次盖子/整轮摘要/复制/代码块按钮/图片灯箱），且不会报 404
     以外的任何错误。
   上一条契约只查「磁盘上存在」，恰好放过这种形态。本条钉「必须被 git 跟踪」。 */
test('APP_SCRIPTS 里的每个脚本都必须被 git 跟踪（本地存在 ≠ 能发布）', (t) => {
    const boot = fs.readFileSync(path.join(UI, 'js', 'app-bootstrap.js'), 'utf8');
    const start = boot.indexOf('var APP_SCRIPTS = [');
    const end = boot.indexOf('];', start);
    const refs = [];
    const re = /'(\/js\/[^'?]+\.js)'/g;
    let m;
    while ((m = re.exec(boot.slice(start, end))) !== null) refs.push(m[1]);
    assert.ok(refs.length > 0, 'APP_SCRIPTS 为空，装配链可能已改');

    let tracked;
    try {
        /* cwd=ui：git ls-files 的路径相对【仓库根】而非 cwd，故用 `js` 前缀筛出本目录
           （仓库根下的 ui/ 即本 UI 目录），再补成 APP_SCRIPTS 里的 '/js/xxx.js' 形态。 */
        tracked = require('node:child_process').execSync(
            'git ls-files -- js', { cwd: UI, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
        ).split(/\r?\n/).filter(Boolean).map((p) => '/' + p);
    } catch (e) {
        /* 非 git 工作区（源码包 / 导出目录）无法判定跟踪态：跳过而不是假装通过。 */
        t.skip('无法执行 git ls-files（可能不在 git 工作区），跳过跟踪态校验');
        return;
    }
    assert.ok(tracked.length > 0, 'git ls-files 返回空集（cwd 或路径前缀不对），拒绝以空集冒充通过');
    const untracked = refs.filter((rel) => !tracked.includes(rel));
    assert.deepEqual(untracked, [],
        'APP_SCRIPTS 引用了未被 git 跟踪的脚本（本地能跑、CI/发布必缺）：' + untracked.join(', '));
});

