import { describe, expect, it } from "vitest";
import { decodeTextFile } from "./manualImport";

describe("decodeTextFile", () => {
  it("reads UTF-8 with or without a BOM, UTF-16 and GB18030", async () => {
    const utf8 = new TextEncoder().encode("答案：A");
    expect(await decodeTextFile(new Blob([utf8]))).toBe("答案：A");
    expect(await decodeTextFile(new Blob([new Uint8Array([0xef, 0xbb, 0xbf]), utf8]))).toBe("答案：A");
    const utf16 = new Uint8Array([0xff, 0xfe, 0x54, 0x7b, 0x48, 0x68]); // 「答案」
    expect(await decodeTextFile(new Blob([utf16]))).toBe("答案");
    const gbk = new Uint8Array([0xb4, 0xf0, 0xb0, 0xb8]); // GB18030 的「答案」
    expect(await decodeTextFile(new Blob([gbk]))).toBe("答案");
  });
});
