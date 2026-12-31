/**
 * 契约测试：右侧消息导航刻度带必须表达【整段对话】，而不是只表达「已进入 DOM 的部分」。
 *
 * 用户报障（2026-12-31）：「这侧栏的消息展示有点问题，我们不是改成分用户消息加载了嘛，
 * 但是这块初始加载的时候是不全的，刷新拉取最新的时候才会增加一个」。
 * 红框指的是内容区右缘的刻度带（#chatHistoryRail）。
 *
 * 根因：首屏按轮分页（REPLAY_PAGE_ROUNDS=1，见 first-page-rounds-contract）后 DOM 里只有
 * 最新一问一答，而 collectRailMessages 只扫 DOM 里的 .msg-row.user → 刻度只剩 1 根；
 * 刷新/切回时 DOM 恰好还留着上一次翻页的结果才多出几根 —— 正是「初始不全、刷新才 +1」。
 *
 * 服务端 /web/chat/replay 的 rounds 页【早已】返回 totalRounds（全部轮数），前端只读了
 * remainingRounds 给「加载更早」按钮计数，把它整个丢掉。修复把未加载的更早轮次也画成
 * 占位刻度（淡色、无正文），点击时先把历史翻到那一轮再定位。
 *
 * 同一报障的追问：「还有个问题，你要看看现在有的加载要点击才能加载，正常不是我滚动就
 * 加载的嘛」。根因：自动翻页只挂在 IntersectionObserver 上，而首屏 rounds=1 后内容常
 * 不足一屏、scrollTop 恒为 0 —— 滚轮滚不动、IO 永远等不到交叉，入口退化成「点按钮」。
 *
 * 性能/内存约束（本文件一并锁住）：不新增内核接口、不预取任何历史正文、只多存一个数字；
 * 刻度上限仍是 HISTORY_RAIL_MAX_TICKS（超出均匀采样），不会因为会话有 300 轮就建 300 个节点；
 * 点击占位刻度的翻页复用既有 beforeSeq 游标分页链，且有页数上限，绝不无限翻。
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const UI = path.resolve(__dirname, '..', 'ui');
const read = p => fs.readFileSync(path.join(UI, p), 'utf8').replace(/^\uFEFF/, '');
const history = read('js/app-history.js');
const base = read('js/app-base.js');
const css = read('css/app.css');
const stripComments = s => s.replace(/\/\*[\s\S]*?\*\//g, '');
const clean = stripComments(history);

/* 取函数体（首匹配到平衡花括号收口，剥注释后解析）。 */
function fnBody(src, name) {
    const i = src.indexOf('function ' + name + '(');
    assert.ok(i >= 0, '函数缺失: ' + name);
    const open = src.indexOf('{', i);
    let d = 1, j = open + 1;
    while (j < src.length && d > 0) {
        if (src[j] === '{') d++;
        else if (src[j] === '}') d--;
        j++;
    }
    return src.slice(open + 1, j - 1);
}

test('★ 初始加载必须把服务端 totalRounds 落到会话上（不能只读 remainingRounds）', () => {
    const load = fnBody(clean, 'loadMessages');
    assert.match(load, /sess\._replayTotalRounds\s*=/,
        'totalRounds 是刻度带表达「未加载轮次」的唯一数据源，丢了就只能画 DOM 里已有的那几根');
    assert.match(load, /rpData\.totalRounds/,
        '必须读服务端的 totalRounds，不得由前端猜测');
});

test('★ 翻页响应的 totalRounds 是窗口值，不得覆盖首屏记下的全局总轮数', () => {
    const more = fnBody(clean, 'loadMoreMessages');
    const seg = more.slice(more.indexOf('var moreTotal'));
    assert.match(more, /var moreTotal\s*=\s*Number\(rpData\.totalRounds\)\s*\|\|\s*0/);
    assert.match(seg, /if \(moreTotal && !sess\._replayTotalRounds\)/,
        '带 beforeSeq 的 totalRounds 只是窗口轮数（3 轮翻一页后为 1），覆盖全局值会把占位整批抹掉');
    assert.doesNotMatch(seg, /sess\._replayTotalRounds\s*=\s*moreTotal\s*;/,
        '不得把窗口 totalRounds 直接写成会话总轮数');
});

