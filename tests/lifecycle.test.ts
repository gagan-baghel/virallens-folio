import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fork } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { handbook } from "./pdf.ts";

test("worker resumes interrupted indexing and cannot publish a retired version", async () => {
  const dir = await mkdtemp(join(tmpdir(), "folio-worker-"));
  process.env.DATA_DIR = dir;
  const { db, atomic, pruneDemos } = await import("../api/db.ts");
  db.exec("INSERT INTO accounts VALUES(1,'reader','unused')");
  db.exec(`
    INSERT INTO accounts VALUES(2,'expired','x'),(3,'active','x');
    INSERT INTO demo_workspaces VALUES(2,1),(3,1);
    INSERT INTO sessions VALUES('active',3,100);
    INSERT INTO documents VALUES('temporary',2,'scan',1,'queued',NULL,0,0,X'00');
    INSERT INTO projects VALUES('p',2,'Temporary');
    INSERT INTO project_documents VALUES('temporary','p');`);
  pruneDemos(10);
  assert.deepEqual(
    db
      .prepare("SELECT id FROM accounts ORDER BY id")
      .all()
      .map((a) => a.id),
    [1, 3],
  );
  assert.equal(db.prepare("SELECT 1 FROM documents").get(), undefined);
  const scan = await readFile(
    new URL("./fixtures/warehouse-scan.pdf", import.meta.url),
  );
  db.prepare(
    "INSERT INTO documents VALUES('a',1,'source',1,'indexing',NULL,0,0,?)",
  ).run(scan);
  const worker = fork(new URL("../api/worker.ts", import.meta.url), [], {
    stdio: "ignore",
  });
  async function until(check: () => boolean) {
    for (let n = 0; n < 200; n++) {
      if (check()) return;
      await delay(50);
    }
    throw Error("Worker timed out");
  }
  try {
    await until(
      () => !!db.prepare("SELECT 1 FROM documents WHERE state='ready'").get(),
    );
    assert.match(
      String(
        db.prepare("SELECT group_concat(body,' ') AS body FROM passages").get()
          ?.body,
      ),
      /42 days/,
    );
    atomic(() => {
      db.exec(
        "DELETE FROM passages; UPDATE documents SET version=2,state='queued'",
      );
    });
    await until(
      () =>
        !!db.prepare("SELECT 1 FROM documents WHERE state='indexing'").get(),
    );
    db.prepare("UPDATE documents SET version=3,pdf=?,state='queued'").run(
      handbook(14),
    );
    await until(
      () =>
        !!db
          .prepare("SELECT 1 FROM documents WHERE state='ready' AND version=3")
          .get(),
    );
    assert.ok(
      db.prepare("SELECT 1 FROM passages WHERE body LIKE '%14 days%'").get(),
    );
    assert.equal(
      db.prepare("SELECT 1 FROM passages WHERE body LIKE '%42 days%'").get(),
      undefined,
    );
  } finally {
    const exited = once(worker, "exit");
    worker.kill();
    await exited;
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
