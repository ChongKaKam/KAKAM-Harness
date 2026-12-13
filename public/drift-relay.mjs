#!/usr/bin/env node
// Drift Space relay, Node.js 24+. No packages, cookies or model credentials.
import { parseArgs } from 'node:util';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { link, open, stat, unlink } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';

const help = `Drift Space · 信息中转站
设置 DRIFT_RELAY_URL 为网站根地址，DRIFT_RELAY_TOKEN 为网页签发的中转密钥。
  drift-relay upload [文件.md|-] [-t 标题] [-a 附件]...  新建卡片，- 从标准输入读取
  drift-relay list                                    列出卡片和附件 ID（JSON）
  drift-relay download 卡片ID [-o 路径]                读取原始 Markdown，默认写入标准输出
  drift-relay download 卡片ID -a 附件ID -o 路径         下载附件到新文件
选项 -t/--title、-a/--attachment、-o/--out、-h/--help。默认保留 72 小时。
可只上传附件。不会覆盖本地文件，不能修改、持久化或删除卡片。`;

const chunkBytes = 8 * 1024 * 1024;
function checkId(value) {
  if (!/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(value))
    throw new Error('无效的卡片或附件 ID');
  return value;
}
function client() {
  const { DRIFT_RELAY_URL: url, DRIFT_RELAY_TOKEN: token } = process.env;
  if (!url || !/^drt_[\w-]{43}$/.test(token ?? ''))
    throw new Error('请设置 DRIFT_RELAY_URL 和 DRIFT_RELAY_TOKEN，详见 --help');
  const site = new URL(url);
  if (
    site.username ||
    site.password ||
    site.pathname !== '/' ||
    site.search ||
    site.hash ||
    (site.protocol !== 'https:' &&
      !(site.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(site.hostname)))
  )
    throw new Error('网站根地址必须使用 HTTPS，本地回环地址可用 HTTP');
  return async (path, body, binary = false) => {
    const chunk = Buffer.isBuffer(body);
    const response = await fetch(site.origin + '/api/relay' + path, {
      method: chunk ? 'PUT' : body ? 'POST' : 'GET',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': chunk ? 'application/octet-stream' : 'application/json',
      },
      body: chunk ? body : body && JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(binary ? 30 * 60_000 : 120_000),
    });
    if (!response.ok) {
      const message = {
        401: '请检查或重新签发中转密钥',
        403: '无权操作',
        404: '卡片或附件不存在、已到期，或中转站未启用',
        413: '数据过大',
      }[response.status];
      throw new Error('HTTP ' + response.status + ' · ' + (message ?? '请检查参数及中转站状态'));
    }
    if (binary) {
      if (
        response.status !== 200 ||
        !response.headers.get('content-type')?.startsWith('application/octet-stream')
      )
        throw new Error('未收到附件');
      return response;
    }
    if (!response.headers.get('content-type')?.startsWith('application/json'))
      throw new Error('请检查网站地址及登录状态');
    return response.json();
  };
}

async function markdown(path) {
  const source = path === '-' ? process.stdin : (await open(path, 'r')).createReadStream();
  let text = '';
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  for await (const chunk of source) {
    text += decoder.decode(chunk, { stream: true });
    if (text.length > 100000) throw new Error('Markdown 最多 100000 字符');
  }
  text += decoder.decode();
  if (!text.trim()) throw new Error('Markdown 不能为空，纯附件上传请省略正文文件');
  return text;
}

async function attach(request, cardId, title, file) {
  const { filename, sizeBytes, path } = file;
  const input = await open(path, 'r');
  try {
    const current = await input.stat();
    if (!current.isFile() || current.size !== sizeBytes) throw new Error('附件已改变');
    const upload = cardId
      ? await request('/' + cardId + '/attachments', { filename, sizeBytes })
      : await request('/attachments', { filename, sizeBytes, title });
    const target =
      '/' + checkId(upload.cardId) + '/attachments/' + checkId(upload.id) + '/upload?offset=';
    if (cardId && cardId !== upload.cardId) throw new Error('服务器返回了不同的卡片');
    let offset = 0;
    do {
      const bytes = Buffer.alloc(Math.min(sizeBytes - offset, chunkBytes));
      let filled = 0;
      while (filled < bytes.length) {
        const { bytesRead } = await input.read(bytes, filled, bytes.length - filled);
        if (!bytesRead) throw new Error('上传期间附件被截短');
        filled += bytesRead;
      }
      // Only a PUT with the same ID and offset is safe to replay.
      let progress;
      try {
        progress = await request(target + offset, bytes);
      } catch (error) {
        if (!(error instanceof TypeError || error.name === 'TimeoutError')) throw error;
        progress = await request(target + offset, bytes);
      }
      offset += bytes.length;
      if (
        progress.received !== offset ||
        (offset === sizeBytes && progress.attachment?.id !== upload.id)
      )
        throw new Error('附件写入未确认');
    } while (offset < sizeBytes);
    return upload.cardId;
  } finally {
    await input.close();
  }
}

