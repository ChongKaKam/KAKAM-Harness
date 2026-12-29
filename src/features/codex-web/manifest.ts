import type { FeatureManifest } from '../../shared/types';

export const manifest: FeatureManifest = {
  id: 'codex-web',
  name: 'Codex Web',
  description: '连接 Monitor 托管的 ChatGPT 账号，在私人项目中使用 Codex',
  kind: 'plugin',
  version: '0.2.0',
  adminOnly: true,
};
