import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

test("each selected PDF has its own retrieval budget for overviews and targeted questions", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "folio-scope-"));
  process.env.DATA_DIR = dir;
  const { db } = await import("../api/db.ts");
  const { answer } = await import("../api/answers.ts");
  try {
    db.exec(
      "INSERT INTO accounts VALUES(1,'reader','unused'),(2,'other','unused')",
    );
    const doc = db.prepare(
      "INSERT INTO documents VALUES(?,?,?,1,'ready',NULL,1,0,X'00')",
    );
    const passage = db.prepare(
      "INSERT INTO passages(doc,page,body) VALUES(?,1,?)",
    );
    for (const [id, owner] of [
      ["A", 1],
      ["B", 1],
      ["C", 1],
      ["D", 2],
    ]) {
      doc.run(id, owner, id);
      passage.run(id, "Refund deadline for policy " + id);
    }
    const network = t.mock.method(globalThis, "fetch", async () => {
      throw Error("Keyless retrieval must not call an LLM.");
    });
    for (const question of ["Refund deadline?", "Summarize both PDFs"]) {
      const { sources: hits } = await answer(1, question, ["A", "B"], "");
      assert.deepEqual(hits.map((h) => h.doc).sort(), ["A", "B"]);
    }
    const densePage = Array.from({ length: 60 }, (_, i) => `term${i}`).join(
      " ",
    );
    passage.run("A", densePage + "\nProjects\nBuilt invoice automation");
    passage.run("B", "Selected projects: map visualizer");
    for (const question of ["project", "projects?"]) {
      const { sources: projects } = await answer(
        1,
        question,
        ["A", "B", "C"],
        "",
      );
      assert.deepEqual(projects.map((h) => h.doc).sort(), ["A", "B"]);
      assert.equal(
        projects.find((h) => h.doc === "A")?.summary,
        "Projects\nBuilt invoice automation",
      );
    }
    assert.equal(network.mock.callCount(), 0);
    await assert.rejects(answer(1, "Refund?", ["A", "D"], ""));
    await assert.rejects(answer(1, "Refund?", [], ""));
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
