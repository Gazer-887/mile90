import React, { useEffect, useRef, useState } from 'react';
import { useI18n } from '@renderer/i18n';
import { resolveSubmitState } from '@shared/genui/client/submission-registry';
import { Button } from '@renderer/components/ui/Button';
import { SelectMenu } from '@renderer/components/ui/SelectMenu';
import { Slider } from '@renderer/components/ui/Slider';
import type { GenuiActionContext } from './RenderNode';

/**
 * GenUI 原生表单与测验组件。
 * 节点形态以移植 guard 规整后为准：radio.options 为字符串数组、answer/explanation
 * 在节点级（answer 为选项索引或标签）；submit 仅 label/action/resetAction/groups。
 * 本地优先：判卷/判题/选中零往返；带 action 的离散动作立即回传，slider 300ms 尾部防抖。
 * 密码输入值永不持久化、不进 submit（上游 secretFields 语义）。
 */

type Rec = Record<string, unknown>;

function rec(v: unknown): Rec {
  return (v ?? {}) as Rec;
}
function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}
function arr(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

const INPUT_CLASS =
  'min-h-[34px] w-full rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 text-[length:var(--fs-sm)] text-[var(--text-primary)] resize-none thin-scrollbar focus:border-[var(--focus-ring)] focus:outline-none disabled:opacity-50';

const LABEL_CLASS = 'text-[length:var(--fs-sm)] text-[var(--text-secondary)]';

function isSecret(node: Rec): boolean {
  return str(node.inputType) === 'password';
}

/** radio 正确标签：answer 为索引或标签（guard 规整后节点级）。 */
function correctLabelOf(node: Rec): string | null {
  const options = arr(node.options);
  const answer = node.answer;
  if (typeof answer === 'number' && Number.isInteger(answer) && answer >= 0 && answer < options.length) {
    return options[answer];
  }
  if (typeof answer === 'string' && answer.length > 0) return answer;
  return null;
}

export const InputView: React.FC<{ node: Rec; ctx: GenuiActionContext }> = ({ node, ctx }) => {
  const id = str(node.id);
  const secret = isSecret(node);
  // 持久值优先于节点默认值（durable wins）。
  const durable = id && Object.prototype.hasOwnProperty.call(ctx.state.fields, id) ? ctx.state.fields[id] : undefined;
  const initial = secret ? '' : str(durable ?? node.value);
  const [value, setValue] = useState(initial);
  const lastSent = useRef(initial);
  const action = str(node.action);

  const commit = (submit: boolean) => {
    if (secret) return; // 密码永不回传/持久化
    if (id) ctx.setField(id, value);
    if (action && ctx.onAction && value !== lastSent.current) {
      lastSent.current = value;
      ctx.onAction(action, { type: 'input', value, ...(id ? { id } : {}), ...(submit ? { submit: true } : {}) });
    }
  };

  return (
    <label className="flex flex-col gap-1">
      {node.label ? <span className={LABEL_CLASS}>{str(node.label)}</span> : null}
      <input
        type={secret ? 'password' : str(node.inputType, 'text')}
        className={INPUT_CLASS}
        value={value}
        placeholder={str(node.placeholder)}
        disabled={ctx.state.locked}
        autoComplete={secret ? 'off' : undefined}
        onChange={(e) => {
          const next = e.target.value;
          setValue(next);
          // UX-25：实时同步非密码输入字段到交互状态，使 submit 按钮在输入瞬间即可解锁，无需等待失焦。
          if (!secret && id) ctx.setField(id, next);
        }}
        onBlur={() => commit(false)}
        onKeyDown={(e) => {
          // 中文输入法选词时的 Enter 不是提交（R46 A#7）。
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
            e.preventDefault();
            commit(true);
          }
        }}
      />
    </label>
  );
};

