import { describe, expect, it, vi } from 'vitest';
import type * as ReactModule from 'react';
import { useElementWidth } from '../../src/renderer/src/components/team/use-element-width';

/**
 * 容器宽度测量 hook 的真行为测试（U1 第 3 门禁，verifier-2 #287 P2②）。
 *
 * 为什么不用 jsdom：仓库没有 jsdom/happy-dom 依赖，本项目既有惯例是
 * 「静态门禁 + 真 Electron 探针」而非合成 DOM（见 inline-editor-keys.test.ts 注释）。
 * 这里用**最小 React 渲染器桩**直接驱动 hook 的 effect 生命周期：桩出 ResizeObserver
 * 与元素的 getBoundingClientRect，按 React 的真实时序（render 收集 effect → commit
 * 阶段 deps 变化才重跑 → cleanup）调用 hook，断言「量到宽 / resize 更新 / 卸载断开 /
 * null 早退 / 元素切换重挂」五件事真发生——不是只断言源码长得对。
 *
 * 这补的正是 U1 的根因缺口：曾有一个从未绑定的 ref 让 effect 恒早退、宽度恒 0、
 * 常驻面板成死代码，而纯函数测试全绿没抓住。hook 抽出来后它的行为能被真验。
 *
 * 关键时序：setState 只标脏，**不在 effect 执行期间同步重入 render**（那会无限递归）；
 * effect 在 commit 阶段跑，跑完再 flush 脏渲染——与 React 一致。
 */

// ---- ResizeObserver 桩 ----
class ResizeObserverStub {
  static instances: ResizeObserverStub[] = [];
  callback: (entries: Array<{ contentRect: { width: number } }>) => void;
  observed: unknown[] = [];
  disconnected = false;
  constructor(callback: (entries: Array<{ contentRect: { width: number } }>) => void) {
    this.callback = callback;
    ResizeObserverStub.instances.push(this);
  }
  observe(el: unknown): void {
    this.observed.push(el);
  }
  disconnect(): void {
    this.disconnected = true;
  }
  fire(width: number): void {
    this.callback([{ contentRect: { width } }]);
  }
}

function makeElement(width: number): { getBoundingClientRect: () => { width: number } } {
  return { getBoundingClientRect: () => ({ width }) };
}

function depsEqual(a: unknown[] | undefined, b: unknown[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((v, i) => Object.is(v, b[i]));
}

interface EffectRecord {
  deps: unknown[] | undefined;
  cleanup: (() => void) | undefined;
}

// 桩运行时通过模块级变量注入（vi.mock 工厂闭包拿不到 mount 局部）。
let activeRuntime: {
  useState: <T>(initial: T) => [T, (next: T) => void];
  useEffect: (run: () => (() => void) | undefined, deps?: unknown[]) => void;
} | null = null;

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof ReactModule>('react');
  return {
    ...actual,
    useState: (initial: unknown) => activeRuntime!.useState(initial),
    useEffect: (run: () => (() => void) | undefined, deps?: unknown[]) =>
      activeRuntime!.useEffect(run, deps),
  };
});

