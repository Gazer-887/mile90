import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  buildElementPickerCancelScript,
  buildElementPickerScript,
  BROWSER_PICKER_WORLD,
} from '../../src/main/browser-element-picker.js';

/**
 * 网页点选脚本的结构性约束。
 *
 * 这些不是「跑一遍页面」的行为测试（那要真机），而是把真机验收抓到的
 * 回归钉死：选区模式一旦拦截鼠标事件，浏览器就不会再执行原生文字选择，
 * 用户永远选不出内容。这条测试确认脚本源码里选区模式确实没有拦。
 */
test('选区模式不拦截鼠标事件（否则原生文字选择失效）', () => {
  const script = buildElementPickerScript('tok_1', 'selection');
  assert.match(script, /mode === 'element'/, '脚本必须按模式分支');
  // 关键断言：选区模式的 pointerEvents 必须是空数组
  assert.match(
    script,
    /const pointerEvents = mode === 'element'\s*\?\s*\[[^\]]*\]\s*:\s*\[\];/,
    '选区模式的指针拦截列表必须为空',
  );
  // 选区模式不创建遮罩
  assert.match(
    script,
    /const shield = mode === 'element' \? document\.createElement\('div'\) : null;/,
    '遮罩只能在元素模式创建',
  );
  // 选区模式不拦点击
  assert.match(script, /if \(mode !== 'element'\) return;/, '点击拦截必须限定元素模式');
});

test('选区模式注册 selectionchange 并在结束时清理', () => {
  const script = buildElementPickerScript('tok_2', 'selection');
  assert.match(script, /document\.addEventListener\('selectionchange'/);
  assert.match(script, /document\.removeEventListener\('selectionchange'/);
});

test('元素模式仍拦截网页控件的指针事件', () => {
  const script = buildElementPickerScript('tok_3', 'element');
  assert.match(script, /'pointerdown', 'pointerup', 'mousedown', 'mouseup'/);
});

test('脚本与取消脚本都绑定本次令牌，旧令牌不能收掉新点选', () => {
  assert.match(buildElementPickerScript('tok_x', 'element'), /tok_x/);
  const cancel = buildElementPickerCancelScript('tok_x');
  assert.match(cancel, /tok_x/);
  assert.match(cancel, /picker\?\.token ===/);
});

test('点选脚本跑在独立脚本上下文（不与网页共享全局）', () => {
  assert.equal(typeof BROWSER_PICKER_WORLD, 'number');
  assert.ok(BROWSER_PICKER_WORLD > 0);
});
