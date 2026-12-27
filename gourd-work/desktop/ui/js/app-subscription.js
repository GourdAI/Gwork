/* ===== app-subscription.js =====
   桌面端订阅套餐：查看在售套餐并完成订阅。

   契约与 admin 钱包页 subscription-plans-card / subscription-purchase-dialog 对齐：
   - GET /api/subscription/plans、GET /api/subscription/self、GET /api/user/topup/info、
     GET /api/status 全部经 __GOURD_IPC__ 的 auth* 命令，前端不持有 access token；
   - 余额支付 POST /api/subscription/balance/pay，扣费额 = ceil(price * quota_per_unit)，
     单位只认 /api/status 下发的 quota_per_unit，客户端不写死；
   - 在线支付只创建订单并打开收银台（系统浏览器），入账由后台 webhook 完成，
     本页不假装支付已成功；用户回到应用后点「刷新」核对订阅状态。

   登录态未就绪时不发请求。弹层打开期间的在途请求用代数丢弃，避免关掉后再写入 DOM。 */
(function () {
    'use strict';

    function t(key, fallback) {
        var msg = window.GourdI18n ? window.GourdI18n.t(key) : key;
        return (msg && msg !== key) ? msg : (fallback || key);
    }

    function esc(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }

    function ipc() { return window.__GOURD_IPC__ || null; }

    var root = null;
    var openGen = 0;
    var paying = false;
    var snapshot = null;

    function ensure() {
        if (root) return;
        root = document.createElement('div');
        root.id = 'subscriptionModal';
        root.className = 'sub-modal';
        root.style.display = 'none';
        root.setAttribute('role', 'dialog');
        root.setAttribute('aria-modal', 'true');
        document.body.appendChild(root);
        root.addEventListener('click', function (e) {
            var node = e.target;
            while (node && node !== root) {
                if (node.getAttribute) {
                    var act = node.getAttribute('data-sub-act');
                    if (act) { onAct(act, node); return; }
                }
                node = node.parentNode;
            }
            if (e.target === root) close();
        });
        document.addEventListener('keydown', function (e) {
            if (e.key === 'Escape' && root && root.style.display !== 'none' && !paying) close();
        });
    }

    function isOpen() { return !!(root && root.style.display !== 'none'); }

    function setHint(text, kind) {
        var hint = document.getElementById('subHint');
        if (!hint) return;
        hint.textContent = text || '';
        hint.className = 'sub-hint' + (kind ? ' sub-hint-' + kind : '');
    }

    function shell() {
        return ''
            + '<div class="sub-panel" role="document">'
            + '<div class="sub-head">'
            + '<div class="sub-title" data-i18n="account.subscription">' + esc(t('account.subscription', '订阅套餐')) + '</div>'
            + '<button class="sub-close" type="button" data-sub-act="close" data-i18n-title="account.close" title="' + esc(t('account.close', '关闭')) + '">×</button>'
            + '</div>'
            + '<div class="sub-body" id="subBody"></div>'
            + '<div class="sub-hint" id="subHint"></div>'
            + '</div>';
    }

    function num(v) { return typeof v === 'number' && isFinite(v) ? v : 0; }

    function planOf(row) {
        if (!row || typeof row !== 'object') return null;
        var p = row.plan || row;
        if (!p || typeof p !== 'object' || !p.id) return null;
        return p;
    }

    function durationText(plan) {
        var unit = String(plan.duration_unit || 'month');
        var value = num(plan.duration_value) || 1;
        var map = {
            year: ['account.sub_unit_year', '年'],
            month: ['account.sub_unit_month', '个月'],
            day: ['account.sub_unit_day', '天'],
            hour: ['account.sub_unit_hour', '小时'],
            custom: ['account.sub_unit_custom', '自定义']
        };
        var pair = map[unit] || map.month;
        if (unit === 'custom') {
            var secs = num(plan.custom_seconds);
            if (secs >= 86400) return Math.round(secs / 86400) + ' ' + t('account.sub_unit_day', '天');
            if (secs >= 3600) return Math.round(secs / 3600) + ' ' + t('account.sub_unit_hour', '小时');
            return t(pair[0], pair[1]);
        }
        return value + ' ' + t(pair[0], pair[1]);
    }

    function resetText(plan) {
        var period = String(plan.quota_reset_period || 'never');
        var map = {
            never: ['account.sub_reset_never', '不重置'],
            daily: ['account.sub_reset_daily', '每日重置'],
            weekly: ['account.sub_reset_weekly', '每周重置'],
            monthly: ['account.sub_reset_monthly', '每月重置'],
            custom: ['account.sub_reset_custom', '自定义重置']
        };
        var pair = map[period] || map.never;
        return t(pair[0], pair[1]);
    }

    function priceText(plan) {
        var n = num(plan.price_amount);
        var currency = String(plan.currency || 'USD').toUpperCase();
        var symbol = currency === 'CNY' ? '¥' : '$';
        return symbol + n.toFixed(2);
    }

    function quotaText(plan) {
        var total = num(plan.total_amount);
        if (!(total > 0)) return t('account.sub_quota_unlimited', '额度不限');
        return t('account.sub_quota', '额度') + ' ' + total;
    }

    function quotaCost(plan, perUnit) {
        var price = num(plan.price_amount);
        var unit = num(perUnit);
        if (!(unit > 0)) return 0;
        return Math.max(0, Math.ceil(price * unit));
    }

    function countOf(self, planId) {
        var rows = (self && self.all_subscriptions) || [];
        var n = 0;
        for (var i = 0; i < rows.length; i++) {
            var sub = rows[i] && rows[i].subscription;
            if (sub && num(sub.plan_id) === planId) n++;
        }
        return n;
    }

    function activeTitle(plans, self) {
        var rows = (self && self.subscriptions) || [];
        var bestEnd = 0;
        var planId = 0;
        for (var i = 0; i < rows.length; i++) {
            var sub = rows[i] && rows[i].subscription;
            if (!sub) continue;
            var end = num(sub.end_time);
            if (end > bestEnd) { bestEnd = end; planId = num(sub.plan_id); }
        }
        if (!planId) {
            var history = (self && self.all_subscriptions) || [];
            return history.length ? t('account.sub_expired', '已过期') : '';
        }
        for (var j = 0; j < plans.length; j++) {
            if (num(plans[j].id) === planId) return String(plans[j].title || t('account.sub_active', '已开通'));
        }
        return t('account.sub_active', '已开通');
    }

    function epayMethods(info) {
        var list = (info && info.pay_methods) || [];
        var out = [];
        for (var i = 0; i < list.length; i++) {
            var m = list[i];
            if (!m || !m.type) continue;
            if (m.type === 'stripe' || m.type === 'creem' || m.type === 'waffo' || m.type === 'waffo_pancake') continue;
            out.push(m);
        }
        return out;
    }

    function render(data) {
        snapshot = data;
        var body = document.getElementById('subBody');
        if (!body) return;
        var plans = data.plans || [];
        var self = data.self || {};
        var info = data.info || {};
        var quota = num(data.quota);
        var perUnit = num(data.quotaPerUnit);
        var title = activeTitle(plans, self);
        var html = '';
        html += '<div class="sub-status">'
            + '<span class="sub-status-label" data-i18n="account.sub_current">' + esc(t('account.sub_current', '当前订阅')) + '</span>'
            + '<span class="sub-status-value">' + esc(title || t('account.sub_none', '未开通')) + '</span>'
            + '<button class="sub-refresh" type="button" data-sub-act="refresh" data-i18n="account.sub_refresh">' + esc(t('account.sub_refresh', '刷新')) + '</button>'
            + '</div>';
        if (!plans.length) {
            html += '<div class="sub-empty" data-i18n="account.sub_empty">' + esc(t('account.sub_empty', '暂无可订阅的套餐')) + '</div>';
            body.innerHTML = html;
            return;
        }
        html += '<div class="sub-list">';
        for (var i = 0; i < plans.length; i++) {
            var plan = plans[i];
            var limit = num(plan.max_purchase_per_user);
            var count = countOf(self, num(plan.id));
            var reached = limit > 0 && count >= limit;
            var allowBalance = plan.allow_balance_pay !== false;
            var cost = quotaCost(plan, perUnit);
            var insufficient = allowBalance && cost > 0 && quota < cost;
            html += '<div class="sub-card" data-plan="' + num(plan.id) + '">';
            html += '<div class="sub-card-top"><div class="sub-card-name">' + esc(plan.title || '') + '</div>'
                + '<div class="sub-card-price">' + esc(priceText(plan)) + '</div></div>';
            if (plan.subtitle) html += '<div class="sub-card-sub">' + esc(plan.subtitle) + '</div>';
            html += '<div class="sub-card-meta">'
                + esc(t('account.sub_validity', '有效期')) + ' ' + esc(durationText(plan))
                + ' · ' + esc(resetText(plan))
                + ' · ' + esc(quotaText(plan))
                + '</div>';
            html += '<div class="sub-card-actions">';
            if (reached) {
                html += '<button class="sub-btn" type="button" disabled data-i18n="account.sub_limit">' + esc(t('account.sub_limit', '已达购买上限')) + '</button>';
            } else if (allowBalance) {
                html += '<button class="sub-btn sub-btn-primary" type="button" data-sub-act="balance" data-plan="' + num(plan.id) + '"'
                    + (insufficient || paying ? ' disabled' : '') + ' data-i18n="account.sub_pay_balance">'
                    + esc(t('account.sub_pay_balance', '余额支付')) + '</button>';
                if (insufficient) {
                    html += '<span class="sub-card-warn" data-i18n="account.sub_insufficient">' + esc(t('account.sub_insufficient', '余额不足')) + '</span>';
                }
            }
            html += onlineButtons(plan, info, reached);
            html += '</div></div>';
        }
        html += '</div>';
        html += '<div class="sub-note" data-i18n="account.sub_online_note">' + esc(t('account.sub_online_note', '在线支付会打开系统浏览器完成付款，付完后回到这里点刷新。')) + '</div>';
        body.innerHTML = html;
    }

    function onlineButtons(plan, info, reached) {
        var html = '';
        var dis = (reached || paying) ? ' disabled' : '';
        if (info.enable_stripe_topup && plan.stripe_price_id) {
            html += payBtn('stripe', plan.id, 'Stripe', dis);
        }
        if (info.enable_creem_topup && plan.creem_product_id) {
            html += payBtn('creem', plan.id, 'Creem', dis);
        }
        if (info.enable_waffo_pancake_topup && plan.waffo_pancake_product_id) {
            html += payBtn('waffo-pancake', plan.id, 'Waffo', dis);
        }
        if (info.enable_online_topup) {
            var methods = epayMethods(info);
            if (methods.length) {
                html += '<select class="sub-select" data-epay-for="' + num(plan.id) + '"' + dis + '>';
                for (var i = 0; i < methods.length; i++) {
                    html += '<option value="' + esc(methods[i].type) + '">' + esc(methods[i].name || methods[i].type) + '</option>';
                }
                html += '</select>';
                html += '<button class="sub-btn" type="button" data-sub-act="epay" data-plan="' + num(plan.id) + '"' + dis + ' data-i18n="account.sub_pay">' + esc(t('account.sub_pay', '支付')) + '</button>';
            }
        }
        return html;
    }

    function payBtn(provider, planId, label, dis) {
        return '<button class="sub-btn" type="button" data-sub-act="checkout" data-provider="' + provider + '" data-plan="' + num(planId) + '"' + dis + '>' + esc(label) + '</button>';
    }

    function unwrap(raw) {
        if (raw && raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data) && raw.success === true) return raw.data;
        return raw;
    }

    function load() {
        var i = ipc();
        var gen = openGen;
        if (!i || typeof i.authSubscriptionPlans !== 'function') {
            setHint(t('account.unavailable', '登录服务暂不可用，请在桌面客户端中操作'), 'error');
            return;
        }
        var body = document.getElementById('subBody');
        if (body) body.innerHTML = '<div class="sub-empty">' + esc(t('account.working', '请稍候…')) + '</div>';
        Promise.all([
            i.authSubscriptionPlans(),
            i.authSubscriptionSelf(),
            i.authTopupInfo(),
            i.authSelf(),
            typeof i.authSiteStatus === 'function' ? i.authSiteStatus() : Promise.resolve(null)
        ]).then(function (all) {
            if (gen !== openGen || !isOpen()) return;
            var plansRaw = unwrap(all[0]);
            var plans = [];
            var rows = Array.isArray(plansRaw) ? plansRaw : [];
            for (var k = 0; k < rows.length; k++) {
                var p = planOf(rows[k]);
                if (p && p.enabled !== false) plans.push(p);
            }
            var self = unwrap(all[1]) || {};
            var info = unwrap(all[2]) || {};
            var me = unwrap(all[3]) || {};
            var status = unwrap(all[4]) || {};
            render({
                plans: plans,
                self: self,
                info: info,
                quota: num(me.quota),
                quotaPerUnit: num(status.quota_per_unit)
            });
        }, function (e) {
            if (gen !== openGen || !isOpen()) return;
            var body2 = document.getElementById('subBody');
            if (body2) body2.innerHTML = '<div class="sub-empty">' + esc(t('account.sub_load_failed', '套餐加载失败')) + '</div>';
            setHint(errText(e), 'error');
        });
    }

    function errText(e) {
        if (!e) return t('account.failed', '操作失败');
        return (typeof e === 'string') ? e : String(e.message || e);
    }

    function checkoutTarget(raw) {
        if (!raw || typeof raw !== 'object') return null;
        // epay 的 url 是网关地址，data 是必须 POST 过去的签名字段。
        // 只打开 url 会丢掉签名，网关收不到订单。
        if (typeof raw.url === 'string' && raw.url && raw.data && typeof raw.data === 'object') {
            return { kind: 'form', action: raw.url, fields: raw.data };
        }
        var data = raw.data && typeof raw.data === 'object' ? raw.data : raw;
        var url = data.pay_link || data.checkout_url || '';
        return url ? { kind: 'url', url: url } : null;
    }

    function openBrowser(url) {
        if (!url || !/^https?:\/\//i.test(url)) return false;
        // 必须走 window.open：桌面壳的 on_new_window 才会把它交给系统浏览器。
        // 直接 click target=_blank 的锚点会被外链守卫放行，在应用窗口里导航走。
        try {
            var opened = window.open(url, '_blank', 'noopener,noreferrer');
            return !!opened;
        } catch (e) {
            return false;
        }
    }

    function openCheckout(target) {
        if (!target) return false;
        if (target.kind === 'url') return openBrowser(target.url);
        if (!target.action || !/^https?:\/\//i.test(target.action)) return false;
        var form = document.createElement('form');
        form.action = target.action;
        form.method = 'POST';
        form.target = '_blank';
        form.acceptCharset = 'UTF-8';
        var fields = target.fields || {};
        Object.keys(fields).forEach(function (key) {
            var value = fields[key];
            if (value == null || typeof value === 'object') return;
            var input = document.createElement('input');
            input.type = 'hidden';
            input.name = key;
            input.value = String(value);
            form.appendChild(input);
        });
        document.body.appendChild(form);
        form.submit();
        document.body.removeChild(form);
        return true;
    }

    function onAct(act, node) {
        if (act === 'close') { if (!paying) close(); return; }
        if (act === 'refresh') { load(); return; }
        if (paying) return;
        var planId = Number(node.getAttribute('data-plan') || 0);
        if (act === 'balance') { payBalance(planId); return; }
        if (act === 'checkout') { payCheckout(planId, node.getAttribute('data-provider') || '', ''); return; }
        if (act === 'epay') {
            var sel = root.querySelector('select[data-epay-for="' + planId + '"]');
            payCheckout(planId, 'epay', sel ? sel.value : '');
        }
    }

    function payBalance(planId) {
        var i = ipc();
        if (!i || typeof i.authSubscriptionBalancePay !== 'function' || !planId) return;
        paying = true;
        setHint(t('account.working', '请稍候…'), '');
        i.authSubscriptionBalancePay(planId).then(function () {
            paying = false;
            setHint(t('account.sub_paid', '订阅成功'), 'ok');
            load();
            if (window.GourdAccount && typeof window.GourdAccount.status === 'function') window.GourdAccount.status();
        }, function (e) {
            paying = false;
            setHint(errText(e), 'error');
            load();
        });
    }

    function payCheckout(planId, provider, method) {
        var i = ipc();
        if (!i || typeof i.authSubscriptionCheckout !== 'function' || !planId || !provider) return;
        paying = true;
        setHint(t('account.working', '请稍候…'), '');
        i.authSubscriptionCheckout(planId, provider, method || null).then(function (raw) {
            paying = false;
            if (!openCheckout(checkoutTarget(raw))) {
                setHint(t('account.sub_pay_failed', '未能打开支付页面'), 'error');
                return;
            }
            setHint(t('account.sub_opened', '已打开支付页面，完成后点刷新'), 'ok');
        }, function (e) {
            paying = false;
            setHint(errText(e), 'error');
        });
    }

    function open() {
        ensure();
        openGen++;
        paying = false;
        root.innerHTML = shell();
        root.style.display = 'block';
        root.setAttribute('aria-label', t('account.subscription', '订阅套餐'));
        load();
    }

    function close() {
        openGen++;
        paying = false;
        if (root) root.style.display = 'none';
    }

    window.GourdSubscription = { open: open, close: close };
})();
