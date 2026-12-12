import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { passages } from "../api/pdf.ts";

test("nested headings survive page boundaries and long passages overlap within a section", () => {
  const path: string[] = [];
  const chunks = passages(
    "1 Policies\n\n1.2 Expenses\n\n" +
      "Keep the original receipt for each expense. ".repeat(100),
    path,
  );
  const long = chunks.filter((c) => c.body.includes("receipt"));
  assert(long.length >= 3);
  assert(
    long.every(
      (c) => c.heading === "1 Policies › 1.2 Expenses" && c.body.length <= 1400,
    ),
  );
  assert(long[1].body.includes(long[0].body.slice(-100)));
  assert.equal(
    passages("continued text from the next page.", path)[0].heading,
    long[0].heading,
  );
  assert.equal(passages("2 Equipment", path)[0].heading, "2 Equipment");
});

test("standalone, project and combined retrieval use only ready authorized files on every turn", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "folio-project-test-"));
  process.env.DATA_DIR = dir;
  const { db } = await import("../api/db.ts");
  const { resolveScope } = await import("../api/projects.ts");
  const { prepareTurn, saveTurn } = await import("../api/history.ts");
  const { answer } = await import("../api/answers.ts");
  try {
    db.exec(
      "INSERT INTO accounts VALUES(1,'reader','x'),(2,'other','x'); INSERT INTO projects VALUES('proj',1,'Work'),('foreign',2,'Private')",
    );
    const doc = db.prepare(
      "INSERT INTO documents VALUES(?,?,?,1,?,NULL,1,0,X'00')",
    );
    const insert = db.prepare(
      "INSERT INTO passages(doc,page,body) VALUES(?,7,?)",
    );
    for (const [id, state, folder] of [
      ["one", "ready", "proj"],
      ["two", "ready", "proj"],
      ["later", "queued", "proj"],
      ["bad", "failed", "proj"],
      ["extra", "ready", ""],
      ["outside", "ready", ""],
      ["private", "ready", "foreign"],
    ]) {
      doc.run(id, id === "private" ? 2 : 1, id + ".pdf", state);
      if (folder)
        db.prepare("INSERT INTO project_documents VALUES(?,?)").run(id, folder);
      if (state === "ready") {
        const row = insert.run(id, "Deadline policy " + id);
        db.prepare(
          "UPDATE chunk_meta SET heading_path='Travel › Expenses' WHERE passage=?",
        ).run(row.lastInsertRowid);
      }
    }
    const network = t.mock.method(globalThis, "fetch", async () => {
      throw Error("Keyless retrieval must not call an LLM.");
    });
    const cases: [string[], string | null, string[]][] = [
      [["extra"], null, ["extra"]],
      [[], "proj", ["one", "two"]],
      [["one", "extra", "extra"], "proj", ["one", "two", "extra"]],
    ];
    for (const [extra, project, expected] of cases) {
      const scope = await resolveScope(1, extra, project);
      const { sources: hits } = await answer(
        1,
        "Deadline?",
        scope.map((f) => f.id),
        "",
      );
      assert.deepEqual(hits.map((h) => h.doc).sort(), [...expected].sort());
      assert(hits.every((h) => h.page === 7));
    }
    assert.equal(network.mock.callCount(), 0);
    const snap = await resolveScope(1, ["extra"], "proj");
    const chat = await saveTurn(
      1,
      null,
      snap,
      "Deadline?",
      [],
      ["extra"],
      "proj",
    );
    db.exec("UPDATE documents SET state='ready' WHERE id='later'");
    assert.deepEqual(
      (await prepareTurn(1, chat, ["extra"], "proj")).current.map((f) => f.id),
      ["extra", "later", "one", "two"],
    );
    await assert.rejects(() => prepareTurn(1, chat, ["outside"], null));
    await assert.rejects(() => resolveScope(1, [], "foreign"));
    await assert.rejects(() => resolveScope(1, ["private"], "proj"));
    const unrelated = await saveTurn(
      1,
      null,
      await resolveScope(1, ["outside"], null),
      "Other?",
      [],
      ["outside"],
      null,
    );
    db.exec("UPDATE documents SET version=2 WHERE id='one'");
    assert(!db.prepare("SELECT 1 FROM chats WHERE id=?").get(chat));
    assert(db.prepare("SELECT 1 FROM chats WHERE id=?").get(unrelated));
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
