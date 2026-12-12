import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import type { Express } from "express";
import { z } from "zod";
import { all, execute, one, transaction } from "./store.ts";
import { stageReplacement } from "./replacements.ts";
import { ownedProject } from "./projects.ts";
import { fail } from "./errors.ts";
import { maxFileBytes } from "./pdf.ts";

const bucket = "folio-pdfs";
let client: ReturnType<typeof createClient> | undefined;
export async function wakeIndexer() {
  await execute("SELECT public.folio_kick_indexer()").catch(() => {
    console.warn(JSON.stringify({ event: "index.wake_failed" }));
  });
}

function storage() {
  if (!client) {
    const origin =
      process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
    const key =
      process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!origin || !key) throw Error("Supabase Storage is not configured.");
    client = createClient(origin, key, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: {
        fetch: (input, init) =>
          fetch(input, { ...init, signal: AbortSignal.timeout(10_000) }),
      },
    });
  }
  return client.storage.from(bucket);
}

type Reservation = {
  id: string;
  owner: number;
  name: string;
  size: number;
  object_path: string;
  expires: string;
  document: string | null;
  target: string | null;
  project: string | null;
  version: number | null;
};
const uploadInput = z
  .object({
    name: z.string().trim().min(1).max(200),
    size: z.number().int().min(5).max(maxFileBytes),
    project: z.uuid().nullable().optional(),
    replace: z.uuid().nullable().optional(),
  })
  .refine((value) => !(value.project && value.replace));

export async function downloadPDF(path: string) {
  const { data, error } = await storage().download(path);
  if (error || !data || data.size > maxFileBytes)
    throw Error("Original PDF is unavailable.");
  return new Uint8Array(await data.arrayBuffer());
}

async function enqueueRemoval(path: string, tokenExpires: number) {
  await execute(
    "INSERT INTO storage_cleanup(path,available_at,expires) VALUES(?,?,?) ON CONFLICT (path) DO NOTHING",
    path,
    Date.now(),
    tokenExpires,
  );
}

export async function finalizeUpload(owner: number, id: string) {
  return transaction(owner, async () => {
    const upload = await one<Reservation>(
      "SELECT * FROM uploads WHERE owner=? AND id=?",
      owner,
      id,
    );
    if (!upload || Number(upload.expires) < Date.now())
      return { error: "This upload link expired. Choose the PDF again." };
    if (upload.document) return { id: upload.document };
    const object = await one<{ size: string; mime: string }>(
      "SELECT metadata->>'size' AS size,metadata->>'mimetype' AS mime FROM storage.objects WHERE bucket_id=? AND name=?",
      bucket,
      upload.object_path,
    );
    if (!object)
      return { error: "Storage has not finished receiving the PDF." };
    if (
      Number(object.size) !== upload.size ||
      object.mime !== "application/pdf"
    ) {
      await enqueueRemoval(upload.object_path, Number(upload.expires));
      await execute("DELETE FROM uploads WHERE id=?", id);
      return { error: "The uploaded file does not match the authorized PDF." };
    }

    const document = upload.target || upload.id;
    if (
      upload.target &&
      !(await one(
        `SELECT 1 FROM documents WHERE id=? AND owner=? AND version=?
        AND NOT EXISTS (SELECT 1 FROM pending_replacements WHERE target=? OR staged=?)`,
        document,
        owner,
        upload.version,
        document,
        document,
      ))
    ) {
      await enqueueRemoval(upload.object_path, Number(upload.expires));
      await execute("DELETE FROM uploads WHERE id=?", id);
      return {
        error:
          "The original PDF changed or is being replaced. Try again later.",
      };
    }
    await execute(
      `INSERT INTO documents(id,owner,name,version,state,updated,object_path,size,uploaded_expiry)
      VALUES(?,?,?,1,'queued',?,?,?,?)`,
      upload.id,
      owner,
      upload.name,
      Date.now(),
      upload.object_path,
      upload.size,
      upload.expires,
    );
    if (upload.target) await stageReplacement(upload.id, document, owner);
    else if (upload.project)
      await execute(
        "INSERT INTO project_documents VALUES(?,?)",
        document,
        upload.project,
      );
    await execute("INSERT INTO index_jobs(doc,version) VALUES(?,1)", upload.id);
    await execute("UPDATE uploads SET document=? WHERE id=?", document, id);
    return { id: document, queued: true };
  });
}

