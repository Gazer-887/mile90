import type { JsonValue, UserQuestion, UserQuestionOption } from '../../shared/contracts.js';
import { validationError } from '../errors.js';
import type { ToolExecutionContext, ToolRuntimeOptions } from './file-tools.js';

/**
 * 问答卡片工具：`ask_user_question`。
 *
 * 与审批的区别：审批问的是「是否授权」，会写审计、把会话置为等待授权；
 * 问答问的是「你选哪个」，只挂起当前工具调用，答案作为工具结果回到同一轮。
 *
 * 为什么值得做成一等公民工具：GenUI 也能拼出卡片，但依赖模型严格按围栏契约输出；
 * 工具通道是结构化的，模型换个写法也不会退化成一堆 JSON 文本。
 */

const MAX_QUESTIONS = 4;
const MAX_OPTIONS = 4;
const MIN_OPTIONS = 2;

/** 模型给的选项可能写成字符串或 {label,description}，这里统一成对象。 */
function normalizeOptions(raw: unknown): UserQuestionOption[] {
  if (!Array.isArray(raw)) {
    throw validationError('ask_user_question 的每个问题都需要 options 数组');
  }
  const options: UserQuestionOption[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      const label = item.trim();
      if (label) options.push({ label });
      continue;
    }
    if (typeof item === 'object' && item !== null) {
      const record = item as Record<string, unknown>;
      const label = typeof record.label === 'string' ? record.label.trim() : '';
      if (!label) continue;
      options.push({
        label,
        ...(typeof record.description === 'string' && record.description.trim()
          ? { description: record.description.trim() }
          : {}),
        ...(typeof record.preview === 'string' && record.preview.trim()
          ? { preview: record.preview }
          : {}),
      });
    }
  }
  return options;
}

function normalizeQuestions(rawArgs: unknown): UserQuestion[] {
  const args =
    typeof rawArgs === 'object' && rawArgs !== null
      ? (rawArgs as Record<string, unknown>)
      : {};
  const rawQuestions = args.questions;
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) {
    throw validationError('ask_user_question 需要至少一个 questions 项');
  }
  if (rawQuestions.length > MAX_QUESTIONS) {
    throw validationError(`ask_user_question 最多 ${MAX_QUESTIONS} 个问题`);
  }

  const questions: UserQuestion[] = [];
  const seen = new Set<string>();
  for (const item of rawQuestions) {
    if (typeof item !== 'object' || item === null) {
      throw validationError('ask_user_question 的 questions 项必须是对象');
    }
    const record = item as Record<string, unknown>;
    const question = typeof record.question === 'string' ? record.question.trim() : '';
    if (!question) {
      throw validationError('ask_user_question 每个问题都需要非空 question');
    }
    if (seen.has(question)) {
      throw validationError(`ask_user_question 的问题重复：${question}`);
    }
    seen.add(question);

    const options = normalizeOptions(record.options);
    if (options.length < MIN_OPTIONS) {
      throw validationError(
        `ask_user_question 每个问题至少 ${MIN_OPTIONS} 个选项（当前 ${options.length} 个）`,
      );
    }
    if (options.length > MAX_OPTIONS) {
      throw validationError(`ask_user_question 每个问题最多 ${MAX_OPTIONS} 个选项`);
    }
    const labels = options.map((option) => option.label.toLowerCase());
    if (new Set(labels).size !== labels.length) {
      throw validationError(`ask_user_question 的选项文字不能重复：${question}`);
    }
    if (labels.includes('other') || labels.includes('其他')) {
      // 「其他」由界面自动提供，模型再写一遍会得到两个自定义入口。
      throw validationError('ask_user_question 不要自带「其他」选项，客户端会自动提供');
    }

    questions.push({
      question,
      ...(typeof record.header === 'string' && record.header.trim()
        ? { header: record.header.trim().slice(0, 12) }
        : {}),
      options,
      ...(record.multiSelect === true ? { multiSelect: true } : {}),
    });
  }
  return questions;
}

export async function runAskUserQuestionTool(
  runtime: { service: Pick<ToolRuntimeOptions['service'], 'askUserQuestions'> },
  rawArgs: unknown,
  context: ToolExecutionContext,
): Promise<JsonValue> {
  const questions = normalizeQuestions(rawArgs);
  if (!runtime.service.askUserQuestions) {
    throw validationError('当前宿主未提供问答通道，无法向用户提问');
  }

  const result = await runtime.service.askUserQuestions({
    sessionId: context.sessionId,
    turnId: context.turnId,
    callId: context.callId,
    questions,
    signal: context.signal,
  });

  context.signal?.throwIfAborted();
  if (result.cancelled) {
    // 用户跳过不是错误：如实告诉模型「没拿到答案」，让它按最佳判断继续。
    return {
      ok: true,
      answered: false,
      message:
        '用户没有作答（跳过或等待超时）。请按最佳判断继续；不要把这次跳过当成拒绝，也不要编造用户偏好。',
    };
  }

  const answeredKeys = Object.keys(result.answers);
  const skipped = questions.filter((q) => !(q.question in result.answers)).length;
  return {
    ok: true,
    answered: true,
    answers: result.answers,
    ...(skipped > 0
      ? {
          message: `用户回答了 ${answeredKeys.length} 个问题，跳过 ${skipped} 个。按已答内容继续，未答部分自行判断。`,
        }
      : {}),
  };
}