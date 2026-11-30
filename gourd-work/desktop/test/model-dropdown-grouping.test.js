'use strict';
/* ===== test/model-dropdown-grouping.test.js =====
 * 模型下拉分组：ModelListOrder.buildEntries + GourdModelDropdown.toSegments。
 *
 * 回归背景（2026-11-27 用户报障）：下拉里同一渠道渲染出两个同名标题
 * （「Aionly 209」+「Aionly 10」）。根因：
 *   1) 内核 settings.models 是 IndexMap，顺序 = settings.json 物理顺序；
 *      「同步模型」对已有条目原地更新不挪位，新条目追加尾部 → 同渠道模型被其它渠道隔开。
 *   2) 前端 toSegments 改前严格按「相邻」分段，隔开即多一个标题。
 *   3) 11-10 加的 providerId 主键分组在 Rust 内核下从未生效（ModelConfig 无该字段、
 *      /web/chat/models 不下发），分组键实际恒为 provider 名称。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const Order = require('../ui/js/model-list-order.js');
const DD = require('../ui/js/model-dropdown-ui.js');

function mk(provider, model) {
    return { name: provider + '-' + model, model: model, provider: provider };
}

test('同一渠道被其它渠道隔开时，toSegments 只出一个标题并合并计数', () => {
    // A×2 → B → A×3（模拟「后给 A 同步新模型」追加到尾部）
    const models = [mk('Aionly', 'm1'), mk('Aionly', 'm2'), mk('GWork 官方', 'g1'), mk('Aionly', 'm3'), mk('Aionly', 'm4'), mk('Aionly', 'm5')];
    const segs = DD.toSegments(Order.buildEntries(models));

    assert.equal(segs.length, 2, '应只有两个渠道组');
    assert.equal(segs[0].provider, 'Aionly');
    assert.equal(segs[0].models.length, 5, 'Aionly 两段合并为 5');
    assert.equal(segs[1].provider, 'GWork 官方');
    assert.equal(segs[1].models.length, 1);
    // 组内保持接口顺序（合并进来的后段接在尾部）
    assert.deepEqual(segs[0].models.map(m => m.model), ['m1', 'm2', 'm3', 'm4', 'm5']);
});

test('组的位置以渠道首次出现处为准', () => {
    const models = [mk('A', 'a1'), mk('B', 'b1'), mk('C', 'c1'), mk('A', 'a2'), mk('B', 'b2')];
    const segs = DD.toSegments(Order.buildEntries(models));
    assert.deepEqual(segs.map(s => s.provider), ['A', 'B', 'C']);
    assert.deepEqual(segs.map(s => s.models.length), [2, 2, 1]);
});

test('providerId 主键存在时按键归并，展示名不同也视为同组（标题取首次出现的名称）', () => {
    const models = [
        { name: 'x-1', model: '1', provider: 'OldName', providerId: 7 },
        { name: 'y-1', model: '1', provider: 'Other', providerId: 9 },
        { name: 'x-2', model: '2', provider: 'NewName', providerId: 7 }
    ];
    const segs = DD.toSegments(Order.buildEntries(models));
    assert.equal(segs.length, 2);
    assert.equal(segs[0].provider, 'OldName');
    assert.equal(segs[0].models.length, 2);
});

test('不相邻渠道全部归并后 render 的 groupCount 与计数一致', () => {
    const models = [mk('A', '1'), mk('B', '1'), mk('A', '2')];
    const segs = DD.toSegments(Order.buildEntries(models));
    const r = DD.render({
        segments: segs,
        itemHtml: (m) => '<div>' + m.model + '</div>',
        otherLabel: '其他'
    });
    assert.equal(r.matched, 3);
    const titles = (r.html.match(/class="model-group-name">[^<]+/g) || []);
    assert.equal(titles.length, 2, 'DOM 里只能有两个组标题');
    assert.ok(r.html.includes('<span class="model-group-count">2</span>'), 'A 组计数应为 2');
});

test('孤立模型（无标题前导）仍能落入以其 provider 命名的组', () => {
    const segs = DD.toSegments([{ type: 'model', model: mk('Z', 'z1') }, { type: 'model', model: mk('Z', 'z2') }]);
    assert.equal(segs.length, 1);
    assert.equal(segs[0].models.length, 2);
});

test('孤立模型不会污染后续标题组：标题缺失/错位时按模型自身 key 归属', () => {
    // review 实测回归：改前盲信「最近一个标题」，孤立 B 的模型会被塞进 A 组
    // [孤立A, 孤立B, 标题A, A] → 改前 A:3(a1,b1,a2)
    const segs = DD.toSegments([
        { type: 'model', model: mk('A', 'a1') }, { type: 'model', model: mk('B', 'b1') },
        { type: 'provider', provider: 'A', key: 'A' }, { type: 'model', model: mk('A', 'a2') }
    ]);
    assert.deepEqual(segs.map(s => [s.provider, s.models.map(m => m.model)]), [['A', ['a1', 'a2']], ['B', ['b1']]]);
    // 标题键与模型键同口径（providerId 优先）：展示名漂移但同 id 仍归一组
    const segs2 = DD.toSegments([
        { type: 'provider', provider: 'Old', key: 7 }, { type: 'model', model: { name: 'x-1', model: '1', provider: 'New', providerId: 7 } },
        { type: 'provider', provider: 'Other', key: 9 }, { type: 'model', model: { name: 'y-1', model: '1', provider: 'Other', providerId: 9 } }
    ]);
    assert.equal(segs2.length, 2);
    assert.equal(segs2[0].provider, 'Old', '标题取首次出现处');
    assert.equal(segs2[0].models.length, 1);
});

/* ===== 搜索期间不拆组（用户追问验证）=====
 * 归并发生在 toSegments（过滤之前），render 只在已归并的组内过滤，
 * 因此无论关键词命中哪一段，同渠道始终只有一个标题。 */
