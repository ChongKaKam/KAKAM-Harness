import type { FeatureManifest } from '../../shared/types';

export const manifest: FeatureManifest = {
  id: 'openai-gateway',
  name: 'OpenAI API 转发',
  description: '开发机密钥、上游 Key 池、路由、计费预算与转发看板',
  kind: 'plugin',
  version: '0.5.0',
  adminOnly: true,
};