async function upload(request, path, title, attachments) {
  if (!path && !attachments.length) throw new Error('请指定 Markdown 文件、- 或至少一个 -a 附件');
  if (title.trim().length > 120) throw new Error('标题最多 120 字符');
  const files = [];
  for (const path of attachments) {
    const info = await stat(path);
    const filename = basename(path);
    if (!info.isFile() || info.size > 300 * 1024 * 1024)
      throw new Error('只可上传 300 MiB 以内的普通文件');
    if (!filename.trim() || filename.length > 255 || /[\\/\p{Cc}]/u.test(filename))
      throw new Error('附件名无效');
    files.push({ path, filename, sizeBytes: info.size });
  }
  let cardId;
  if (path) {
    const result = await request('', { title, content: await markdown(path) });
    cardId = checkId(result.id);
  }
  try {
    for (const file of files) cardId = await attach(request, cardId, title, file);
  } catch (error) {
    if (cardId) console.error('已保存部分内容，卡片 ID ' + cardId);
    throw error;
  }
  console.log(cardId);
}

async function download(request, id, attachment, out) {
  const card = await request('/' + checkId(id));
  if (!attachment) {
    if (card.contentExpired || !card.content) throw new Error('无可下载的正文，请指定附件 ID');
    if (!out) return process.stdout.write(card.content);
  }
  const file = attachment && card.attachments.find((item) => item.id === attachment);
  if (attachment && !file) throw new Error('卡片中未找到该附件');
  if (!out) throw new Error('请用 -o 指定本地附件路径');
  // Publish only a complete download. link() refuses to replace an existing path,
  // including one created by another process during a long transfer.
  const temporary = join(dirname(out), '.drift-relay-' + randomUUID() + '.part');
  const output = await open(temporary, 'wx', 0o600);
  try {
    if (file) {
      const response = await request(
        '/' + id + '/attachments/' + checkId(file.id) + '/download',
        undefined,
        true,
      );
      await pipeline(response.body, output.createWriteStream());
      if ((await stat(temporary)).size !== file.sizeBytes) throw new Error('附件下载不完整');
    } else await output.writeFile(card.content);
    await output.close();
    await link(temporary, out);
  } finally {
    await output.close();
    await unlink(temporary);
  }
}

async function main() {
  const {
    values,
    positionals: [command, arg, ...extra],
  } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      title: { type: 'string', short: 't' },
      attachment: { type: 'string', short: 'a', multiple: true, default: [] },
      out: { type: 'string', short: 'o' },
    },
  });
  if (values.help || !command) return console.log(help);
  if (extra.length) throw new Error('参数过多，详见 --help');
  const files = values.attachment;
  if (command === 'upload' && values.out === undefined)
    return upload(client(), arg, values.title ?? '', files);
  if (
    command === 'list' &&
    !arg &&
    !files.length &&
    values.title === undefined &&
    values.out === undefined
  ) {
    const cards = await client()('');
    console.log(
      JSON.stringify(
        cards.map(({ id, title, createdAt, expiresAt, contentExpired, attachments }) => ({
          id,
          title,
          createdAt,
          expiresAt,
          contentExpired,
          attachments,
        })),
        null,
        2,
      ),
    );
    return;
  }
  if (command === 'download' && arg && files.length <= 1 && values.title === undefined)
    return download(client(), arg, files[0], values.out);
  throw new Error('命令或参数无效，详见 --help');
}
main().catch((error) => {
  console.error(
    'drift-relay · ' + (error.code === 'EEXIST' ? '本地文件已存在，请选择其他路径' : error.message),
  );
  process.exitCode = 1;
});