export const TextareaView: React.FC<{ node: Rec; ctx: GenuiActionContext }> = ({ node, ctx }) => {
  const id = str(node.id);
  const secret = isSecret(node);
  const durable = id && Object.prototype.hasOwnProperty.call(ctx.state.fields, id) ? ctx.state.fields[id] : undefined;
  const initial = secret ? '' : str(durable ?? node.value);
  const [value, setValue] = useState(initial);
  const lastSent = useRef(initial);
  const action = str(node.action);

  const commit = (submit: boolean) => {
    if (secret) return;
    if (id) ctx.setField(id, value);
    if (action && ctx.onAction && value !== lastSent.current) {
      lastSent.current = value;
      ctx.onAction(action, { type: 'textarea', value, ...(id ? { id } : {}), ...(submit ? { submit: true } : {}) });
    }
  };

  return (
    <label className="flex flex-col gap-1">
      {node.label ? <span className={LABEL_CLASS}>{str(node.label)}</span> : null}
      <textarea
        className={`${INPUT_CLASS} min-h-[72px] py-2`}
        rows={typeof node.rows === 'number' ? node.rows : 3}
        value={value}
        placeholder={str(node.placeholder)}
        disabled={ctx.state.locked}
        onChange={(e) => {
          const next = e.target.value;
          setValue(next);
          // UX-25：实时同步非密码输入字段到交互状态，使 submit 按钮在输入瞬间即可解锁，无需等待失焦。
          if (!secret && id) ctx.setField(id, next);
        }}
        onBlur={() => commit(false)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
            e.preventDefault();
            commit(true);
          }
        }}
      />
    </label>
  );
};

export const SelectView: React.FC<{ node: Rec; ctx: GenuiActionContext }> = ({ node, ctx }) => {
  const { t } = useI18n();
  const id = str(node.id);
  const options = arr(node.options);
  const selectedIndex = typeof node.selected === 'number' ? node.selected : 0;
  const durable = id && Object.prototype.hasOwnProperty.call(ctx.state.fields, id) ? ctx.state.fields[id] : undefined;
  const initial = str(durable ?? options[selectedIndex] ?? options[0]);
  const [value, setValue] = useState(initial);
  const selectedValue = options.includes(value) ? value : options[0];
  const action = str(node.action);

  // 只有一个选项的必填 select 永远等不到 onChange：挂载即把默认值写进提交态，
  // 否则提交按钮永远判「未答」（R46 A#15）。只在真正需要写入时同步一次。
  useEffect(() => {
    if (!id || ctx.state.locked) return;
    if (options.length !== 1) return;
    if (Object.prototype.hasOwnProperty.call(ctx.state.fields, id)) return;
    ctx.setField(id, options[0]!);
  }, [id, options, ctx]);

  return (
    <label className="flex flex-col gap-1">
      {node.label ? <span className={LABEL_CLASS}>{str(node.label)}</span> : null}
      <SelectMenu
        ariaLabel={str(node.label) || t('genui.formSelect')}
        value={selectedValue ?? ''}
        disabled={ctx.state.locked}
        onValueChange={(next) => {
          setValue(next);
          if (id) ctx.setField(id, next);
          if (action && ctx.onAction) {
            ctx.onAction(action, { type: 'select', value: next, ...(id ? { id } : {}) });
          }
        }}
        options={options.map((o) => ({ value: o, label: o }))}
      />
      {/* 保留外层原生表单的提交字段，禁用或没有选项时由浏览器省略。 */}
      {id && selectedValue !== undefined ? (
        <input type="hidden" name={id} value={selectedValue} disabled={ctx.state.locked} />
      ) : null}
    </label>
  );
};

export const CheckboxView: React.FC<{ node: Rec; ctx: GenuiActionContext }> = ({ node, ctx }) => {
  const label = str(node.label);
  const group = str(node.group);
  const action = str(node.action);
  const checked = group
    ? (ctx.state.multiAnswers[group] ?? []).includes(label)
    : node.checked === true;

  return (
    <label className="flex items-center gap-2 cursor-pointer">
      <input
        type="checkbox"
        className="h-4 w-4 accent-[var(--accent)]"
        checked={checked}
        disabled={ctx.state.locked}
        onChange={() => {
          if (group) {
            ctx.toggleMulti(group, label);
          } else if (action && ctx.onAction) {
            ctx.onAction(action, { type: 'checkbox', checked: !checked });
          }
        }}
      />
      <span className={LABEL_CLASS}>{label}</span>
    </label>
  );
};

