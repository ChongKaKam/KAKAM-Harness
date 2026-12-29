import { Brain, ChevronDown, ShieldCheck, ShieldUser } from 'lucide-react';
import type { CodexEffort, CodexModel, CodexOptions, CodexTurn } from './types';

const effortNames: Record<CodexEffort, string> = {
  minimal: '最低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最大',
  ultra: '超高',
  persistent: '持续',
};

export function resolveModel(models: CodexModel[], id?: string) {
  return id
    ? models.find((model) => model.id === id)
    : (models.find((model) => model.isDefault) ?? (models.length === 1 ? models[0] : undefined));
}

export function TurnChoices({ turn }: { turn: CodexTurn }) {
  const effort = turn.effort ?? turn.requestedEffort;
  return (
    <>
      {effort && <span title={'思考程度 · ' + effort}>思考 · {effortNames[effort]}</span>}
      <span>{turn.approvalsReviewer === 'auto_review' ? '自动审批' : '手动审批'}</span>
    </>
  );
}

export function CodexChoices({
  options,
  models,
  disabled,
  change,
}: {
  options: CodexOptions;
  models: CodexModel[];
  disabled: boolean;
  change: (next: CodexOptions) => void;
}) {
  const { model, effort, approvalsReviewer } = options;
  const selected = resolveModel(models, model);
  const auto = approvalsReviewer === 'auto_review';
  const defaultName = selected?.defaultEffort
    ? '默认（' + effortNames[selected.defaultEffort] + '）'
    : '默认';
  const modelName = model ? (selected?.name ?? '模型不可用') : 'Monitor 默认模型';
  const unavailable = effort && !selected?.efforts.includes(effort);
  return (
    <>
      <label className="cw-choice cw-model" title={modelName}>
        <span>{modelName}</span>
        <ChevronDown size={14} />
        <select
          aria-label="Codex 模型"
          value={model ?? ''}
          disabled={disabled}
          onChange={(e) => {
            const id = e.target.value || undefined;
            const target = resolveModel(models, id);
            change({
              model: id,
              effort: effort && target?.efforts.includes(effort) ? effort : undefined,
              approvalsReviewer,
            });
          }}
        >
          <option value="">Monitor 默认模型</option>
          {model && !selected && (
            <option value={model} disabled>
              已不可用
            </option>
          )}
          {models.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
        </select>
      </label>
      <div className="cw-turn-options">
        <label className="cw-choice" title={'思考程度 · ' + (effort || defaultName)}>
          <Brain size={16} />
          <span>思考 · {unavailable ? '不可用' : effort ? effortNames[effort] : '默认'}</span>
          <ChevronDown size={14} />
          <select
            aria-label="Codex 思考程度"
            value={effort ?? ''}
            disabled={disabled || (!selected?.efforts.length && !effort)}
            onChange={(e) =>
              change({ ...options, effort: selected?.efforts.find((v) => v === e.target.value) })
            }
          >
            <option value="">{defaultName}</option>
            {unavailable && (
              <option value={effort} disabled>
                已不可用
              </option>
            )}
            {selected?.efforts.map((v) => (
              <option key={v} value={v}>
                {effortNames[v]} · {v}
              </option>
            ))}
          </select>
        </label>
        <label className="cw-choice" data-auto={auto} title="当前对话的审批方式">
          {auto ? <ShieldCheck size={16} /> : <ShieldUser size={16} />}
          <span>{auto ? '自动审批' : '手动审批'}</span>
          <ChevronDown size={14} />
          <select
            aria-label="Codex 审批方式"
            value={approvalsReviewer}
            disabled={disabled}
            onChange={(e) =>
              change({
                ...options,
                approvalsReviewer: e.target.value === 'auto_review' ? 'auto_review' : 'user',
              })
            }
          >
            <option value="user">手动审批 · 由我确认</option>
            <option value="auto_review">自动审批 · Codex 按风险审查</option>
          </select>
        </label>
      </div>
    </>
  );
}