test('★ collectRailMessages 必须为未加载的更早轮次补占位刻度', () => {
    const fn = fnBody(clean, 'collectRailMessages');
    assert.match(fn, /n === 0 \? railPendingRoundCount\(sess, items\[n\]\.msgIdx\) : missing/,
        '第一条之前用服务端计数兜底；中间缺口只按相邻序号差补，不能把 remaining 重复加进每一段');
    assert.match(fn, /withPending\.push\(\{\s*msgIdx:\s*cursor,\s*row:\s*null,\s*text:\s*'',\s*pending:\s*true\s*\}\)/,
        '占位刻度：row 为 null（无 DOM 行可定位）、pending 标记、按时间正序插在对应缺口');
});

test('★ railPendingRoundCount：以已加载起点序号为主口径，缺失时不凭空捏造', () => {
    const fn = fnBody(clean, 'railPendingRoundCount');
    assert.match(fn, /var from\s*=\s*Number\(loadedFromIdx\)/);
    assert.match(fn, /if \(!\(from > 0\)\) return 0;/, '起点未知或已是第 0 条时不得产生占位');
    assert.match(fn, /Math\.max\(byIndex,\s*byServer,\s*remaining\)/,
        '序号、totalRounds 差值、remainingRounds 三者取较大值，避免字节预算少画');
    assert.doesNotMatch(fn, /if \(!total\) return 0;/,
        'totalRounds 缺失不能直接归零：首屏序号本身就是未加载轮数');
});

test('★ 占位刻度必须能被辨识：淡色样式 + data-rail-pending 分流依据', () => {
    const render = fnBody(clean, 'renderHistoryRail');
    assert.match(render, /is-pending/, '占位刻度必须有独立 class 供 CSS 弱化');
    assert.match(render, /data-rail-pending="1"/,
        '点击分流必须读 data-rail-pending，不能读 class（class 还承担样式与动效）');
    assert.match(css, /\.history-rail-tick\.is-pending \.history-rail-tick-line\s*\{[^}]*opacity:\s*\.45/,
        '占位刻度必须明显淡于已加载刻度，用户才能一眼看出「这些还没加载」');
    /* 悬停仍要给出「可点」的反馈：点了会把历史翻到那一轮。 */
    assert.match(css, /\.history-rail-tick\.is-pending:hover \.history-rail-tick-line/,
        '占位刻度悬停必须有加长/加深反馈，否则看起来像不可点');
});

test('★ 占位数必须进轨道签名，否则翻页后新变「已加载」的刻度永远停在淡色', () => {
    const render = fnBody(clean, 'renderHistoryRail');
    assert.match(render, /railPendingRoundCount\(sess, items\.length \? items\[0\]\.msgIdx : 0\)/,
        '签名里的占位数必须用已加载起点序号，不能把消息数组误传给 helper');
});

test('★ 点击占位刻度：先翻页到目标轮，再定位（不得对不存在的气泡 scrollIntoView）', () => {
    const locate = fnBody(clean, 'locateUserMessage');
    const at = locate.indexOf('if (!$target.length)');
    assert.ok(at > 0, 'locateUserMessage 必须先判断目标是否在 DOM 里');
    const seg = locate.slice(at, at + 260);
    assert.match(seg, /railCanPageToPending\(sess, msgIdx\)/, '目标不在 DOM 时必须走翻页分支');
    assert.match(seg, /railPageToPending\(sess, msgIdx\)/, '翻页分支必须真正发起接力翻页');
});

