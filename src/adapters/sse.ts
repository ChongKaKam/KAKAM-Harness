import { HttpError } from '../kernel/http';

export async function* jsonSseFrames<T>(response: Response): AsyncIterable<T> {
  if (!response.body) throw new HttpError(502, '模型服务返回空响应');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      if (done && buffer.trim()) buffer += '\n\n';
      let boundary: RegExpExecArray | null;
      while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
        const frame = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        total += frame.length;
        if (frame.length > 2_000_000 || total > 8_000_000)
          throw new HttpError(502, '模型流响应过大');
        const data = frame
          .split(/\r?\n/)
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trimStart())
          .join('\n');
        if (!data) continue;
        try {
          yield JSON.parse(data);
        } catch (error) {
          if (error instanceof HttpError) throw error;
          throw new HttpError(502, '模型流事件格式无效');
        }
      }
      if (buffer.length > 2_000_000) throw new HttpError(502, '模型流事件过大');
      if (done) return;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
