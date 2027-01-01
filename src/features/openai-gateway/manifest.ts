import type { FeatureManifest } from '../../shared/types';

export const manifest: FeatureManifest = {
  id: 'openai-gateway',
  name: 'Codex 转发',
  description: '管理官方与自定义上游、设备密钥、主备顺序、预算和转发看板',
  kind: 'plugin',
  version: '0.6.0',
  adminOnly: true,
};
