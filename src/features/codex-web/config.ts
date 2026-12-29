import { isAbsolute, resolve, sep } from 'node:path';
import { z } from 'zod';

export interface CodexConfig {
  ownerId: string;
  url: string;
  token: string;
  projectRoot: string;
}

// An invalid optional integration must never bring ordinary chat down. Never log the input.
export function readCodexConfig(env: NodeJS.ProcessEnv): CodexConfig | undefined {
  const data = resolve(env.DATA_DIR ?? './data') + sep;
  const parsed = z
    .object({
      ownerId: z.uuid(),
      url: z.url().refine((value) => {
        const url = new URL(value);
        return (
          (url.protocol === 'wss:' ||
            (url.protocol === 'ws:' &&
              ['127.0.0.1', '[::1]', 'localhost', 'codex-gateway'].includes(url.hostname))) &&
          url.pathname === '/ws' &&
          !url.username &&
          !url.password &&
          !url.search &&
          !url.hash
        );
      }),
      token: z
        .string()
        .min(1)
        .max(4096)
        .regex(/^[!-~]+$/),
      projectRoot: z
        .string()
        .refine(
          (value) =>
            isAbsolute(value) &&
            value === resolve(value) &&
            value !== '/' &&
            !value.includes('\0') &&
            !data.startsWith(value + sep) &&
            !(value + sep).startsWith(data),
        ),
    })
    .safeParse({
      ownerId: env.CODEX_WEB_OWNER_ID,
      url: env.CODEX_APP_SERVER_URL,
      token: env.CODEX_APP_SERVER_TOKEN,
      projectRoot: env.CODEX_WEB_PROJECT_ROOT ?? '/workspace/drift-space',
    });
  return parsed.success ? parsed.data : undefined;
}