test('★ 接力翻页：每页只拉一页、由 beforeSeq 游标推进、有页数上限、失败即停', () => {
    const page = fnBody(clean, 'railPageToPending');
    assert.match(page, /railPagingPagesLeft\s*=\s*RAIL_PAGING_MAX_PAGES/,
        '必须设页数上限，否则「目标轮永远翻不到」时会无限翻');
    assert.match(page, /loadMoreMessages\(sess\)/,
        '必须复用既有分页链路（beforeSeq 游标 + 请求锁 + 锚锁 + 看门狗），不另起一套请求');
    assert.match(page, /!\s*loadMoreMessages\(sess\)\)\s*cancelRailPaging\(\)/,
        '本次没发起（被门禁拦下/无更早页）时必须清掉目标与游标，不留悬空接力');

    const cont = fnBody(clean, 'railContinuePaging');
    assert.match(cont, /if \(railPagingTargetIdx < 0\) return;/, '无目标时必须是 no-op');
    assert.match(cont, /cursor >= railPagingCursor/,
        '游标不前进时必须停止：否则空页/失败页会被同一 beforeSeq 反复 prepend');
    assert.match(cont, /railPagingPagesLeft--/, '每翻一页扣一次余额');
});

test('★ 接力续接点挂在「真实会话的 prepend 落地」上，初始加载/游离回放不得参与', () => {
    const done = fnBody(clean, 'replayDoneCore');
    const seg = done.slice(done.indexOf('if (!isolatedReplay && prepend) railContinuePaging()'));
    assert.match(done, /if \(!isolatedReplay && prepend\) railContinuePaging\(\)/,
        '续接必须在这一页真正落地之后；初始加载（prepend=false）没有「更早页在途」的语义');
    /* 必须在 refreshHistoryRail 之后：刻度带已按新的已加载/占位分布重建，定位与高亮才对得上。 */
    const railAt = done.indexOf('window.refreshHistoryRail(true)');
    const contAt = done.indexOf('railContinuePaging()');
    assert.ok(railAt > 0 && contAt > railAt, 'railContinuePaging 必须排在 refreshHistoryRail 之后');
});

test('★ 占位刻度没有 DOM 行：几何判定必须跳过它，不得读到 null.row 崩溃', () => {
    const resolve = fnBody(clean, 'resolveRailActiveIdx');
    assert.match(resolve, /if \(!items\[i\]\.row\) continue;/,
        'resolveRailActiveIdx 遍历取 getBoundingClientRect，row 为 null 时必须跳过');
    assert.match(resolve, /return best >= 0 \? best : items\[0\]\.msgIdx;/,
        '全部为占位时兜底取首条，不得返回 -1 让高亮消失');

    const pin = fnBody(clean, 'railPinStillRelevant');
    assert.match(pin, /if \(!rec\.row\) return !historyRailPinArrived;/,
        '翻页在途时保持锚定（与「滚动在路上」同理），落地后按几何正常判定');
});

test('★ 轨道隐藏 / 键盘接管 / 会话释放都必须作废接力目标（msgIdx 是会话内序号）', () => {
    const render = fnBody(clean, 'renderHistoryRail');
    const hiddenAt = render.indexOf('historyRailPinnedIdx = -1;');
    assert.ok(hiddenAt > 0);
    assert.match(render.slice(hiddenAt, hiddenAt + 400), /cancelRailPaging\(\)/,
        '切会话后继续翻会把新会话的历史翻乱');

    /* 键盘接管：与 releaseRailPin 同一处（PageUp/Home 等都是「用户接管浏览位置」）。 */
    const keyIdx = history.indexOf("$(messagesWrap).on('keydown', function(e) {");
    assert.ok(keyIdx > 0);
    const keyHandler = history.slice(keyIdx, keyIdx + 600);
    assert.match(keyHandler, /cancelRailPaging\(\)/, '键盘接管必须同时取消接力翻页');

    assert.match(stripComments(base), /sess\._replayTotalRounds = 0;/,
        'releaseSessionDom 清空容器时必须一并作废总轮数，否则切回时会在空容器上画出占位刻度');
});

