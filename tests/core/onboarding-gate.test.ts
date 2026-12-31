import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  decideOnboarding,
  ONBOARDING_STEPS,
  TIP_CARDS,
  type OnboardingSnapshot,
} from '../../src/shared/onboarding-gate.js';

/**
 * 新手首程门禁定向单测（E-14）。
 *
 * 守的唯一一条：**老用户零触发**。首程弹窗对老用户出现一次就是冒犯，
 * 所以每条边界都要单独证伪——不是「看起来像新用户就弹」。
 */

const fresh: OnboardingSnapshot = {
  bootHydrated: true,
  settings: {},
  providerCount: 0,
  activeSessionCount: 0,
  archivedSessionCount: 0,
  deletedSessionCount: 0,
  projectCount: 0,
  isTestMode: false,
};

test('冷启未水合：绝不判定（此时数据是空的，判定结果必然像新用户）', () => {
  const decision = decideOnboarding({ ...fresh, bootHydrated: false });
  assert.deepEqual(decision, { show: false, reason: 'not-hydrated' });
  // 就算其余字段都像新用户也一样不弹。
  assert.equal(decideOnboarding({ ...fresh, bootHydrated: false, providerCount: 0 }).show, false);
});

test('测试模式：跳过（否则每张截图都带着引导遮罩）', () => {
  assert.deepEqual(decideOnboarding({ ...fresh, isTestMode: true }), { show: false, reason: 'test-mode' });
});

test('已完成过：不再弹；显式重开才弹', () => {
  assert.deepEqual(
    decideOnboarding({ ...fresh, settings: { onboardingCompleted: true } }),
    { show: false, reason: 'completed' },
  );
  // 用户主动要求重看：唯一能覆盖「已完成」的路径。
  assert.deepEqual(
    decideOnboarding({ ...fresh, settings: { onboardingCompleted: true, onboardingReopened: true } }),
    { show: true, reason: 'reopened' },
  );
  // 重开标记在测试模式里也不弹：测试模式优先。
  assert.equal(
    decideOnboarding({ ...fresh, isTestMode: true, settings: { onboardingReopened: true } }).show,
    false,
  );
});

test('有会话历史（活跃 / 归档 / 软删任一）即永久跳过', () => {
  assert.deepEqual(
    decideOnboarding({ ...fresh, activeSessionCount: 1 }),
    { show: false, reason: 'has-history' },
  );
  assert.deepEqual(
    decideOnboarding({ ...fresh, archivedSessionCount: 3 }),
    { show: false, reason: 'has-history' },
  );
  // 软删也算：用户没清空过数据就是老用户。
  assert.deepEqual(
    decideOnboarding({ ...fresh, deletedSessionCount: 1 }),
    { show: false, reason: 'has-history' },
  );
});

test('配过供应商即跳过（哪怕那个端点没有 Key）', () => {
  assert.deepEqual(
    decideOnboarding({ ...fresh, providerCount: 1 }),
    { show: false, reason: 'has-provider' },
  );
});

test('有项目即跳过', () => {
  assert.deepEqual(
    decideOnboarding({ ...fresh, projectCount: 1 }),
    { show: false, reason: 'has-project' },
  );
});

test('真正的新装才弹；多条边界同时命中时按最不该弹的顺序判', () => {
  assert.deepEqual(decideOnboarding(fresh), { show: true, reason: 'first-run' });
  // 既有会话又有供应商：报 has-history（顺序靠前的优先），但重点是**不弹**。
  const both = decideOnboarding({ ...fresh, activeSessionCount: 2, providerCount: 1 });
  assert.equal(both.show, false);
  assert.equal(both.reason, 'has-history');
});

test('三步首程与三张技巧卡：都是大白话，每条只讲一件事', () => {
  assert.equal(ONBOARDING_STEPS.length, 3);
  assert.equal(TIP_CARDS.length, 3);
  for (const step of ONBOARDING_STEPS) {
    assert.ok(step.title.length > 0 && step.body.length > 10, `步骤「${step.title}」正文太短`);
  }
  for (const tip of TIP_CARDS) {
    assert.ok(tip.id.length > 0);
    assert.ok(tip.tryIt.length > 5, `技巧「${tip.title}」必须给一个能立刻试的动作`);
    // 不出现架构黑话：用户是新手。
    for (const jargon of ['IPC', 'FTS', 'Schema', 'Token', 'worktree', 'session_id']) {
      assert.ok(
        !`${tip.title}${tip.body}${tip.tryIt}`.includes(jargon),
        `技巧「${tip.title}」不该出现术语 ${jargon}`,
      );
    }
  }
  // 三张卡的 id 互不相同（否则 key 冲突）。
  assert.equal(new Set(TIP_CARDS.map((tip) => tip.id)).size, TIP_CARDS.length);
});
