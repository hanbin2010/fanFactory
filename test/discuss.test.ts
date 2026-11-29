import assert from 'node:assert/strict';
import { test } from 'node:test';
import { discussProblem, discussPromptNote } from '../src/discuss.ts';

const base = { hasUserAnswer: false, postProbe: false } as const;

test('未勾选：small / delivery / probe 一律放行', () => {
  for (const kind of ['small', 'delivery', 'probe'] as const) {
    assert.equal(discussProblem({ ...base, discuss_first: false, kind }), undefined);
    assert.equal(discussProblem({ ...base, discuss_first: undefined, kind }), undefined); // 老订单无此字段
  }
  assert.equal(discussProblem({ ...base, postProbe: true, kind: 'delivery' }), undefined);
});

test('勾选 + probe：放行', () => {
  assert.equal(discussProblem({ ...base, discuss_first: true, kind: 'probe' }), undefined);
});

test('勾选 + small：拒绝', () => {
  assert.match(discussProblem({ ...base, discuss_first: true, kind: 'small' }) ?? '', /先讨论/);
});

test('勾选 + delivery：拒绝', () => {
  assert.match(discussProblem({ ...base, discuss_first: true, kind: 'delivery' }) ?? '', /先讨论/);
});

test('勾选 + 已有 user_answer：放行（限制解除）', () => {
  for (const kind of ['small', 'delivery', 'probe'] as const) {
    assert.equal(discussProblem({ discuss_first: true, hasUserAnswer: true, postProbe: false, kind }), undefined);
    assert.equal(discussProblem({ discuss_first: true, hasUserAnswer: true, postProbe: true, kind }), undefined);
  }
});

test('勾选 + post_probe 且无 user_answer：任何起草都拒绝（只能 ask_user）', () => {
  for (const kind of ['small', 'delivery', 'probe'] as const) {
    assert.match(discussProblem({ discuss_first: true, hasUserAnswer: false, postProbe: true, kind }) ?? '', /ask_user/);
  }
});

test('提示词：未勾选或已回答时不加任何内容；勾选时写明限制', () => {
  assert.equal(discussPromptNote({ ...base, discuss_first: false }), '');
  assert.equal(discussPromptNote({ ...base, discuss_first: undefined }), '');
  assert.equal(discussPromptNote({ discuss_first: true, hasUserAnswer: true, postProbe: false }), '');
  assert.match(discussPromptNote({ ...base, discuss_first: true }), /只能 draft_contract 且 kind=probe，或 ask_user；不许 small\/delivery/);
  assert.match(discussPromptNote({ ...base, discuss_first: true, postProbe: true }), /必须先 ask_user/);
});
