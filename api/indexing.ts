import { randomUUID, timingSafeEqual } from "node:crypto";
import type { Express } from "express";
import { all, execute, one, transaction } from "./store.ts";
import {
  cleanStorage,
  downloadPDF,
  reconcileUploads,
  wakeIndexer,
} from "./storage.ts";
import {
  requiresOCR,
  ocrWithText,
  openPDF,
  pageText,
  passages,
} from "./pdf.ts";
import { finishReplacement } from "./replacements.ts";
import { embeddings } from "./embeddings.ts";
import { fail } from "./errors.ts";

type Job = {
  doc: string;
  version: number;
  owner: number;
  object_path: string;
  size: number;
  next_page: number;
  heading_path: string;
  failures: number;
  lease: string;
};
type Chunk = {
  page: number;
  ordinal: number;
  body: string;
  heading: string;
  embedding: string | null;
};

async function claim() {
  return transaction(0, async () => {
    const now = Date.now();
    const running = await one<{ count: string }>(
      "SELECT count(*) AS count FROM index_jobs WHERE lease_until>?",
      now,
    );
    if (Number(running?.count) >= 2) return;
    const work = await one<Omit<Job, "lease"> & { interrupted: boolean }>(
      `SELECT j.doc,j.version,j.next_page,j.heading_path,j.failures,j.lease IS NOT NULL AS interrupted,d.owner,d.object_path,d.size
      FROM index_jobs j JOIN documents d ON d.id=j.doc AND d.version=j.version
      WHERE j.available_at<=? AND j.lease_until<=? ORDER BY j.available_at,d.updated LIMIT 1 FOR UPDATE OF j SKIP LOCKED`,
      now,
      now,
    );
    if (!work) return;
    const lease = randomUUID();
    const failures = work.failures + Number(work.interrupted);
    await execute(
      "UPDATE index_jobs SET lease=?,lease_until=?,failures=? WHERE doc=? AND version=?",
      lease,
      now + 110_000,
      failures,
      work.doc,
      work.version,
    );
    return { ...work, lease, failures };
  });
}

function stillClaimed(job: Job) {
  return one(
    `SELECT 1 FROM index_jobs j JOIN documents d ON d.id=j.doc AND d.version=j.version
    WHERE j.doc=? AND j.version=? AND j.lease=? AND d.owner=?`,
    job.doc,
    job.version,
    job.lease,
    job.owner,
  );
}

async function saveCheckpoint(
  job: Job,
  page: number,
  total: number,
  headingPath: string[],
  chunks: Chunk[],
  release: boolean,
) {
  return transaction(job.owner, async () => {
    if (!(await stillClaimed(job))) return false;
    if (chunks.length)
      await execute(
        `INSERT INTO passages(doc,page,ordinal,body,heading,embedding)
      SELECT ?,page,ordinal,body,heading,embedding::extensions.vector FROM jsonb_to_recordset(?::jsonb)
      AS input(page integer,ordinal integer,body text,heading text,embedding text)
      ON CONFLICT(doc,page,ordinal) DO NOTHING`,
        job.doc,
        JSON.stringify(chunks),
      );
    if (page <= total) {
      await execute(
        `UPDATE index_jobs SET next_page=?,total_pages=?,heading_path=?,failures=0,available_at=0,
          lease_until=CASE WHEN ?=1 THEN 0 ELSE lease_until END,
          lease=CASE WHEN ?=1 THEN NULL ELSE lease END
        WHERE doc=? AND version=?`,
        page,
        total,
        JSON.stringify(headingPath),
        release ? 1 : 0,
        release ? 1 : 0,
        job.doc,
        job.version,
      );
    } else {
      const hasText = await one(
        "SELECT 1 FROM passages WHERE doc=? LIMIT 1",
        job.doc,
      );
      if (await finishReplacement(job.doc, total, !!hasText)) return true;
      await execute(
        "UPDATE documents SET state=?,pages=?,error=? WHERE id=? AND version=?",
        hasText ? "ready" : "failed",
        total,
        hasText ? null : "No readable text found. Try a sharper scan.",
        job.doc,
        job.version,
      );
      await execute(
        "DELETE FROM index_jobs WHERE doc=? AND version=?",
        job.doc,
        job.version,
      );
    }
    return true;
  });
}

// pg_net waits 45s. Leave room for a slow page, checkpoint I/O and teardown.
const executionBudgetMs = 30_000;
const checkpointIntervalMs = 2_000;
const checkpointBufferBytes = 512_000;