test('★ 首屏落地必须把页内序号平移到 remainingRounds，刻度带才能画出未加载轮次', () => {
    const done = fnBody(clean, 'replayDoneCore');
    const rebaseAt = done.indexOf('rebaseReplayUserMsgIdx(sess, fragment, false)');
    const appendAt = done.indexOf('realContainer.appendChild(fragment)');
    assert.ok(rebaseAt > 0 && appendAt > rebaseAt,
        '首屏平移必须发生在 fragment 进入真实容器之前，否则会把容器里原有实时消息一起改号');
    const prependAt = done.indexOf('rebaseReplayUserMsgIdx(sess, prependedRows, true)');
    const purgeAt = done.indexOf('if (!hasContent && !hasTools && !hasThinking && !hasBadge && !hasTrace)');
    assert.ok(prependAt > purgeAt, '翻页平移必须在空气泡清扫之后，后移宽度才不含已删除空壳');
    assert.match(done, /if \(!prepend && !isolatedReplay\) rebaseReplayUserMsgIdx/,
        '游离按需回放不得改真实会话的消息序号');
});

test('★ 滚动自动加载：长首屏滚轮挂在滚动容器，短首屏滚轮挂在外壳，且只发起一页', () => {
    const gate = fnBody(clean, 'wheelWantsEarlierHistory');
    assert.match(gate, /deltaY < 0/,
        '只认向上滚：向下滚到底部是「看最新」，绝不能触发');
    assert.match(gate, /scrollHeight - messagesWrap\.clientHeight > 1/,
        '必须区分「可滚动」与「短内容不可滚动」：后者 scrollTop 恒为 0，但滚轮到不了 messagesWrap');
    assert.match(gate, /scrollable && messagesWrap\.scrollTop > 1/,
        '内容可滚动时必须先贴顶，中部向上滚不能提前翻页');
    assert.match(gate, /clientX/, '短内容的滚轮会沿祖先链冒泡，必须用指针坐标确认它来自消息区');

    const bindIdx = history.indexOf("$(messagesWrap).on('wheel', onHistoryWheel);");
    assert.ok(bindIdx > 0, '长首屏的滚轮会被 messagesWrap 自己消费，监听必须直接挂在滚动容器上');
    const binds = history.slice(bindIdx, bindIdx + 260);
    assert.match(binds, /messagesWrap\.parentElement\)\.on\('wheel', onHistoryWheel\)/,
        '短首屏滚轮到不了不可滚动的 wrap，外壳也必须挂同一处理器');
    const handler = fnBody(clean, 'onHistoryWheel');
    assert.match(handler, /wheelWantsEarlierHistory\(e\)/, '两层监听必须复用同一判定，不能再写一套条件');
    assert.match(handler, /!wheelSess\._replayLoadingMore/,
        '在途分页期间后续 wheel 必须早退，触控板惯性不能每个事件打一次请求');
    assert.doesNotMatch(handler, /touchmove/,
        'touchmove 没有 deltaY，挂在同一处理器上只会释放锚定、不能作为翻页信号');
    const done = fnBody(clean, 'replayDoneCore');
    assert.doesNotMatch(done, /scrollTop <= 0[\s\S]{0,240}loadMoreMessages\(sess\)/,
        '落地后不得因仍贴顶自动续页：内容不足一屏时会把整段历史连拉进 DOM');
});

