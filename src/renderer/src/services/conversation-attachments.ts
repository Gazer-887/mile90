export type AttachmentDeliveryStatus = 'saved' | 'path-inserted' | 'rejected' | 'unavailable';
// 忽略其他拆窗或迟到的回执。匹配请求但缺少有效状态时，不能推断附件已保存。
export function attachmentReplyStatus(
  reply: { sessionId?: unknown; tabId?: unknown; status?: unknown },
  sessionId: string, tabId: string,
): AttachmentDeliveryStatus | undefined {
  if (reply.sessionId !== sessionId || reply.tabId !== tabId) return undefined;
  const { status } = reply;
  return status === 'saved' || status === 'path-inserted' || status === 'rejected' ? status : 'unavailable';
}

type Receiver = (path: string) => Promise<AttachmentDeliveryStatus>;

const targets = new Map<string, Set<Receiver>>();

export function registerAttachmentTarget(sessionId: string, receive: Receiver) {
  // 只在本次挂载内合并。旧目标即使仍在保存，也不能替新目标确认投递。
  const pending = new Map<string, Promise<AttachmentDeliveryStatus>>();
  const deliver: Receiver = path => {
    const key = path.toLowerCase();
    const running = pending.get(key);
    if (running) return running;
    const promise = (async () => receive(path))();
    pending.set(key, promise);
    const clear = () => { pending.delete(key); };
    void promise.then(clear, clear);
    return promise;
  };
  const group = targets.get(sessionId) ?? new Set<Receiver>();
  targets.set(sessionId, group);
  group.add(deliver);
  return () => {
    group.delete(deliver);
    if (!group.size && targets.get(sessionId) === group) targets.delete(sessionId);
  };
}

// 页面切换期间同一会话可能短暂挂载两次。目标不唯一时不触碰任何输入台。
// 同一目标同一路径在检查/保存未完成时被并发重复投递，合并到同一笔处理并共享真实结果，避免并发方误收 rejected。
export function deliverToConversation(sessionId: string, path: string): Promise<AttachmentDeliveryStatus> {
  const targetPath = path.trim();
  if (!sessionId || !targetPath) return Promise.resolve('unavailable');
  const group = targets.get(sessionId);
  if (group?.size !== 1) return Promise.resolve('unavailable');
  const [receive] = group;
  return receive!(targetPath);
}

export async function attachToConversation(sessionId: string, path: string): Promise<boolean> {
  return (await deliverToConversation(sessionId, path)) === 'saved';
}
