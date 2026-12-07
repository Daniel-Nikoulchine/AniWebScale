
let byteToF32Table = null;
export function ensureByteToF32() {
  if (!byteToF32Table) {
    const table = new Float32Array(256);
    for (let i = 0; i < 256; i += 1) table[i] = i / 255;
    byteToF32Table = table;
  }
  return byteToF32Table;
}

export const pixelsBegin = 'pixels-begin';
export const isLittleEndian = (() => {
  try {
    const probe = new ArrayBuffer(2);
    new DataView(probe).setUint16(0, 1, true);
    return new Uint16Array(probe)[0] === 1;
  } catch {
    return false;
  }
})();

export function packedRgbaView(bytes, length) {
  try {
    if (!isLittleEndian || bytes.byteOffset % 4 !== 0) return null;
    if (length === undefined) {
      if (bytes.byteLength % 4 !== 0) return null;
      length = bytes.byteLength >>> 2;
    }
    return new Uint32Array(bytes.buffer, bytes.byteOffset, length);
  } catch {
    return null;
  }
}

export function packRgbaWord(r, g, b) {
  return (r | (g << 8) | (b << 16) | 0xff000000) >>> 0;
}
export const pixelsEnd = 'pixels-end';