test('★ 不新增内核接口、不预取正文：占位刻度只依赖 rounds 页里已有的 totalRounds', () => {
    /* 性能/内存的硬约束：修复不得退化成「首屏多拉几轮」（那正是 2G 内存的成因）。 */
    assert.match(clean, /var REPLAY_PAGE_ROUNDS\s*=\s*1\s*;/,
        '首屏仍必须只加载最新一轮；为凑刻度而多拉轮次会直接回退内存治理');
    assert.match(clean, /var REPLAY_PAGE_MAX_BYTES\s*=\s*24\s*\*\s*1024\s*\*\s*1024\s*;/);
    assert.match(clean, /var HISTORY_RAIL_MAX_TICKS\s*=\s*60;/,
        '刻度上限不得放宽：300 轮的会话也只能有 60 根刻度（均匀采样）');
    /* 不得为占位刻度另发元数据请求。 */
    assert.ok(!/meta=1[^'"]*rail|rail[^'"]*meta=1/.test(clean),
        '不得为刻度带新增 meta 探测请求（totalRounds 已在 rounds 页里）');
});

test('★ 占位刻度文案 12 份语言包齐全（缺失会让浮层出现空白行）', () => {
    const dir = path.join(UI, 'locales');
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.json'));
    assert.ok(files.length >= 12, '语言包数量异常: ' + files.length);
    for (const f of files) {
        const loc = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        const v = loc && loc.history && loc.history.rail_load_round;
        assert.ok(typeof v === 'string' && v.trim().length > 0, f + ' 缺 history.rail_load_round');
        assert.match(v, /\{0\}/, f + ': rail_load_round 必须带 {0} 占位（序号）');
        assert.match(v, /\{1\}/, f + ': rail_load_round 必须带 {1} 占位（总数）');
    }
});

/* ===== 行为级验证：把 collectRailMessages / railPendingRoundCount 抽进 vm 沙箱真跑 =====
   源码形状断言只能锁住「写了这几行」，锁不住「算出来的刻度序列对不对」。
   这里用最小 jQuery 语义桩（$(x).find() 结果既是类数组、又可继续 .attr()/.find()，
   与真实 jQuery 一致）驱动真实函数体。 */
function extractFn(name) {
    const i = clean.indexOf('function ' + name + '(');
    const open = clean.indexOf('{', i);
    let d = 1, j = open + 1;
    while (j < clean.length && d > 0) {
        if (clean[j] === '{') d++;
        else if (clean[j] === '}') d--;
        j++;
    }
    return clean.slice(i, j);
}
function railSandbox(containerRows, sess) {
    function wrap(node) {
        return {
            length: 1, _isWrap: true, _n: node,
            attr: k => node.attrs[k],
            find: sel => hitList((node.kids || []).filter(k => k.sel === sel)),
            text: () => node.text || ''
        };
    }
    function hitList(hits) {
        const o = hits.map(wrap);
        o.length = hits.length;
        o.attr = k => hits.length ? (hits[0].attrs[k] || null) : undefined;
        o.text = () => hits.length ? (hits[0].text || '') : '';
        o.find = sel => hitList(hits.reduce((a, h) => a.concat((h.kids || []).filter(k => k.sel === sel)), []));
        return o;
    }
    if (sess.container && !sess.container.contains) {
        sess.container.contains = node => (sess.container._rows || []).indexOf(node) >= 0;
        sess.container.querySelectorAll = () => sess.container._rows || [];
    }
    const $ = x => {
        if (x && (x._isWrap || (x.length != null && x.attr))) return x;
        if (x && x._rows) return {
            find: sel => hitList(x._rows.filter(row => {
                const m = /\[data-user-msg-idx="(\d+)"\]/.exec(sel || '');
                return !m || row.attrs['data-user-msg-idx'] === m[1];
            }))
        };
        return wrap(x);
    };
    const sb = { $, activeSessionId: 's1', sessionMap: { s1: sess }, GourdI18n: { t: k => k } };
    vm.createContext(sb);
    vm.runInContext(extractFn('railPendingRoundCount'), sb);
    vm.runInContext(extractFn('collectRailMessages'), sb);
    return sb;
}
function railRow(idx, text) {
    const row = {
        attrs: { 'data-user-msg-idx': String(idx) },
        kids: [{ sel: '.user-msg-text', attrs: { 'data-md-raw': text }, kids: [], text: text }],
        classList: { contains: name => name === 'msg-row' || name === 'user' },
        getAttribute: function (k) { return this.attrs[k]; },
        setAttribute: function (k, v) { this.attrs[k] = String(v); },
        querySelectorAll: function () { return [this]; }
    };
    return row;
}

test('行为：total=4 且 DOM 只有第 4 条 → 3 根占位 + 1 根真实，序号连续 0..3', () => {
    const sess = { _replayTotalRounds: 4, container: { _rows: [railRow(3, 'hello')] } };
    const items = railSandbox(null, sess).collectRailMessages();
    assert.deepEqual(Array.from(items, i => i.msgIdx), [0, 1, 2, 3], '序号必须连续且与「第几条用户消息」一一对应');
    assert.deepEqual(Array.from(items, i => !!i.pending), [true, true, true, false], '前 3 轮未加载，必须是占位');
    assert.equal(items[3].text, 'hello', '已加载那根必须保留正文摘要');
    assert.equal(items[0].row, null, '占位刻度没有 DOM 行');
});

test('行为：没有 totalRounds（老内核 / legacy 路径）→ 零占位，行为与改前逐字一致', () => {
    const sess = { container: { _rows: [railRow(0, 'hi')] } };
    const items = railSandbox(null, sess).collectRailMessages();
    assert.equal(items.length, 1);
    assert.equal(items[0].pending, undefined);
    assert.equal(items[0].text, 'hi');
});

test('行为：全部轮次都已加载 → 零占位（不会凭空多出刻度）', () => {
    const sess = { _replayTotalRounds: 2, container: { _rows: [railRow(0, 'a'), railRow(1, 'b')] } };
    const items = railSandbox(null, sess).collectRailMessages();
    assert.deepEqual(Array.from(items, i => i.msgIdx), [0, 1]);
    assert.ok(Array.from(items, i => !!i.pending).every(p => !p));
});

test('行为：railPendingRoundCount 以起点序号为准，服务端计数只作下限', () => {
    const sb = railSandbox(null, {});
    assert.equal(sb.railPendingRoundCount({}, 0), 0, '已加载起点就是第 0 条 → 0');
    assert.equal(sb.railPendingRoundCount({}, 3), 3, '无 totalRounds 时序号本身就是未加载轮数');
    assert.equal(sb.railPendingRoundCount({ _replayTotalRounds: 2, _replayRemainingRounds: 4 }, 1), 4,
        '字节预算把一轮截成多次翻页时，remainingRounds 不得被序号钳小');
    assert.equal(sb.railPendingRoundCount({ _replayTotalRounds: 1 }, 3), 3,
        '翻页窗口值小于已加载序号时，不得把已存在的占位抹掉');
});

test('行为：首屏 remaining=6 且本页序号从 0 起 → 平移到第 6 条，刻度补出 0..5', () => {
    const sess = {
        _replayRemainingRounds: 6,
        _replayTotalRounds: 7,
        userMsgCounter: 1,
        container: { _rows: [] }
    };
    const page = [railRow(0, 'latest')];
    const sb = railSandbox(null, sess);
    vm.runInContext(extractFn('rebaseReplayUserMsgIdx'), sb);
    assert.equal(sb.rebaseReplayUserMsgIdx(sess, page, false), 6);
    assert.equal(page[0].attrs['data-user-msg-idx'], '6', '最后一轮必须落在全局第 6 条，不能停在页内第 0 条');
    sess.container._rows = page;
    const items = sb.collectRailMessages();
    assert.deepEqual(Array.from(items, i => i.msgIdx), [0, 1, 2, 3, 4, 5, 6]);
    assert.equal(items.filter(i => i.pending).length, 6, '截图里的 6 条未加载消息必须变成 6 根占位刻度');
    assert.equal(items[6].pending, undefined);
});

test('行为：翻页插入更早一轮后，旧序号后移、新页从 0 起，占位相应减少', () => {
    const old = railRow(6, 'latest');
    const fresh = railRow(0, 'older');
    const container = { _rows: [fresh, old] };
    fresh.parent = container;
    old.parent = container;
    const sess = { userMsgCounter: 7, container: container };
    const sb = railSandbox(null, sess);
    vm.runInContext(extractFn('rebaseReplayUserMsgIdx'), sb);
    assert.equal(sb.rebaseReplayUserMsgIdx(sess, [fresh], true), 1);
    assert.equal(fresh.attrs['data-user-msg-idx'], '0');
    assert.equal(old.attrs['data-user-msg-idx'], '7', '已加载尾部必须整体后移一页宽度');
    sess._replayTotalRounds = 8;
    sess._replayRemainingRounds = 6;
    const items = sb.collectRailMessages();
    assert.deepEqual(Array.from(items, i => i.msgIdx), [0, 1, 2, 3, 4, 5, 6, 7]);
    assert.deepEqual(Array.from(items, i => !!i.pending), [false, true, true, true, true, true, true, false],
        '新页占第 0 条且已加载；中间 1..6 仍是未加载占位，尾部第 7 条是原来的最新一轮');
});

test('行为：长首屏贴顶向上滚只加载一页，中部、向下和区域外都不加载', () => {
    const calls = [];
    const shell = {
        getBoundingClientRect: () => ({ left: 0, top: 0, right: 800, bottom: 600 })
    };
    const wrap = {
        parentElement: shell,
        scrollHeight: 2400,
        clientHeight: 600,
        scrollTop: 0
    };
    const sess = { _replayLoadingMore: false };
    const sb = {
        messagesWrap: wrap,
        activeSessionId: 's1',
        sessionMap: { s1: sess },
        loadMoreMessages: function (target) { calls.push(target); return true; },
        releaseRailPin: function () {}
    };
    vm.createContext(sb);
    vm.runInContext(extractFn('wheelWantsEarlierHistory'), sb);
    vm.runInContext(extractFn('onHistoryWheel'), sb);
    const wheel = (deltaY, x, y) => sb.onHistoryWheel({ deltaY: deltaY, clientX: x, clientY: y });
    wheel(-40, 120, 80);
    assert.equal(calls.length, 1, '长首屏已经贴顶时，消息区内向上滚必须加载一页');
    sess._replayLoadingMore = true;
    wheel(-40, 120, 80);
    assert.equal(calls.length, 1, '分页在途时后续滚轮不得再打请求');
    sess._replayLoadingMore = false;
    wrap.scrollTop = 300;
    wheel(-40, 120, 80);
    assert.equal(calls.length, 1, '中部向上滚只是阅读，不得提前翻页');
    wrap.scrollTop = 0;
    wheel(40, 120, 80);
    assert.equal(calls.length, 1, '向下滚是看最新，不得触发');
    wheel(-40, 900, 80);
    assert.equal(calls.length, 1, '消息区外的向上滚不得触发');
});

test('行为：最早占位轮在 totalRounds 偏小时仍可翻，越界序号不可翻', () => {
    const sb = railSandbox(null, {});
    vm.runInContext(extractFn('railCanPageToPending'), sb);
    const sess = {
        container: { _rows: [railRow(3, 'latest')] },
        _replayTotalRounds: 2,
        _replayHasMore: true,
        _replayFirstSeq: 40
    };
    assert.equal(sb.railCanPageToPending(sess, 0), true, '第 0 轮尚未加载且仍有更早页，必须可翻');
    sess._replayHasMore = false;
    assert.equal(sb.railCanPageToPending(sess, 9), false, '没有更早页时越界序号不得发起请求');
});