export const RadioView: React.FC<{ node: Rec; ctx: GenuiActionContext }> = ({ node, ctx }) => {
  const { t } = useI18n();
  const group = str(node.group);
  const action = str(node.action);
  const options = arr(node.options);
  const selectedLabel = group ? ctx.state.answers[group] : undefined;
  const correctLabel = correctLabelOf(node);
  const locked = ctx.state.locked;
  const name = `genui-radio-${ctx.blockId}-${group || str(node.label)}`;

  return (
    <fieldset className="m-0 p-0 border-0 space-y-1.5">
      {node.label ? <legend className={`${LABEL_CLASS} mb-1`}>{str(node.label)}</legend> : null}
      {options.map((label, i) => {
        const isChecked = selectedLabel === label;
        const showResult = locked && group && isChecked && correctLabel !== null;
        const isCorrect = label === correctLabel;
        return (
          <label key={i} className="flex items-start gap-2 cursor-pointer">
            <input
              type="radio"
              className="h-4 w-4 mt-0.5 accent-[var(--accent)]"
              name={name}
              checked={isChecked}
              disabled={locked}
              onChange={() => {
                if (group) {
                  ctx.setAnswer(group, label);
                } else if (action && ctx.onAction) {
                  ctx.onAction(action, { type: 'radio', value: label });
                }
              }}
            />
            <span className="min-w-0">
              <span className={LABEL_CLASS}>{label}</span>
              {showResult ? (
                <span
                  className={`ml-2 text-[length:var(--fs-xs)] ${isCorrect ? 'text-[var(--status-success)]' : 'text-[var(--status-danger)]'}`}
                >
                  {isCorrect ? t('genui.formCorrect') : t('genui.formIncorrect')}
                  {!isCorrect && node.explanation ? ` · ${str(node.explanation)}` : ''}
                </span>
              ) : null}
            </span>
          </label>
        );
      })}
      {locked && group && correctLabel !== null && selectedLabel !== correctLabel ? (
        <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
          {t('genui.formCorrectAnswer', { answer: correctLabel })}
          {node.explanation ? ` · ${str(node.explanation)}` : ''}
        </div>
      ) : null}
    </fieldset>
  );
};

export const SwitchView: React.FC<{ node: Rec; ctx: GenuiActionContext }> = ({ node, ctx }) => {
  const id = str(node.id);
  const action = str(node.action);
  const [checked, setChecked] = useState(node.checked === true);

  return (
    <label className="flex items-center justify-between gap-3 cursor-pointer">
      <span className={LABEL_CLASS}>{str(node.label)}</span>
      <input
        type="checkbox"
        role="switch"
        className="h-4 w-4 accent-[var(--accent)]"
        checked={checked}
        disabled={ctx.state.locked}
        onChange={() => {
          const next = !checked;
          setChecked(next);
          if (id) ctx.setField(id, String(next));
          if (action && ctx.onAction) {
            ctx.onAction(action, { type: 'switch', checked: next });
          }
        }}
      />
    </label>
  );
};

export const SliderView: React.FC<{ node: Rec; ctx: GenuiActionContext }> = ({ node, ctx }) => {
  const { t } = useI18n();
  const id = str(node.id);
  const action = str(node.action);
  const min = typeof node.min === 'number' ? node.min : 0;
  const max = typeof node.max === 'number' ? node.max : 100;
  const step = typeof node.step === 'number' ? node.step : 1;
  // 持久值优先于节点默认值（durable wins，与 input/textarea/select 一致）。
  const durable = id && Object.prototype.hasOwnProperty.call(ctx.state.fields, id) ? Number(ctx.state.fields[id]) : Number.NaN;
  const initial = Number.isFinite(durable) ? durable : typeof node.value === 'number' ? node.value : min;
  const [value, setValue] = useState(initial);
  const timer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  const handleChange = (next: number) => {
    setValue(next);
    if (id) ctx.setField(id, String(next));
    if (action && ctx.onAction) {
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => {
        ctx.onAction?.(action, { type: 'slider', value: next, ...(id ? { id } : {}) });
      }, 300);
    }
  };

  return (
    <div className="flex flex-col gap-1">
      <span className="flex justify-between">
        <span className={LABEL_CLASS}>{str(node.label)}</span>
        <span className="text-[length:var(--fs-xs)] tabular-nums text-[var(--text-muted)]">{value}</span>
      </span>
      <Slider
        value={value}
        min={min}
        max={max}
        step={step}
        ariaLabel={str(node.label, t('genui.formSlider'))}
        onValueChange={handleChange}
      />
    </div>
  );
};

