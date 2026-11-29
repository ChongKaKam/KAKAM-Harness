import type { FeatureManifest } from '../../shared/types';

export const manifest: FeatureManifest = {
  id: 'openai-gateway',
  name: 'OpenAI API 转发',
  description: '为开发机签发转发密钥，按会话和可用预算路由到管理员的 OpenAI 密钥池',
  kind: 'plugin',
  version: '0.3.0',
  adminOnly: true,
};
