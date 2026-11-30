'use strict';
/* ===== build/strip-toasts.cjs =====
 * 【2026-11-30 用户明令】移动端不要任何 toast 弹层。
 * 把业务源码里的 uni.showToast({ title: <expr>, icon: 'none' }) 机械替换成 console.warn 日志，
 * 不动 uni_modules（三方库）与 build/ 脚本。只处理「单行、icon: 'none'、无其它回调」的形态；
 * 其余形态（App.uvue 多行 toast / showModal）由人工处理。
 * 运行：node build/strip-toasts.cjs [--check]
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SKIP_DIRS = new Set(['node_modules', 'uni_modules', 'unpackage', 'build', '.git']);
const EXTS = new Set(['.uvue', '.ts', '.uts']);

function walk(dir, out) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.isDirectory()) {
            if (SKIP_DIRS.has(ent.name)) continue;
            walk(path.join(dir, ent.name), out);
        } else if (EXTS.has(path.extname(ent.name))) {
            out.push(path.join(dir, ent.name));
        }
    }
}

const CHECK = process.argv.includes('--check');
// 单行形态：uni.showToast({ title: <expr up to ", icon: 'none'" }>)
const RE = /uni\.showToast\(\{ title: (.+?), icon: 'none' \}\)/g;
const FILES = [];
walk(ROOT, FILES);

let changed = 0;
let hits = 0;
for (const file of FILES) {
    const src = fs.readFileSync(file, 'utf8');
    if (!src.includes('uni.showToast')) continue;
    let count = 0;
    const next = src.replace(RE, (_m, expr) => {
        count += 1;
        return 'console.warn(\'[toast-removed] \' + (' + expr + '))';
    });
    if (count === 0) continue;
    hits += count;
    const rel = path.relative(ROOT, file);
    if (CHECK) {
        console.log('LEFT  ' + rel + ' x' + count);
        continue;
    }
    fs.writeFileSync(file, next, 'utf8');
    changed += 1;
    console.log('STRIP ' + rel + ' x' + count);
}
console.log((CHECK ? 'remaining' : 'stripped') + ' sites=' + hits + ' files=' + changed);
if (CHECK && hits > 0) process.exitCode = 1;
