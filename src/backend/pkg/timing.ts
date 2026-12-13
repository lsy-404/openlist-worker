const encoder = new TextEncoder()

/** 比较全部字节后才返回，避免按首个差异提前返回泄露密钥内容；只有长度会被泄露。 */
export function timingSafeEqual(a: string | Uint8Array, b: string | Uint8Array): boolean {
  if (typeof a === "string") a = encoder.encode(a)
  if (typeof b === "string") b = encoder.encode(b)
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i]
  return diff === 0
}
