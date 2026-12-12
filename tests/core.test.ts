import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extract, passages, renderPage } from "../api/pdf.ts";
import { handbook, mixedOperationsPDF } from "./pdf.ts";
test("real PDF preserves pages, nearby table cells and renders its citation", async () => {
  const pdf = handbook(21);
  const pages = await extract(pdf, () => true);
  assert.equal(pages.length, 2);
  assert(pages[1].includes("21 days"));
  assert(passages(pages[1]).some((s) => /Evening meals\s+USD 45/.test(s.body)));
  const header = "Expense category        Reimbursement limit";
  const rows = Array.from(
    { length: 50 },
    (_, i) => `Expense category ${i + 1}        USD ${i + 10} per person`,
  );
  const table = passages([header, ...rows].join("\n"));
  assert(table.length > 1);
  assert(table.every((chunk) => chunk.body.startsWith(header + "\n")));
  assert(
    rows.every((row) =>
      table.some(({ body }) => body.split("\n").includes(row)),
    ),
  );
  assert.equal((await renderPage(pdf, 2)).subarray(1, 4).toString(), "PNG");
  await assert.rejects(extract(Buffer.from("bad"), () => true));
});
test("failure rolls back both library and searchable text; deletion cascades", async () => {
  const dir = mkdtempSync(join(tmpdir(), "folio-unit-"));
  process.env.DATA_DIR = dir;
  const { db, atomic } = await import("../api/db.ts");
  try {
    db.exec(
      "INSERT INTO accounts VALUES(1,'demo','demo'); INSERT INTO documents VALUES('a',1,'x',1,'ready',NULL,1,0,X'AA'); INSERT INTO passages VALUES(1,'a',1,'meal allowance')",
    );
    const hits = () =>
      db.prepare("SELECT rowid FROM search WHERE search MATCH 'meal'").all()
        .length;
    assert.throws(() =>
      atomic(() => {
        db.exec("DELETE FROM documents");
        throw Error("abort");
      }),
    );
    assert.equal(hits(), 1);
    db.exec("DELETE FROM documents");
    assert.equal(hits(), 0);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test("an image-only receipt becomes searchable using real OCR", async () => {
  const pdf = await (
    await import("node:fs/promises")
  ).readFile(new URL("./fixtures/warehouse-scan.pdf", import.meta.url));
  assert.match((await extract(pdf, () => true))[0], /42 days/i);
});

test("OCR reads a scan even with a selectable page footer", async () => {
  const pages = await extract(mixedOperationsPDF(), () => true);
  assert.match(pages[1], /42 days/i);
  assert.match(pages[1], /Page 2 of 3/);
  assert.match(pages[2], /FINAL-320/);
});
