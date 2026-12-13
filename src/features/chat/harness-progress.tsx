import type { ReactNode } from 'react';
import { Activity, ChevronDown } from 'lucide-react';
import type { Message } from '../../shared/types';

const statuses: Record<string, string> = {
  running: '进行中',
  complete: '已完成',
  error: '失败',
  skipped: '已跳过',
  cancelled: '已停止',
};

export function HarnessProgress({
  run,
  taskId,
  restore,
  children,
}: {
  run: NonNullable<Message['harnessRun']>;
  taskId: string;
  restore?(content: string): void;
  children?: ReactNode;
}) {
  const latest = run.steering.at(-1);
  const ended = ['done', 'waiting', 'error', 'cancelled'].includes(run.phase);
  const pending = run.steering.some((item) => !item.applied);
  return (
    <details className="harness-progress">
      <summary>
        <Activity size={15} aria-hidden="true" />
        <span role="status" title={run.detail}>
          {run.mode === 'plan' ? '只读规划 · ' : run.mode === 'review' ? '只读审阅 · ' : ''}
          {run.detail}
        </span>
        {latest && (
          <small>
            {pending && ended ? '有未应用的补充' : latest.applied ? '补充已应用' : '补充已收到'}
          </small>
        )}
        <ChevronDown size={14} aria-hidden="true" className="harness-progress-chevron" />
      </summary>
      <div className="harness-progress-body">
        <small>
          任务 ID <code>{taskId}</code>
        </small>
        {run.steps.length > 0 && (
          <ol aria-label="运行步骤">
            {run.steps.map((step, index) => (
              <li key={index}>
                {step.label} <small>{statuses[step.status] ?? step.status}</small>
              </li>
            ))}
          </ol>
        )}
        {run.steering.length > 0 && (
          <ul aria-label="本轮补充">
            {run.steering.map((item) => (
              <li key={item.id}>
                {item.content}{' '}
                <small>
                  {item.receipt ?? (item.applied ? '已应用' : ended ? '未应用' : '已收到，待处理')}
                </small>
                {ended && !item.applied && restore && (
                  <button
                    className="button small"
                    type="button"
                    onClick={() => restore(item.content)}
                  >
                    放回输入框
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
        {children}
      </div>
    </details>
  );
}