async function indexPDF(job: Job, deadline: number) {
  const bytes = await downloadPDF(job.object_path);
  if (
    bytes.length !== job.size ||
    Buffer.from(bytes.subarray(0, 5)).toString() !== "%PDF-"
  )
    throw fail(422, "The uploaded file is not a valid PDF.");
  const pdf = await openPDF(bytes).catch((error) => {
    throw fail(422, error.message);
  });
  const headingPath: string[] = JSON.parse(job.heading_path);
  const chunks: Chunk[] = [];
  let page = job.next_page;
  let checkpoint = page;
  let checkpointAt = performance.now();
  let bufferedBytes = 0;
  let textPageMs = 1_000;
  let scanPageMs = 15_000;

  async function checkpointProgress(release: boolean) {
    const saved = await saveCheckpoint(
      job,
      page,
      pdf.numPages,
      headingPath,
      chunks,
      release,
    );
    if (saved) {
      job.failures = 0;
      checkpoint = page;
      checkpointAt = performance.now();
      bufferedBytes = 0;
      chunks.length = 0;
    }
    return saved;
  }

  try {
    while (page <= pdf.numPages) {
      const pageStarted = performance.now();
      // Always allow the first page of a claim so that OCR can resume at a fresh deadline.
      if (page > job.next_page && deadline - pageStarted < textPageMs) break;
      let text = await pageText(pdf, page);
      const needsOCR = await requiresOCR(pdf, page, text);
      let scanStarted = 0;
      if (needsOCR) {
        if (page > checkpoint && !(await checkpointProgress(false))) return;
        scanStarted = performance.now();
        if (page > job.next_page && deadline - scanStarted < scanPageMs) break;
        text = await ocrWithText(pdf, page, text);
      }
      const parts = passages(text, headingPath);
      if (parts.length > 30)
        throw fail(
          422,
          "A PDF page contains too much text. Split the document into smaller PDFs.",
        );
      const vectors = await embeddings(
        parts.map((part) =>
          part.heading ? part.heading + "\n" + part.body : part.body,
        ),
      );
      for (const [ordinal, part] of parts.entries()) {
        const embedding = vectors[ordinal]
          ? JSON.stringify(vectors[ordinal])
          : null;
        bufferedBytes +=
          Buffer.byteLength(part.body) +
          Buffer.byteLength(part.heading) +
          (embedding?.length ?? 0) +
          100;
        chunks.push({ ...part, page, ordinal, embedding });
      }
      page++;
      const finished = performance.now();
      if (needsOCR)
        scanPageMs = Math.max(scanPageMs, (finished - scanStarted) * 1.25);
      else textPageMs = Math.max(textPageMs, (finished - pageStarted) * 1.25);
      if (
        page <= pdf.numPages &&
        (needsOCR ||
          bufferedBytes >= checkpointBufferBytes ||
          finished - checkpointAt >= checkpointIntervalMs)
      ) {
        if (!(await checkpointProgress(false))) return;
      }
    }
    await checkpointProgress(true);
    return page - job.next_page;
  } finally {
    await pdf.loadingTask.destroy();
  }
}

async function failBatch(job: Job, error: unknown) {
  const permanent =
    error instanceof Error && "status" in error && error.status === 422;
  const failures = job.failures + 1;
  console.error(
    JSON.stringify({
      event: "index.batch_failed",
      permanent,
      attempt: failures,
    }),
  );
  await transaction(job.owner, async () => {
    if (!(await stillClaimed(job))) return;
    if (permanent || failures >= 4) {
      if (await finishReplacement(job.doc, 0, false)) return;
      await execute(
        "UPDATE documents SET state='failed',error=? WHERE id=? AND version=?",
        permanent && error instanceof Error
          ? error.message
          : "Indexing timed out or was interrupted. Select Retry to try again.",
        job.doc,
        job.version,
      );
      await execute(
        "DELETE FROM index_jobs WHERE doc=? AND version=?",
        job.doc,
        job.version,
      );
    } else {
      await execute(
        "UPDATE documents SET state='queued' WHERE id=? AND version=?",
        job.doc,
        job.version,
      );
      await execute(
        `UPDATE index_jobs SET failures=?,available_at=?,lease_until=0,lease=NULL
        WHERE doc=? AND version=?`,
        failures,
        Date.now() + 15_000 * 2 ** (failures - 1),
        job.doc,
        job.version,
      );
    }
  });
}
function authorized(value?: string) {
  const secret = process.env.FOLIO_INDEX_SECRET;
  if (!secret || !value) return false;
  const expected = Buffer.from("Bearer " + secret);
  const actual = Buffer.from(value);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
export function indexEndpoint(app: Express) {
  app.post("/api/internal/index", async (req, res) => {
    if (!authorized(req.get("authorization"))) throw fail(401, "Unauthorized.");
    await reconcileUploads();
    const job = await claim();
    if (job) {
      const start = performance.now();
      try {
        if (job.failures >= 4) throw Error("Repeated interruption");
        await execute(
          "UPDATE documents SET state='indexing' WHERE id=? AND version=?",
          job.doc,
          job.version,
        );
        const pages = await indexPDF(job, start + executionBudgetMs);
        console.info(
          JSON.stringify({
            event: "index.batch_saved",
            pages,
            elapsedMs: Math.round(performance.now() - start),
          }),
        );
      } catch (error) {
        await failBatch(job, error);
      }
      await wakeIndexer();
    }
    await cleanStorage();
    res.sendStatus(204);
  });
}

export function retryRoute(app: Express) {
  app.post("/api/docs/:id/retry", async (req, res) => {
    const owner = Number(res.locals.owner);
    await transaction(owner, async () => {
      const doc = await one<{ version: number }>(
        "SELECT version FROM documents WHERE id=? AND owner=? AND state='failed'",
        req.params.id,
        owner,
      );
      if (!doc) throw fail(409, "Only failed PDFs can be retried.");
      await execute("DELETE FROM passages WHERE doc=?", req.params.id);
      await execute(
        "UPDATE documents SET state='queued',error=NULL,pages=0 WHERE id=? AND owner=?",
        req.params.id,
        owner,
      );
      await execute(
        "INSERT INTO index_jobs(doc,version) VALUES(?,?)",
        req.params.id,
        doc.version,
      );
    });
    await wakeIndexer();
    res.sendStatus(202);
  });
}
