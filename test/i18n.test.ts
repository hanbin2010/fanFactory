import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

// web/i18n.js 是浏览器里的经典脚本（挂 globalThis.I18N），这里在隔离的 vm 上下文里加载它
function load(storage?: Record<string, string>) {
  const ctx: Record<string, any> = {};
  if (storage) ctx.localStorage = { getItem: (k: string) => storage[k] ?? null, setItem: (k: string, v: string) => { storage[k] = v; } };
  vm.runInNewContext(readFileSync(new URL('../web/i18n.js', import.meta.url), 'utf8'), ctx);
  return ctx.I18N as {
    dict: { zh: Record<string, string>; ja: Record<string, string> };
    t: (k: string, p?: Record<string, unknown>) => string;
    lang: () => string;
    setLang: (l: string) => void;
  };
}

test('zh 与 ja 字典 key 完全一致', () => {
  const { dict } = load();
  assert.deepEqual(Object.keys(dict.ja).sort(), Object.keys(dict.zh).sort());
});

test('zh 与 ja 的 {参数} 占位符一致，且 ja 没有空值', () => {
  const { dict } = load();
  const params = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  for (const k of Object.keys(dict.zh)) {
    assert.ok(dict.ja[k]?.length > 0, `ja 缺译文：${k}`);
    assert.deepEqual(params(dict.ja[k]), params(dict.zh[k]), `占位符不一致：${k}`);
  }
});

test('t()：默认中文、参数替换、缺 key 回落 key 名；localStorage 不可用不报错', () => {
  const i = load();
  assert.equal(i.lang(), 'zh');
  assert.equal(i.t('ago.m', { n: 5 }), '5 分钟前');
  assert.equal(i.t('no.such.key'), 'no.such.key');
});

test('语言选择写入并读回 localStorage', () => {
  const store: Record<string, string> = {};
  const a = load(store);
  a.setLang('ja');
  assert.equal(a.t('ago.m', { n: 5 }), '5分前');
  assert.equal(load(store).lang(), 'ja');
  a.setLang('xx');
  assert.equal(a.lang(), 'ja');
});
