import { useEffect, useRef, useState } from 'react';

export function useTemporaryCopy() {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timer = useRef<number | null>(null);
  const request = useRef(0);
  useEffect(() => () => {
    request.current++;
    if (timer.current !== null) window.clearTimeout(timer.current);
  }, []);

  const copy = async (write: () => Promise<boolean>) => {
    const id = ++request.current;
    if (timer.current !== null) window.clearTimeout(timer.current);
    setState('idle');
    let ok = false;
    try {
      ok = await write();
    } catch {
      // 剪贴板拒绝访问与返回 false 使用相同反馈。
    }
    if (id !== request.current) return;
    setState(ok ? 'copied' : 'failed');
    timer.current = window.setTimeout(() => {
      timer.current = null;
      setState('idle');
    }, ok ? 1800 : 2400);
  };
  return [state, copy] as const;
}
