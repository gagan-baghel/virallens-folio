import { finishReplacement } from "./replacements.ts";
import { transaction } from "./store.ts";
import { db, pruneDemos } from "./db.ts";
import { extract, passages } from "./pdf.ts";

async function indexNext() {
  const job = db
    .prepare(
      "SELECT id,owner,version,pdf FROM documents WHERE state='queued' ORDER BY updated LIMIT 1",
    )
    .get();
  if (!job) return false;
  const current = () =>
    !!db
      .prepare("SELECT 1 FROM documents WHERE id=? AND version=?")
      .get(job.id, job.version);
  db.prepare(
    "UPDATE documents SET state='indexing' WHERE id=? AND version=?",
  ).run(job.id, job.version);
  try {
    const pages = await extract(job.pdf as Uint8Array, current);
    await transaction(Number(job.owner), async () => {
      if (!current()) return;
      const insert = db.prepare(
        "INSERT INTO passages(doc,page,body) VALUES(?,?,?)",
      );
      const path: string[] = [];
      const metadata = db.prepare(
        "UPDATE chunk_meta SET heading_path=? WHERE passage=?",
      );
      pages.forEach((page, i) => {
        for (const chunk of passages(page, path)) {
          const id = insert.run(job.id, i + 1, chunk.body).lastInsertRowid;
          metadata.run(chunk.heading, id);
        }
      });
      if (await finishReplacement(String(job.id), pages.length, true)) return;
      db.prepare("UPDATE documents SET state='ready',pages=? WHERE id=?").run(
        pages.length,
        job.id,
      );
    });
  } catch (e) {
    await transaction(Number(job.owner), async () => {
      if (!current() || (await finishReplacement(String(job.id), 0, false)))
        return;
      db.prepare(
        "UPDATE documents SET state='failed',error=? WHERE id=? AND version=?",
      ).run(
        e instanceof Error ? e.message : "Indexing failed",
        job.id,
        job.version,
      );
    });
  }
  return true;
}
db.prepare("UPDATE documents SET state='queued' WHERE state='indexing'").run();
pruneDemos();
setInterval(pruneDemos, 3600_000).unref();
while (true) {
  if (!(await indexNext()))
    await new Promise((resolve) => setTimeout(resolve, 450));
}
