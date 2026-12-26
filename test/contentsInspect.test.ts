import { describe, expect, it } from "vitest";
import { emptyPageHasUnreadableContents } from "../src/contentsInspect.js";
import { byteAt, findName, parseRef, parseUint, skipWs, startsWith } from "../src/pdfBytes.js";
import { indexObjects, lastTrailerRoot, pageObjectIds, streamPayloadRange } from "../src/pdfObjects.js";
import { assemblePdf } from "./pdfFixtureBuilder.js";

function pagePdf(contents: string, extraObjects: { id: number; body: string }[] = []): Uint8Array {
  return assemblePdf(
    [
      { id: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
      { id: 2, body: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>" },
      { id: 3, body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> ${contents} >>` },
      ...extraObjects,
    ],
    1,
  );
}

describe("classic PDF byte helpers", () => {
  it("reads bounds, whitespace, integers and names without throwing", () => {
    const bytes = new TextEncoder().encode("  12 0 R /Contents");
    expect(byteAt(bytes, 99)).toBe(0);
    expect(skipWs(bytes, 0)).toBe(2);
    expect(parseUint(bytes, 2)?.value).toBe(12);
    expect(parseRef(bytes, 2)?.id).toBe(12);
    expect(startsWith(bytes, 9, "/Contents")).toBe(true);
    expect(findName(bytes, { start: 0, end: bytes.length }, "Contents")).toBe(18);
    expect(parseUint(new TextEncoder().encode("9999999999"), 0)).toBeUndefined();
    expect(parseRef(new TextEncoder().encode("12 0 X"), 0)).toBeUndefined();
  });
});

describe("empty-page Contents inspection", () => {
  it("treats a missing Contents key and an empty stream as readable blanks", () => {
    expect(emptyPageHasUnreadableContents(pagePdf(""), 1)).toBe(false);
    expect(emptyPageHasUnreadableContents(pagePdf("/Contents 4 0 R", [{ id: 4, body: "<< /Length 1 >>\nstream\n \nendstream" }]), 1)).toBe(false);
  });

  it("flags a non-empty stream, a missing target and a direct dictionary", () => {
    expect(emptyPageHasUnreadableContents(pagePdf("/Contents 4 0 R", [{ id: 4, body: "<< /Length 4 >>\nstream\nBT\nendstream" }]), 1)).toBe(true);
    expect(emptyPageHasUnreadableContents(pagePdf("/Contents 9 0 R"), 1)).toBe(true);
    expect(emptyPageHasUnreadableContents(pagePdf("/Contents << /Length 2 >>\nstream\nBT\nendstream"), 1)).toBe(true);
  });

  it("flags nested arrays, cycles, junk items and hop overflow", () => {
    expect(emptyPageHasUnreadableContents(pagePdf("/Contents [[4 0 R]]", [{ id: 4, body: "<< /Length 4 >>\nstream\nBT\nendstream" }]), 1)).toBe(true);
    expect(emptyPageHasUnreadableContents(pagePdf("/Contents 4 0 R", [{ id: 4, body: "5 0 R" }, { id: 5, body: "4 0 R" }]), 1)).toBe(true);
    expect(emptyPageHasUnreadableContents(pagePdf("/Contents [null]"), 1)).toBe(true);
    const hops: { id: number; body: string }[] = [];
    for (let id = 4; id <= 22; id += 1) {
      hops.push({ id, body: id === 22 ? "<< /Length 4 >>\nstream\nBT\nendstream" : `${String(id + 1)} 0 R` });
    }
    expect(emptyPageHasUnreadableContents(pagePdf("/Contents 4 0 R", hops), 1)).toBe(true);
  });

  it("returns false for unindexable bytes, a missing page and a broken page tree", () => {
    expect(emptyPageHasUnreadableContents(new TextEncoder().encode("%PDF-1.4\n"), 1)).toBe(false);
    expect(emptyPageHasUnreadableContents(pagePdf(""), 4)).toBe(false);
    const broken = assemblePdf(
      [
        { id: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
        { id: 2, body: "<< /Type /Pages /Kids [9 0 R] /Count 1 >>" },
      ],
      1,
    );
    expect(emptyPageHasUnreadableContents(broken, 1)).toBe(false);
  });

  it("indexes objects, trailer root, page ids and stream ranges", () => {
    const pdf = pagePdf("/Contents 4 0 R", [{ id: 4, body: "<< /Length 4 >>\nstream\nBT\nendstream" }]);
    const objects = indexObjects(pdf);
    expect(objects).toBeDefined();
    if (objects === undefined) return;
    expect(lastTrailerRoot(pdf)).toBe(1);
    expect(pageObjectIds(pdf, objects)).toEqual([3]);
    const span = objects.get(4);
    expect(span).toBeDefined();
    if (span === undefined) return;
    const range = streamPayloadRange(pdf, span);
    expect(range).toBeDefined();
    expect(streamPayloadRange(pdf, { start: 0, end: 4 })).toBeUndefined();
  });
});