export function uploadRoutes(app: Express) {
  app.post("/api/uploads", async (req, res) => {
    const input = uploadInput.safeParse(req.body);
    if (!input.success)
      throw fail(400, "Choose a PDF under 10 MB with a valid filename.");
    const { name, size, project, replace } = input.data;
    const owner = Number(res.locals.owner);
    const id = randomUUID();
    const path = owner + "/" + id + ".pdf";
    await transaction(0, async () => {
      if (project) await ownedProject(owner, project);
      const target = replace
        ? await one<{ version: number }>(
            `SELECT version FROM documents d WHERE id=? AND owner=? AND NOT EXISTS (SELECT 1 FROM pending_replacements WHERE target=d.id OR staged=d.id)`,
            replace,
            owner,
          )
        : null;
      if (replace && !target) throw fail(404, "Original PDF unavailable.");
      const usage = await one<{ files: string; bytes: string }>(
        `SELECT count(*) AS files,coalesce(sum(size),0) AS bytes FROM (
          SELECT size FROM documents WHERE owner=? UNION ALL SELECT size FROM uploads WHERE owner=? AND document IS NULL
        ) AS workspace_files`,
        owner,
        owner,
      );
      const total = await one<{ bytes: string }>(
        `SELECT COALESCE(sum(size),0) AS bytes FROM (
          SELECT size FROM documents UNION ALL SELECT size FROM uploads WHERE document IS NULL
        ) AS allocated`,
      );
      if (
        (!replace && Number(usage?.files) >= 60) ||
        Number(usage?.bytes) + size > 70_000_000 ||
        Number(total?.bytes) + size > 700_000_000
      )
        throw fail(
          413,
          "PDF storage limit reached. Delete an unused PDF before uploading.",
        );
      await execute(
        `INSERT INTO uploads(id,owner,name,size,target,version,project,object_path,expires)
        VALUES(?,?,?,?,?,?,?,?,?)`,
        id,
        owner,
        name,
        size,
        replace || null,
        target?.version ?? null,
        project || null,
        path,
        Date.now() + 2 * 3600_000 + 60_000,
      );
    });
    const { data, error } = await storage().createSignedUploadUrl(path, {
      upsert: false,
    });
    if (!data || error) {
      await execute("DELETE FROM uploads WHERE id=? AND owner=?", id, owner);
      throw fail(503, "PDF upload is temporarily unavailable.");
    }
    res.status(201).json({ id, url: data.signedUrl });
  });

  app.post("/api/uploads/:id/complete", async (req, res) => {
    const result = await finalizeUpload(res.locals.owner, req.params.id);
    if (result.error) throw fail(409, result.error);
    if (result.queued) await wakeIndexer();
    res.status(202).json({ id: result.id });
  });
}

export async function reconcileUploads() {
  const pending = await all<{ owner: number; id: string }>(
    `SELECT u.owner,u.id FROM uploads u
    JOIN storage.objects o ON o.bucket_id=? AND o.name=u.object_path
    WHERE u.document IS NULL AND u.expires > ? ORDER BY u.expires LIMIT 4`,
    bucket,
    Date.now(),
  );
  for (const upload of pending) await finalizeUpload(upload.owner, upload.id);
}

export async function cleanStorage() {
  await transaction(0, async () => {
    const expired = await all<Reservation>(
      "DELETE FROM uploads WHERE expires<=? RETURNING *",
      Date.now(),
    );
    for (const upload of expired) {
      if (!upload.document) await enqueueRemoval(upload.object_path, 0);
    }
  });
  const objects = await all<{ path: string; expires: string }>(
    "SELECT path,expires FROM storage_cleanup WHERE available_at<=? ORDER BY available_at LIMIT 10",
    Date.now(),
  );
  if (!objects.length) return;
  const { error } = await storage().remove(
    objects.map((object) => object.path),
  );
  for (const object of objects) {
    if (error) {
      await execute(
        "UPDATE storage_cleanup SET available_at=? WHERE path=?",
        Date.now() + 60_000,
        object.path,
      );
      continue;
    }
    // A signed upload URL can be reused on an empty path until it expires.
    if (Number(object.expires) > Date.now())
      await execute(
        "UPDATE storage_cleanup SET available_at=? WHERE path=?",
        Number(object.expires),
        object.path,
      );
    else await execute("DELETE FROM storage_cleanup WHERE path=?", object.path);
  }
}
