import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  opendirSync,
  readSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { extname, join } from 'node:path';
import { z } from 'zod';
import { HttpError } from '../../kernel/http';
import { productionMimeTypes } from './generators';
import { productionLimits } from './types';

const { O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK, O_RDONLY, O_WRONLY, O_CREAT, O_EXCL } = constants;
const segment = z
  .string()
  .min(1)
  .max(180)
  .refine(
    (name) =>
      !name.startsWith('.') &&
      !/[\\/\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(name) &&
      name === name.trim() &&
      Buffer.byteLength(name) <= 255 &&
      Buffer.from(name).toString() === name,
    '文件名无效或包含隐藏路径',
  );

function partsOf(path: string) {
  return z.array(segment).min(1).max(24).parse(path.split('/'));
}

function safeFs<T>(action: () => T): T {
  try {
    return action();
  } catch (error) {
    if (error instanceof HttpError || error instanceof z.ZodError) throw error;
    throw new HttpError(409, '无法访问项目目录或文件，请检查共享卷、权限及文件是否仍在');
  }
}

// Keep Linux path resolution anchored to open directories even when Codex renames
// a parent concurrently. Never follow a link supplied by the working tree.
function directory<T>(root: string, parts: string[], action: (dir: string) => T): T {
  const fd = openSync(root, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  try {
    const base = process.platform === 'linux' ? '/proc/self/fd/' + fd : root;
    return parts.length ? directory(join(base, parts[0]), parts.slice(1), action) : action(base);
  } finally {
    closeSync(fd);
  }
}

export function projectMime(name: string): string {
  const ext = extname(name).slice(1).toLowerCase();
  const format = {
    ...productionMimeTypes,
    txt: 'text/plain',
    md: 'text/markdown',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
  };
  if (Object.hasOwn(format, ext)) return format[ext as keyof typeof format];
  return /^(ts|tsx|js|jsx|mjs|cjs|py|css|yaml|yml|log|sql|rs|go|java|cpp|c|h|sh|toml|xml)$/i.test(
    ext,
  )
    ? 'text/plain'
    : 'application/octet-stream';
}

/** The trusted mount is a dedicated directory shared with the managed executor, never DATA_DIR. */
export class ProjectFiles {
  constructor(private readonly root: string) {}

  ready() {
    return safeFs(() => {
      if (realpathSync(this.root) !== this.root)
        throw new HttpError(503, '项目目录必须是独立挂载的绝对路径');
      return directory(this.root, [], () => true);
    });
  }

  create(id: string) {
    z.uuid().parse(id);
    this.ready();
    safeFs(() =>
      directory(this.root, [], (base) => {
        mkdirSync(join(base, id), { mode: 0o700 });
        directory(this.root, [id], (dir) => mkdirSync(join(dir, 'inputs'), { mode: 0o700 }));
      }),
    );
  }

  cwd(id: string) {
    z.uuid().parse(id);
    return safeFs(() => directory(this.root, [id], () => join(this.root, id)));
  }

  list(id: string, path: string) {
    const parts = path ? partsOf(path) : [];
    return safeFs(() =>
      directory(this.root, [z.uuid().parse(id), ...parts], (dir) => {
        const stream = opendirSync(dir);
        const files = [];
        let truncated = false;
        let scanned = 0;
        try {
          for (let entry; (entry = stream.readSync());) {
            if (++scanned > 5000) {
              truncated = true;
              break;
            }
            if (!segment.safeParse(entry.name).success || (!entry.isFile() && !entry.isDirectory()))
              continue;
            if (files.length >= 500) {
              truncated = true;
              break;
            }
            const stat = lstatSync(join(dir, entry.name), { throwIfNoEntry: false });
            if (!stat || !(stat.isDirectory() || (stat.isFile() && stat.nlink === 1))) continue;
            files.push({
              name: entry.name,
              path: [...parts, entry.name].join('/'),
              directory: stat.isDirectory(),
              size: stat.size,
            });
          }
        } finally {
          stream.closeSync();
        }
        files.sort(
          (a, b) =>
            Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name, 'zh-CN'),
        );
        return { files, truncated };
      }),
    );
  }

  import(id: string, filename: string, data: Uint8Array) {
    if (data.byteLength > productionLimits.fileBytes)
      throw new HttpError(413, '单次导入上限为 20 MiB');
    const ext = extname(filename).slice(0, 16);
    const clean = (name: string) =>
      name.replace(/[\\/\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu, '_').trim();
    const stem = clean(filename.slice(0, filename.length - ext.length));
    const name = segment.parse(
      randomUUID().slice(0, 8) +
        '-' +
        (Array.from(stem).slice(0, 44).join('') || 'file') +
        clean(ext),
    );
    return safeFs(() =>
      directory(this.root, [z.uuid().parse(id), 'inputs'], (dir) => {
        const fd = openSync(join(dir, name), O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW, 0o600);
        try {
          writeFileSync(fd, data);
        } finally {
          closeSync(fd);
        }
        return { path: 'inputs/' + name, name, size: data.byteLength, directory: false };
      }),
    );
  }

  read(id: string, path: string) {
    const parts = partsOf(path);
    const name = parts.pop()!;
    return safeFs(() =>
      directory(this.root, [z.uuid().parse(id), ...parts], (dir) => {
        const target = join(dir, name);
        const before = lstatSync(target);
        if (!before.isFile() || before.nlink !== 1) throw new HttpError(400, '只能读取普通文件');
        const fd = openSync(target, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
        try {
          const stat = fstatSync(fd);
          if (
            !stat.isFile() ||
            stat.nlink !== 1 ||
            stat.ino !== before.ino ||
            stat.dev !== before.dev
          )
            throw new HttpError(409, '文件已变化，请刷新后重试');
          if (stat.size > productionLimits.fileBytes)
            throw new HttpError(413, '单次导出上限为 20 MiB');
          const data = Buffer.alloc(stat.size);
          let offset = 0;
          while (offset < data.length) {
            const n = readSync(fd, data, offset, data.length - offset, offset);
            if (!n) throw new HttpError(409, '文件正在变化，请稍后再试');
            offset += n;
          }
          const after = fstatSync(fd);
          if (after.size !== stat.size || after.ctimeMs !== stat.ctimeMs || after.nlink !== 1)
            throw new HttpError(409, '文件正在变化，请稍后再试');
          return { name, data, mimeType: projectMime(name) };
        } finally {
          closeSync(fd);
        }
      }),
    );
  }
}
