/**
 * 紧凑 64-bit 双 FNV-1a 内容指纹（长度 + 双独立哈希 + 首尾采样），
 * 用 ~36 字节替代数百 KB 的整段源码/补丁作为缓存键，避免大字符串常驻内存。
 */
export function contentFingerprint(text: string): string {
  const len = text.length;
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ (code + (i & 0xff)), 0x85ebca6b);
  }
  const head = len > 0 ? text.charCodeAt(0) : 0;
  const mid = len > 1 ? text.charCodeAt(len >>> 1) : 0;
  const tail = len > 0 ? text.charCodeAt(len - 1) : 0;
  return `${len}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}:${head.toString(36)}:${mid.toString(36)}:${tail.toString(36)}`;
}