function searchTitles(models, query) {
    const r = DD.render({ segments: DD.toSegments(Order.buildEntries(models)), query, itemHtml: (m) => '<div data-model="' + m.model + '"></div>', otherLabel: '其他' });
    const titles = (r.html.match(/model-group-name">([^<]+)/g) || []).map(s => s.slice(18));
    const counts = (r.html.match(/model-group-count">(\d+)/g) || []).map(s => Number(s.slice(19)));
    return { titles, counts, matched: r.matched };
}

test('搜索不会把同渠道拆成两组：只命中后段 / 只命中前段 / 两段都命中', () => {
    const models = [mk('Aionly', 'old-1'), mk('Aionly', 'old-2'), mk('GWork 官方', 'g-1'), mk('Aionly', 'new-1'), mk('Aionly', 'new-2')];
    // 只命中被隔开的后段
    let r = searchTitles(models, 'new-');
    assert.deepEqual(r.titles, ['Aionly']); assert.deepEqual(r.counts, [2]);
    // 只命中前段
    r = searchTitles(models, 'old-');
    assert.deepEqual(r.titles, ['Aionly']); assert.deepEqual(r.counts, [2]);
    // 两段都有命中 → 仍是一个标题、计数合并
    r = searchTitles(models, '-');
    assert.deepEqual(r.titles, ['Aionly', 'GWork 官方']); assert.deepEqual(r.counts, [4, 1]);
    // 按服务商名搜：整组保留
    r = searchTitles(models, 'aionly');
    assert.deepEqual(r.titles, ['Aionly']); assert.deepEqual(r.counts, [4]);
    // 前后段命中项在组内保持接口顺序
    const order = DD.toSegments(Order.buildEntries(models))[0].models.map(m => m.model);
    assert.deepEqual(order, ['old-1', 'old-2', 'new-1', 'new-2']);
});

test('搜索期间命中组一律展开（忽略折叠态）', () => {
    const models = [mk('A', 'a1'), mk('B', 'b1'), mk('C', 'c1'), mk('A', 'a2')];
    // 4 组达到自动折叠阈值；搜索时不该出现 collapsed
    const r = DD.render({ segments: DD.toSegments(Order.buildEntries(models)), query: 'a', itemHtml: () => '<div></div>' });
    assert.ok(!r.html.includes('collapsed'), '搜索期间不应有折叠组');
    assert.equal(r.matched, 2);
});

test('空输入安全', () => {
    assert.deepEqual(DD.toSegments([]), []);
    assert.deepEqual(DD.toSegments(null), []);
});

test('官方刷新按钮有忙碌态：点击即加 is-loading + disabled，完成后复原', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const src = fs.readFileSync(path.join(__dirname, '..', 'ui', 'js', 'app-model-settings.js'), 'utf8');
    // 点击入口先置忙、再发请求
    const handler = src.slice(src.indexOf("$('#msOfficialRefreshBtn').on('click'"), src.indexOf('// ===== 官方模型管理'));
    assert.ok(handler.includes('setOfficialRefreshBtnBusy(true)'), '点击后必须立即置忙');
    assert.ok(handler.includes("if ($btn.prop('disabled')) return;"), '进行中必须拦截重复点击');
    // then/catch/success/error 四条收尾路径都要复原
    const doneCalls = handler.match(/done\(\)/g) || [];
    assert.ok(doneCalls.length >= 5, '四条收尾路径 + done 定义都要出现，实际 ' + doneCalls.length);
    // 忙碌态实现：与「拉取」同口径（disabled + is-loading + 旋转 SVG）
    const impl = src.slice(src.indexOf('function setOfficialRefreshBtnBusy'));
    const body = impl.slice(0, impl.indexOf('\n    }'));
    assert.ok(body.includes(".prop('disabled', !!busy)"));
    assert.ok(body.includes(".toggleClass('is-loading', !!busy)"));
    assert.ok(body.includes('OFFICIAL_REFRESH_SPINNER'));
    assert.ok(/animation:spin 1s linear infinite/.test(src.slice(src.indexOf('OFFICIAL_REFRESH_SPINNER'))));
    // 复原图标与 model-settings.html 静态节点一致（避免点击后图标变形）
    const fs2 = require('node:fs');
    const html = fs2.readFileSync(path.join(__dirname, '..', 'ui', 'model-settings.html'), 'utf8');
    const staticNode = html.slice(html.indexOf('id="msOfficialRefreshBtn"'));
    const staticSvg = staticNode.slice(0, staticNode.indexOf('</svg>'));
    const staticPath = /<path d="(M21 12a9 9 0 1 1[^"]+)"/.exec(staticSvg);
    assert.ok(staticPath, 'html 静态节点应含刷新图标 path');
    assert.ok(src.includes('<path d="' + staticPath[1] + '"/>'), 'JS 复原图标须与 html 静态图标同 path');
    assert.ok(staticSvg.includes('polyline points="21 3 21 9 15 9"'));
});