export const SubmitView: React.FC<{ node: Rec; ctx: GenuiActionContext }> = ({ node, ctx }) => {
  const { t } = useI18n();
  const action = str(node.action);
  const resetAction = str(node.resetAction);
  const groups = arr(node.groups);
  const locked = ctx.state.locked;

  const secretFields = new Set(
    [...ctx.registry.members.values()]
      .filter((m) => m.kind === 'field' && m.secret)
      .map((m) => m.key),
  );
  const resolved = resolveSubmitState({
    registry: ctx.registry,
    groups: groups.length > 0 ? groups : undefined,
    state: {
      answers: ctx.state.answers,
      multiAnswers: ctx.state.multiAnswers,
      fields: ctx.state.fields,
      secretFields,
    },
  });
  const ready = resolved.total === 0 || resolved.answered >= resolved.total;

  const handleSubmit = () => {
    if (resolved.localGradeEligible) {
      ctx.lock();
    }
    if (action && ctx.onAction) {
      const scopeKeys = new Set(resolved.scope.map((m) => m.key));
      const answers: Record<string, string> = {};
      for (const [k, v] of Object.entries(ctx.state.answers)) {
        if (scopeKeys.has(k)) answers[k] = v;
      }
      const fields: Record<string, string> = {};
      for (const [k, v] of Object.entries(ctx.state.fields)) {
        if (!secretFields.has(k) && scopeKeys.has(k)) fields[k] = v;
      }
      ctx.onAction(action, {
        type: 'submit',
        answers,
        fields,
        total: resolved.total,
        answered: resolved.answered,
      });
    }
  };

  const radioMembers = resolved.scope.filter((m) => m.kind === 'radio');
  const correctCount = locked
    ? radioMembers.filter((m) => {
        const correct = correctLabelOf({ options: m.options, answer: m.answer });
        return correct !== null && ctx.state.answers[m.key] === correct;
      }).length
    : 0;

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-2">
        <Button variant="primary" size="sm" disabled={locked || !ready} onClick={handleSubmit}>
          {str(node.label, t('genui.formSubmit'))}
        </Button>
        {resetAction ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              ctx.resetGroups(groups);
              if (ctx.onAction) ctx.onAction(resetAction, { type: 'submit-reset', groups });
            }}
          >
            {t('genui.formReset')}
          </Button>
        ) : null}
        {resolved.total > 0 ? (
          <span className="text-[length:var(--fs-xs)] tabular-nums text-[var(--text-muted)]">
            {resolved.answered}/{resolved.total}
          </span>
        ) : null}
      </div>
      {locked && radioMembers.length > 0 ? (
        <div className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
          {t('genui.formScore', { correct: correctCount, total: radioMembers.length })}
        </div>
      ) : null}
    </div>
  );
};

export const QuizView: React.FC<{ node: Rec; ctx: GenuiActionContext }> = ({ node, ctx }) => {
  const { t } = useI18n();
  const question = str(node.question);
  // guard 规整后 quiz.options 为 {label, correct?, feedback?} 对象数组。
  const options = Array.isArray(node.options) ? (node.options as unknown[]).map((o) => rec(o)) : [];
  const action = str(node.action);
  const [picked, setPicked] = useState<string | null>(null);

  return (
    <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-3 space-y-2">
      <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">{question}</div>
      <div className="space-y-1.5">
        {options.map((opt, i) => {
          const label = str(opt.label);
          const isPicked = picked === label;
          const showResult = picked !== null && isPicked;
          return (
            <button
              key={i}
              type="button"
              disabled={picked !== null}
              className={[
                'w-full text-left px-3 py-1.5 rounded-[var(--radius-control)] border text-[length:var(--fs-sm)] cursor-pointer disabled:cursor-default',
                isPicked
                  ? opt.correct === true
                    ? 'border-[var(--status-success)] text-[var(--status-success)]'
                    : 'border-[var(--status-danger)] text-[var(--status-danger)]'
                  : 'border-[var(--border-hairline)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]',
              ].join(' ')}
              onClick={() => {
                setPicked(label);
                if (action && ctx.onAction) {
                  ctx.onAction(action, {
                    type: 'quiz',
                    question,
                    answer: label,
                    correct: opt.correct === true,
                  });
                }
              }}
            >
              {label}
              {showResult ? (
                <span className="ml-2 text-[length:var(--fs-xs)]">
                  {opt.correct === true ? t('genui.formCorrect') : t('genui.formIncorrect')}
                  {opt.feedback ? ` · ${str(opt.feedback)}` : ''}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
      {picked !== null && node.explanation ? (
        <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">{str(node.explanation)}</div>
      ) : null}
    </div>
  );
};
