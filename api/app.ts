import express from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { authentication, demoEnabled } from "./auth.ts";
import { fail } from "./errors.ts";
import { all, cloud, execute, one, transaction } from "./store.ts";
import { projectRoutes, ownedProject } from "./projects.ts";
import { historyRoutes, prepareTurn, saveTurn } from "./history.ts";
import { answer, geminiAvailable } from "./answers.ts";
import { maxFileBytes, renderPage } from "./pdf.ts";
import { downloadPDF, uploadRoutes } from "./storage.ts";
import { deleteDocument, stageReplacement } from "./replacements.ts";
import { indexEndpoint, retryRoute } from "./indexing.ts";

const app = express();
app.disable("x-powered-by");
app.use((_req, res, next) => {
  const configured =
    process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const connect = cloud && configured ? " " + new URL(configured).origin : "";
  res.set({
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "SAMEORIGIN",
    "Content-Security-Policy":
      "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'" +
      connect +
      "; frame-ancestors 'self'; object-src 'none'; base-uri 'none'",
  });
  next();
});
app.use(
  "/api",
  (req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    if (
      req.method !== "GET" &&
      req.headers.origin &&
      URL.parse(req.headers.origin)?.host !== req.headers.host
    )
      throw fail(403, "Origin rejected.");
    next();
  },
  express.json({ limit: "16kb" }),
);

app.get("/api/health", async (_req, res) => {
  await one("SELECT 1");
  res.json({ status: "up" });
});
app.get("/api/options", async (_req, res) => {
  res.json({
    demo: demoEnabled,
    gemini: await geminiAvailable(),
    directUploads: cloud,
    maxBytes: cloud ? maxFileBytes : 25 * 1024 * 1024,
  });
});
if (cloud) indexEndpoint(app);
authentication(app);
historyRoutes(app);
projectRoutes(app);
if (cloud) {
  uploadRoutes(app);
  retryRoute(app);
}
app.get("/api/docs", async (_req, res) => {
  const progress = cloud
    ? ",coalesce(j.next_page-1,0) AS processed,coalesce(j.total_pages,0) AS total"
    : "";
  const jobs = cloud
    ? "LEFT JOIN index_jobs j ON j.doc=coalesce(r.staged,d.id) AND j.version=CASE WHEN r.staged IS NULL THEN d.version ELSE 1 END"
    : "";
  res.json(
    await all(
      `SELECT d.id,d.name,d.state,d.version,d.pages,d.error,m.project,CASE WHEN r.staged IS NULL THEN 0 ELSE 1 END AS replacing${progress}
    FROM documents d LEFT JOIN project_documents m ON m.doc=d.id LEFT JOIN pending_replacements r ON r.target=d.id ${jobs}
    WHERE d.owner=? AND NOT EXISTS(SELECT 1 FROM pending_replacements WHERE staged=d.id) ORDER BY d.updated DESC`,
      res.locals.owner,
    ),
  );
});

if (!cloud) {
  app.post(
    ["/api/docs", "/api/docs/:id"],
    express.raw({ type: "application/pdf", limit: "25mb" }),
    async (req, res) => {
      const pdf = req.body;
      if (!Buffer.isBuffer(pdf) || pdf.subarray(0, 5).toString() !== "%PDF-")
        throw fail(400, "Choose a PDF file.");
      const name = z.string().trim().min(1).max(200).safeParse(req.query.name);
      if (!name.success) throw fail(400, "Use a filename of 1–200 characters.");
      const target = req.query.project;
      const id =
        typeof req.params.id === "string" ? req.params.id : randomUUID();
      const owner = Number(res.locals.owner);
      await transaction(owner, async () => {
        if (target !== undefined) {
          if (typeof target !== "string" || !target || req.params.id)
            throw fail(400, "Invalid upload project.");
          await ownedProject(owner, target);
        }
        const usage = await one<{ n: number; bytes: number }>(
          "SELECT count(*) AS n,COALESCE(sum(length(pdf)),0) AS bytes FROM documents WHERE owner=? AND id<>?",
          owner,
          id,
        );
        if (
          Number(usage?.n) >= 60 ||
          Number(usage?.bytes) + pdf.length > 250_000_000
        )
          throw fail(413, "Workspace storage limit reached.");
        const staged = req.params.id ? randomUUID() : id;
        await execute(
          "INSERT INTO documents(id,owner,name,version,state,updated,pdf) VALUES(?,?,?,1,'queued',?,?)",
          staged,
          owner,
          name.data,
          Date.now(),
          pdf,
        );
        if (req.params.id) await stageReplacement(staged, id, owner);
        if (typeof target === "string")
          await execute(
            "INSERT INTO project_documents VALUES(?,?)",
            id,
            target,
          );
      });
      res.status(202).json({ id });
    },
  );
  app.post("/api/docs/:id/retry", async (req, res) => {
    const updated = await execute(
      "UPDATE documents SET state='queued',error=NULL WHERE id=? AND owner=? AND state='failed'",
      req.params.id,
      res.locals.owner,
    );
    if (!updated) throw fail(409, "Only failed PDFs can be retried.");
    res.sendStatus(202);
  });
}

