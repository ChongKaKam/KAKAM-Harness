import { useEffect, useMemo, useState } from 'react';
import type { Model, ReasoningEffort } from '../../shared/types';
function read(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function save(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* Storage is optional. */
  }
}

export function useModelSelection(userId: string, models: Model[]) {
  const key = 'drift:model:' + userId;
  const [choice, setChoice] = useState<{ key: string; id: string }>();
  const preferred = useMemo(
    () => (choice?.key === key ? choice.id : (read(key) ?? read('kh:model'))),
    [key, choice],
  );
  const selected = models.find((model) => model.id === preferred) ?? models[0];
  const modelId = selected?.id ?? '';
  const effortKey = 'drift:effort:' + userId + ':' + modelId;
  const [lastEffort, setLastEffort] = useState<{ key: string; value: ReasoningEffort }>();
  const stored = useMemo(
    () => (lastEffort?.key === effortKey ? lastEffort.value : read(effortKey)),
    [effortKey, lastEffort],
  );
  const effort: ReasoningEffort =
    stored === 'low' ||
    stored === 'medium' ||
    stored === 'high' ||
    stored === 'xhigh' ||
    (stored === 'max' && selected?.apiMode !== 'gemini-interactions')
      ? stored
      : 'none';
  useEffect(() => {
    // Adopt a pre-upgrade selection once, only if still visible to this account.
    if (!modelId || !read('kh:model')) return;
    try {
      if (!read(key) && modelId === read('kh:model')) localStorage.setItem(key, modelId);
      localStorage.removeItem('kh:model');
    } catch {
      /* Private browsing may disable storage. */
    }
  }, [key, modelId]);
  return {
    modelId,
    selected,
    effort,
    onModel(id: string) {
      setChoice({ key, id });
      save(key, id);
    },
    onEffort(value: ReasoningEffort) {
      setLastEffort({ key: effortKey, value });
      save(effortKey, value);
    },
  };
}
