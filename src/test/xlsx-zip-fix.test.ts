import { describe, expect, it, vi } from "vitest";
import * as XLSX from "xlsx";
import { normalizeXlsxZipBuffer } from "@/lib/xlsx-zip-fix";

/**
 * Rewrites a standard SheetJS-generated XLSX ZIP to use ZIP64 Data Descriptors
 * (bit 3 set, zeroed local header sizes, 24-byte 0x08074b50 ZIP64 descriptor after each entry),
 * reproducing the exact structure produced by Mercado Pago's XLSX exporter.
 */
function convertToZip64DataDescriptorXlsx(src: Uint8Array): ArrayBuffer {
  const srcView = new DataView(src.buffer, src.byteOffset, src.byteLength);

  // Find EOCD
  let eocdPos = -1;
  for (let i = src.length - 22; i >= 0; i--) {
    if (src[i] === 0x50 && src[i + 1] === 0x4b && src[i + 2] === 0x05 && src[i + 3] === 0x06) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos === -1) throw new Error("Invalid test zip");

  const entryCount = srcView.getUint16(eocdPos + 10, true);
  const cdOffset = srcView.getUint32(eocdPos + 16, true);

  const localChunks: Uint8Array[] = [];
  const cdChunks: Uint8Array[] = [];
  let outOffset = 0;

  let pos = cdOffset;
  for (let i = 0; i < entryCount; i++) {
    const crc = srcView.getUint32(pos + 16, true);
    const csz = srcView.getUint32(pos + 20, true);
    const usz = srcView.getUint32(pos + 24, true);
    const nameLen = srcView.getUint16(pos + 28, true);
    const extraLen = srcView.getUint16(pos + 30, true);
    const commentLen = srcView.getUint16(pos + 32, true);
    const oldLocalOffset = srcView.getUint32(pos + 42, true);

    const localNameLen = srcView.getUint16(oldLocalOffset + 26, true);
    const localExtraLen = srcView.getUint16(oldLocalOffset + 28, true);
    const localHdrLen = 30 + localNameLen + localExtraLen;

    // Clone local header + compressed payload, set bit 3 & zero crc/csz/usz
    const localEntry = new Uint8Array(localHdrLen + csz + 24);
    localEntry.set(src.slice(oldLocalOffset, oldLocalOffset + localHdrLen + csz), 0);
    const lv = new DataView(localEntry.buffer);
    lv.setUint16(6, lv.getUint16(6, true) | 0x0008, true);
    lv.setUint32(14, 0, true);
    lv.setUint32(18, 0, true);
    lv.setUint32(22, 0, true);

    // Append 24-byte ZIP64 Data Descriptor (sig + crc32 + 8-byte csz + 8-byte usz)
    const ddPos = localHdrLen + csz;
    lv.setUint32(ddPos, 0x08074b50, true);
    lv.setUint32(ddPos + 4, crc, true);
    lv.setUint32(ddPos + 8, csz, true);
    lv.setUint32(ddPos + 12, 0, true); // high 32 bits of csz = 0
    lv.setUint32(ddPos + 16, usz, true);
    lv.setUint32(ddPos + 20, 0, true); // high 32 bits of usz = 0

    // Clone CD entry and point to new localOffset + set bit 3
    const cdLen = 46 + nameLen + extraLen + commentLen;
    const cdEntry = src.slice(pos, pos + cdLen);
    const cv = new DataView(cdEntry.buffer, cdEntry.byteOffset, cdEntry.byteLength);
    cv.setUint16(8, cv.getUint16(8, true) | 0x0008, true);
    cv.setUint32(42, outOffset, true);

    localChunks.push(localEntry);
    cdChunks.push(cdEntry);
    outOffset += localEntry.length;
    pos += cdLen;
  }

  const newCdOffset = outOffset;
  const newCdSize = cdChunks.reduce((sum, c) => sum + c.length, 0);
  const eocd = src.slice(eocdPos);
  const ev = new DataView(eocd.buffer, eocd.byteOffset, eocd.byteLength);
  ev.setUint32(12, newCdSize, true);
  ev.setUint32(16, newCdOffset, true);

  const totalLen = newCdOffset + newCdSize + eocd.length;
  const out = new Uint8Array(totalLen);
  let cursor = 0;
  for (const chunk of [...localChunks, ...cdChunks, eocd]) {
    out.set(chunk, cursor);
    cursor += chunk.length;
  }
  return out.buffer;
}

describe("normalizeXlsxZipBuffer", () => {
  it("prevents SheetJS Bad uncompressed size console errors on ZIP64 data-descriptor XLSX files", () => {
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([
      [
        "RELEASE_DATE",
        "TRANSACTION_TYPE",
        "REFERENCE_ID",
        "TRANSACTION_NET_AMOUNT",
        "PARTIAL_BALANCE",
      ],
      ["02-01-2026", "Transferência Pix", "1234567890", "250,00", "500,00"],
    ]);
    XLSX.utils.book_append_sheet(wb, ws, "Extrato");
    const standard = XLSX.write(wb, {
      type: "array",
      bookType: "xlsx",
      compression: true,
    }) as Uint8Array;
    const zip64Buf = convertToZip64DataDescriptorXlsx(new Uint8Array(standard));

    // Confirm raw buffer triggers SheetJS's "Bad uncompressed size: ... != 0" error
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    XLSX.read(zip64Buf, { type: "array" });
    expect(errSpy).toHaveBeenCalled();
    expect(String(errSpy.mock.calls[0]?.[0] ?? "")).toContain("Bad uncompressed size:");
    errSpy.mockClear();

    // Normalized buffer reads cleanly with ZERO console.error calls and identical sheet contents
    const normalized = normalizeXlsxZipBuffer(zip64Buf);
    const parsed = XLSX.read(normalized, { type: "array" });
    expect(errSpy).not.toHaveBeenCalled();
    errSpy.mockRestore();

    const sheet = parsed.Sheets[parsed.SheetNames[0]!]!;
    const rows = XLSX.utils.sheet_to_json<string[]>(sheet, { header: 1, raw: false, defval: "" });
    expect(rows).toHaveLength(2);
    expect(rows[1]?.[2]).toBe("1234567890");
    expect(rows[1]?.[3]).toBe("250,00");
  });
});