app.delete("/api/docs/:id", async (req, res) => {
  const owner = Number(res.locals.owner);
  const deleted = await transaction(owner, () =>
    deleteDocument(owner, req.params.id),
  );
  if (!deleted) throw fail(404, "Source unavailable.");
  res.sendStatus(204);
});

const selection = z.string().min(1).max(100);
const askInput = z.object({
  question: z.string().trim().min(1).max(1200),
  scope: z.array(selection).max(60).default([]),
  project: selection.nullable().default(null),
  chatId: selection.nullable().default(null),
  provider: z.enum(["local", "gemini"]).default("local"),
});
const active = new Set<number>();
app.post("/api/ask", async (req, res) => {
  const input = askInput.safeParse(req.body);
  if (!input.success)
    throw fail(
      400,
      "Use a valid source selection and a question of up to 1,200 characters.",
    );
  const { question, scope, project, chatId, provider } = input.data;
  if (!scope.length && !project)
    throw fail(400, "Select one or more PDFs for this chat.");
  const owner = Number(res.locals.owner);
  const lease = randomUUID();
  if (cloud) {
    const now = Date.now();
    if (
      !(await execute(
        `INSERT INTO ask_leases(owner,lease,expires) VALUES(?,?,?)
      ON CONFLICT(owner) DO UPDATE SET lease=excluded.lease,expires=excluded.expires WHERE ask_leases.expires<=?`,
        owner,
        lease,
        now + 60_000,
        now,
      ))
    )
      throw fail(429, "Another question is running. Please try again.");
  } else {
    if (active.size >= 4 || active.has(owner))
      throw fail(429, "Another question is running. Please try again.");
    active.add(owner);
  }
  const controller = new AbortController();
  res.on("close", () => controller.abort());
  try {
    const { current, previous } = await prepareTurn(
      owner,
      chatId,
      scope,
      project,
    );
    const { sources, ...reply } = await answer(
      owner,
      question,
      current.map((file) => file.id),
      previous,
      controller.signal,
      provider,
    );
    if (controller.signal.aborted) return;
    const id = await saveTurn(
      owner,
      chatId,
      current,
      question,
      sources,
      scope,
      project,
      reply,
    );
    res.json({ chatId: id, sources, ...reply });
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally {
    if (cloud)
      await execute(
        "DELETE FROM ask_leases WHERE owner=? AND lease=?",
        owner,
        lease,
      ).catch(() => {});
    else active.delete(owner);
  }
});

let rendering = 0;
app.get("/api/docs/:id/:version/pages/:page", async (req, res) => {
  const page = Number(req.params.page);
  const version = Number(req.params.version);
  if (
    !Number.isInteger(page) ||
    page < 1 ||
    !Number.isInteger(version) ||
    version < 1
  )
    throw fail(404, "This source version is unavailable.");
  const asset = cloud ? "object_path" : "pdf";
  const doc = await one<{
    pages: number;
    pdf?: Uint8Array;
    object_path?: string;
  }>(
    `SELECT ${asset},pages FROM documents WHERE id=? AND version=? AND owner=? AND state='ready'`,
    req.params.id,
    version,
    res.locals.owner,
  );
  if (!doc || page > doc.pages)
    throw fail(404, "This source version is unavailable.");
  if (rendering >= 3) throw fail(429, "Page renderer is busy.");
  rendering++;
  try {
    const image = await renderPage(
      cloud ? await downloadPDF(doc.object_path!) : doc.pdf!,
      page,
      cloud,
    );
    if (
      !(await one(
        "SELECT 1 FROM documents WHERE id=? AND version=? AND owner=? AND state='ready'",
        req.params.id,
        version,
        res.locals.owner,
      ))
    )
      throw fail(404, "Source changed.");
    res.type(cloud ? "jpeg" : "png").send(image);
  } finally {
    rendering--;
  }
});
app.use("/api", (_req, res) =>
  res.status(404).json({ error: "Unknown endpoint." }),
);
if (!cloud) app.use(express.static("ui/out"));
app.use(((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = Number(err.status) || 500;
  if (status >= 500)
    console.error(
      JSON.stringify({
        event: "request.failed",
        method: req.method,
        status,
        code: err.code,
      }),
    );
  res.status(status).json({
    error: status === 500 ? "Something went wrong. Try again." : err.message,
  });
}) satisfies express.ErrorRequestHandler);
export default app;
