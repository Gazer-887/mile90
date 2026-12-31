/**
 * 共享契约总入口（桶导出）。
 *
 * 各业务域的实现落在 ./contracts/ 下：agent（团队协作子智能体）、bridge（渲染层桥接）、
 * ecosystem（技能命令钩子与上下文透视镜）、mcp、memory（记忆画像交接）、
 * provider、schedule（个人定时任务）、session（会话域静态契约）、
 * session-runtime（会话运行时调用契约）、workbench。
 *
 * 本文件只做转出，不再重复定义任何类型或常量；既有导入路径
 * （import ... from '../shared/contracts.js'）与公开导出保持不变。
 */
export * from './contracts/agent.js';
export * from './contracts/bridge.js';
export * from './contracts/ecosystem.js';
export * from './contracts/mcp.js';
export * from './contracts/memory.js';
export * from './contracts/provider.js';
export * from './contracts/routing.js';
export * from './contracts/review.js';
export * from './contracts/schedule.js';
export * from './contracts/session.js';
export * from './contracts/session-runtime.js';
export * from './contracts/workbench.js';
