/**
 * Width × height of a base64 PNG `data:` URI, read from its IHDR header without
 * decoding the image (the first 24 bytes = the first 32 base64 chars). Returns null
 * for anything that isn't a base64 PNG data URI.
 *
 * AgentAvatar uses it to tell the square character PORTRAIT (pixel-office
 * /assets/characters/portrait/char_N.png) from the 112×96 sprite SHEET an older
 * server sends instead, before the image has loaded.
 */
export function pngSize(uri: string | undefined): { w: number; h: number } | null {
  const m = /^data:image\/png;base64,/.exec(uri ?? '')
  if (!m || !uri) return null
  let bin: string
  try {
    bin = atob(uri.slice(m[0].length, m[0].length + 32))
  } catch {
    return null
  }
  if (bin.length < 24 || bin.charCodeAt(1) !== 0x50 || bin.slice(12, 16) !== 'IHDR') return null
  const u32 = (o: number): number =>
    ((bin.charCodeAt(o) << 24) | (bin.charCodeAt(o + 1) << 16) | (bin.charCodeAt(o + 2) << 8) | bin.charCodeAt(o + 3)) >>> 0
  return { w: u32(16), h: u32(20) }
}
