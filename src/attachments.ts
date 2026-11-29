/**
 * 订单附图：校验（魔数 + 大小 + 数量）、落盘到 <本单目录>/attachments/、只读取回。
 * 文件名一律由服务端生成，不使用客户端给的任何名字；图片不进 git、不进目标仓库，也不写入日志。
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { ORDERS } from './config.ts';

export const MAX_IMAGES = 5;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** 含图片接口的请求体上限：5 张 × 5MB 的 base64 约 35MB，再留文字余量；其余接口仍是 2MB */
export const IMAGE_BODY_LIMIT = 36_000_000;

export interface ParsedImage {
  ext: 'png' | 'jpg' | 'gif' | 'webp';
  data: Buffer;
}

const MIME_BY_EXT: Record<ParsedImage['ext'], string> = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
const EXT_BY_DECLARED: Record<string, ParsedImage['ext']> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };

/** 按文件头魔数判断真实类型；不是白名单图片返回 null */
export function sniff(b: Buffer): ParsedImage['ext'] | null {
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (b.length >= 6 && (b.subarray(0, 6).toString('latin1') === 'GIF87a' || b.subarray(0, 6).toString('latin1') === 'GIF89a')) return 'gif';
  if (b.length >= 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  return null;
}

/**
 * 校验请求里的 images（形如 [{ dataUrl: 'data:image/png;base64,...' }]）。
 * 任何一张不合格就整批拒绝（抛中文错误），此时不碰磁盘。
 */
export function parseImages(raw: unknown): ParsedImage[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error('images 格式不对：应为图片数组');
  if (raw.length > MAX_IMAGES) throw new Error(`一次最多附 ${MAX_IMAGES} 张图片，收到 ${raw.length} 张`);
  return raw.map((item, i) => {
    const n = i + 1;
    const url = typeof item === 'object' && item ? (item as { dataUrl?: unknown }).dataUrl : undefined;
    if (typeof url !== 'string') throw new Error(`第 ${n} 张图片格式不对：需要 dataUrl 字符串`);
    const comma = url.indexOf(',');
    const head = comma < 0 ? '' : url.slice(0, comma);
    const m = head.match(/^data:([\w/+.-]+);base64$/i);
    if (!m) throw new Error(`第 ${n} 张图片不是 base64 dataURL`);
    const declared = EXT_BY_DECLARED[m[1].toLowerCase()];
    if (!declared) throw new Error(`第 ${n} 张图片类型不受支持（只允许 PNG/JPEG/GIF/WebP）`);
    const b64len = url.length - comma - 1;
    if (Math.floor((b64len * 3) / 4) > MAX_IMAGE_BYTES + 3) throw new Error(`第 ${n} 张图片超过 ${MAX_IMAGE_BYTES / 1024 / 1024}MB 上限`);
    const data = Buffer.from(url.slice(comma + 1), 'base64');
    if (data.length > MAX_IMAGE_BYTES) throw new Error(`第 ${n} 张图片超过 ${MAX_IMAGE_BYTES / 1024 / 1024}MB 上限`);
    const real = sniff(data);
    if (!real) throw new Error(`第 ${n} 张文件内容不是 PNG/JPEG/GIF/WebP 图片（按文件头判断）`);
    if (real !== declared) throw new Error(`第 ${n} 张图片声明的类型与文件内容不符`);
    return { ext: real, data };
  });
}

export const attachmentsDir = (orderId: string) => join(ORDERS, orderId, 'attachments');

/** 服务端生成的文件名格式；读取接口只认这个格式 */
export const ATTACHMENT_NAME = /^img-\d{13}-[0-9a-f]{8}\.(png|jpg|gif|webp)$/;

/** 落盘（调用前图片必须已通过 parseImages），返回服务端生成的文件名清单 */
export function saveImages(orderId: string, images: ParsedImage[]): string[] {
  if (!images.length) return [];
  const dir = attachmentsDir(orderId);
  mkdirSync(dir, { recursive: true });
  return images.map((img) => {
    const name = `img-${Date.now()}-${randomBytes(4).toString('hex')}.${img.ext}`;
    writeFileSync(join(dir, name), img.data, { flag: 'wx' });
    return name;
  });
}

/** 只读取回：订单 id 与文件名都严格校验，resolve 后再做前缀检查。找不到/不合法返回 null */
export function readAttachment(orderId: string, name: string): { file: string; mime: string; data: Buffer } | null {
  if (!/^[\w-]+$/.test(orderId) || !ATTACHMENT_NAME.test(name)) return null;
  const dir = attachmentsDir(orderId);
  const file = resolve(dir, name);
  if (!file.startsWith(resolve(dir) + sep)) return null;
  if (!existsSync(file) || !statSync(file).isFile()) return null;
  // symlink 逃逸防线：真实路径也必须仍在 attachments 目录内
  if (!realpathSync(file).startsWith(realpathSync(dir) + sep)) return null;
  const ext = name.slice(name.lastIndexOf('.') + 1) as ParsedImage['ext'];
  return { file, mime: MIME_BY_EXT[ext], data: readFileSync(file) };
}

/** 本单全部附图的绝对路径（需求附图 + 各次回复附图），给厂长/工人的提示词用 */
export function imagePaths(o: { id: string; requirement_images?: string[]; events: { data?: unknown }[] }): string[] {
  const names = [...(o.requirement_images ?? [])];
  for (const e of o.events) {
    const imgs = (e.data as { images?: unknown } | undefined)?.images;
    if (Array.isArray(imgs)) names.push(...imgs.filter((x): x is string => typeof x === 'string'));
  }
  return [...new Set(names)].filter((n) => ATTACHMENT_NAME.test(n)).map((n) => join(attachmentsDir(o.id), n));
}

/** 提示词里的图片说明段；没有图片返回空串 */
export function imageNote(o: Parameters<typeof imagePaths>[0], who: 'manager' | 'worker'): string {
  const paths = imagePaths(o);
  if (!paths.length) return '';
  return [
    '## 签字人附的图片（只读，可用 Read 工具直接查看）',
    who === 'worker' ? '这些图片只用于理解需求/问题，不要修改、不要复制进仓库。' : '这些图片只用于理解需求/问题；不要写入、移动或提交它们。',
    ...paths.map((p) => `- ${p}`),
  ].join('\n');
}