function mount(initialElement: unknown | null) {
  ResizeObserverStub.instances = [];
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = ResizeObserverStub;

  const states: unknown[] = [];
  let cursor = 0;
  let pendingEffects: Array<{ deps: unknown[] | undefined; run: () => (() => void) | undefined }> = [];
  const committed: EffectRecord[] = [];
  let element = initialElement;
  let lastWidth = -1;
  let dirty = false;
  let rendering = false;

  const flush = (): void => {
    let guard = 0;
    do {
      dirty = false;
      // render 阶段：收集 state 读取与 effect 声明
      rendering = true;
      cursor = 0;
      pendingEffects = [];
      lastWidth = useElementWidth(element as HTMLElement | null);
      rendering = false;
      // commit 阶段：按 hook 调用顺序（位置）配对 effect，deps 变化才重跑。
      // 不能按 deps 值找「同一个 effect」——deps 变了正是要重跑的信号，
      // 按值找会把它当成新 effect 而重复创建 observer（真 React 按位置配对）。
      // 先把旧表快照下来再清空 committed：effect 的 run() 里会同步 setState
      // （量初始宽），若渲染期重入 flush，committed 必须已是新值才不会误判 deps 变化。
      const prevCommitted = committed.slice();
      committed.length = 0;
      const next: EffectRecord[] = [];
      for (let i = 0; i < pendingEffects.length; i += 1) {
        const pending = pendingEffects[i]!;
        const prev = prevCommitted[i];
        if (prev && depsEqual(prev.deps, pending.deps)) {
          next.push(prev); // deps 未变，复用（不重跑）
          committed.push(prev);
          continue;
        }
        prev?.cleanup?.(); // deps 变了：先清旧，再跑新
        const record: EffectRecord = { deps: pending.deps, cleanup: undefined };
        committed.push(record); // 先占位（run 可能重入 flush，需看到新 deps）
        record.cleanup = pending.run();
        next.push(record);
      }
      // 卸载多余的旧 effect（hook 数量减少时）
      for (let i = pendingEffects.length; i < prevCommitted.length; i += 1) {
        prevCommitted[i]?.cleanup?.();
      }
      if (++guard > 50) throw new Error('渲染循环未收敛（hook 行为异常）');
    } while (dirty);
  };

  activeRuntime = {
    useState: <T,>(initial: T): [T, (next: T) => void] => {
      const idx = cursor++;
      if (!(idx in states)) states[idx] = initial;
      const setter = (next: T) => {
        if (Object.is(states[idx], next)) return;
        states[idx] = next;
        dirty = true;
        if (!rendering) flush();
      };
      return [states[idx] as T, setter];
    },
    useEffect: (run, deps) => {
      pendingEffects.push({ deps, run });
    },
  };

  flush();

  return {
    get width() {
      return lastWidth;
    },
    setElement(next: unknown | null) {
      element = next;
      dirty = true;
      flush();
    },
    resize(width: number) {
      ResizeObserverStub.instances.at(-1)?.fire(width);
      flush();
    },
    unmount() {
      for (const e of committed) e.cleanup?.();
      committed.length = 0;
      activeRuntime = null;
    },
    observers: () => ResizeObserverStub.instances,
  };
}

describe('useElementWidth：容器宽度测量真行为（U1 第 3 门禁）', () => {
  it('元素挂载 → 同步量到初始宽并 observe 该元素', () => {
    const el = makeElement(1400);
    const h = mount(el);
    expect(h.width).toBe(1400);
    expect(h.observers().length).toBe(1);
    expect(h.observers()[0]!.observed).toContain(el);
    h.unmount();
  });

  it('resize 回调 → 宽度更新（ResizeObserver 真驱动）', () => {
    const h = mount(makeElement(800));
    expect(h.width).toBe(800);
    h.resize(1600);
    expect(h.width).toBe(1600);
    h.unmount();
  });

  it('null 元素 → 宽度 0 且不创建 observer（早退）', () => {
    const h = mount(null);
    expect(h.width).toBe(0);
    expect(h.observers().length).toBe(0);
    h.unmount();
  });

  it('null → 真实 DOM → observer 补挂（条件渲染时序，空依赖会漏）', () => {
    const h = mount(null);
    expect(h.observers().length).toBe(0);
    const el = makeElement(1300);
    h.setElement(el);
    expect(h.width).toBe(1300);
    expect(h.observers().length).toBe(1);
    expect(h.observers()[0]!.observed).toContain(el);
    h.unmount();
  });

  it('卸载 → observer.disconnect 真调用（不留泄漏监听）', () => {
    const h = mount(makeElement(1000));
    const obs = h.observers()[0]!;
    expect(obs.disconnected).toBe(false);
    h.unmount();
    expect(obs.disconnected).toBe(true);
  });

  it('元素切换 → 旧 observer 断开、新 observer 挂新元素', () => {
    const h = mount(makeElement(900));
    const obs1 = h.observers()[0]!;
    const el2 = makeElement(1500);
    h.setElement(el2);
    expect(obs1.disconnected).toBe(true);
    expect(h.observers()[1]!.observed).toContain(el2);
    expect(h.width).toBe(1500);
    h.unmount();
  });
});