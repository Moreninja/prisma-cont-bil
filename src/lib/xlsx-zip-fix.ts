/**
 * Normalizes ZIP local file headers in an XLSX ArrayBuffer using the authoritative
 * sizes from the ZIP Central Directory.
 *
 * Why: Some streaming XLSX exporters (e.g. Mercado Pago / Java / Go ZIP64 writers)
 * write bit 3 (data descriptor) with 64-bit descriptors or zeroed local header sizes.
 * SheetJS (`xlsx`) only reads 32-bit data descriptors and logs
 * `Bad uncompressed size: <N> != 0` (or throws) for every entry.
 *
 * Patching each local header with the Central Directory's `crc32`, `compressedSize`,
 * and `uncompressedSize` and clearing bit 3 lets SheetJS read the workbook cleanly
 * without modifying any worksheet data.
 */
export function normalizeXlsxZipBuffer(input: ArrayBuffer): Uint8Array {
  const bytes = new Uint8Array(input.slice(0));
  if (bytes.length < 22) return bytes;

  // Must start with ZIP local file header signature PK\x03\x04
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 0x03 || bytes[3] !== 0x04) {
    return bytes;
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // Locate End of Central Directory (PK\x05\x06) searching backwards from the end
  const minEocdPos = Math.max(0, bytes.length - 65557);
  let eocdPos = -1;
  for (let i = bytes.length - 22; i >= minEocdPos; i--) {
    if (
      bytes[i] === 0x50 &&
      bytes[i + 1] === 0x4b &&
      bytes[i + 2] === 0x05 &&
      bytes[i + 3] === 0x06
    ) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos === -1) return bytes;

  const entryCount = view.getUint16(eocdPos + 10, true);
  const cdOffset = view.getUint32(eocdPos + 16, true);
  if (cdOffset >= bytes.length) return bytes;

  let pos = cdOffset;
  for (let i = 0; i < entryCount; i++) {
    if (pos + 46 > bytes.length) break;
    // Verify Central Directory header signature PK\x01\x02
    if (
      bytes[pos] !== 0x50 ||
      bytes[pos + 1] !== 0x4b ||
      bytes[pos + 2] !== 0x01 ||
      bytes[pos + 3] !== 0x02
    ) {
      break;
    }

    const cdFlags = view.getUint16(pos + 8, true);
    const crc32 = view.getUint32(pos + 16, true);
    let csz = view.getUint32(pos + 20, true);
    let usz = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    let localOffset = view.getUint32(pos + 42, true);

    // Resolve ZIP64 extra field (0x0001) if any 32-bit field is 0xFFFFFFFF
    if (extraLen > 0 && (usz === 0xffffffff || csz === 0xffffffff || localOffset === 0xffffffff)) {
      let efPos = pos + 46 + nameLen;
      const efEnd = Math.min(bytes.length, efPos + extraLen);
      while (efPos + 4 <= efEnd) {
        const headerId = view.getUint16(efPos, true);
        const dataSize = view.getUint16(efPos + 2, true);
        efPos += 4;
        if (headerId === 0x0001 && efPos + dataSize <= efEnd) {
          let cursor = efPos;
          if (usz === 0xffffffff && cursor + 8 <= efPos + dataSize) {
            const lo = view.getUint32(cursor, true);
            const hi = view.getUint32(cursor + 4, true);
            usz = hi === 0 ? lo : 0xffffffff;
            cursor += 8;
          }
          if (csz === 0xffffffff && cursor + 8 <= efPos + dataSize) {
            const lo = view.getUint32(cursor, true);
            const hi = view.getUint32(cursor + 4, true);
            csz = hi === 0 ? lo : 0xffffffff;
            cursor += 8;
          }
          if (localOffset === 0xffffffff && cursor + 8 <= efPos + dataSize) {
            const lo = view.getUint32(cursor, true);
            const hi = view.getUint32(cursor + 4, true);
            localOffset = hi === 0 ? lo : 0xffffffff;
          }
          break;
        }
        efPos += dataSize;
      }
    }

    if (
      localOffset < 0xffffffff &&
      csz < 0xffffffff &&
      usz < 0xffffffff &&
      localOffset + 30 <= bytes.length &&
      bytes[localOffset] === 0x50 &&
      bytes[localOffset + 1] === 0x4b &&
      bytes[localOffset + 2] === 0x03 &&
      bytes[localOffset + 3] === 0x04
    ) {
      const localFlags = view.getUint16(localOffset + 6, true);
      const localCsz = view.getUint32(localOffset + 18, true);
      const localUsz = view.getUint32(localOffset + 22, true);

      if ((localFlags & 0x0008) !== 0 || localCsz !== csz || localUsz !== usz) {
        view.setUint16(localOffset + 6, localFlags & ~0x0008, true);
        view.setUint32(localOffset + 14, crc32, true);
        view.setUint32(localOffset + 18, csz, true);
        view.setUint32(localOffset + 22, usz, true);
        if ((cdFlags & 0x0008) !== 0) {
          view.setUint16(pos + 8, cdFlags & ~0x0008, true);
        }
      }
    }

    pos += 46 + nameLen + extraLen + commentLen;
  }

  return bytes;
}
