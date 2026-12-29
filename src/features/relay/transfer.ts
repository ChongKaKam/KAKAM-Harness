import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Service, type Context } from 'cordis';
import { HttpError } from '../../kernel/http';
import type { RelayAttachmentFiles } from './attachment-files';
import type { RelayStore } from './store';
import { relayLimits } from './types';

/** Optional in-process transfer using the live plugin's ownership, expiry and upload rules. */
export class RelayTransfer extends Service {
  constructor(
    ctx: Context,
    private resources: { store: RelayStore; files: RelayAttachmentFiles },
  ) {
    super(ctx, 'relayTransfer', true);
  }

  read(userId: string, cardId: string, attachmentId: string | undefined, limit: number) {
    const { store, files } = this.resources;
    if (!attachmentId) {
      const card = store.get(userId, cardId);
      if (card.contentExpired || !card.content) throw new HttpError(404, '卡片正文不存在或已到期');
      return { name: (card.title || '中转资料') + '.md', data: Buffer.from(card.content) };
    }
    const attachment = store.getAttachment(userId, cardId, attachmentId);
    if (attachment.sizeBytes > limit) throw new HttpError(413, '附件超过项目导入上限');
    try {
      const data = readFileSync(files.path(attachment.id));
      if (data.length !== attachment.sizeBytes) throw new Error();
      return { name: attachment.filename, data };
    } catch {
      throw new HttpError(404, '附件已不可用');
    }
  }

  saveText(userId: string, title: string, content: string) {
    if (!content.trim() || content.length > relayLimits.content)
      throw new HttpError(400, '卡片正文需为 1–100000 字符');
    return this.resources.store.create(userId, {
      title: title.slice(0, relayLimits.title),
      content,
    }).id;
  }

  async saveFile(userId: string, title: string, filename: string, data: Buffer) {
    const { files } = this.resources;
    if (data.length > relayLimits.attachmentBytes) throw new HttpError(413, '文件超过附件大小限制');
    const upload = files.start(
      userId,
      randomUUID(),
      { filename, sizeBytes: data.length },
      title.slice(0, relayLimits.title),
    );
    const step = relayLimits.attachmentChunkBytes;
    for (let offset = 0; offset === 0 || offset < data.length; offset += step) {
      await files.writeChunk(userId, upload.cardId, upload.id, offset, async () =>
        data.subarray(offset, offset + step),
      );
    }
    return upload.cardId;
  }
}
