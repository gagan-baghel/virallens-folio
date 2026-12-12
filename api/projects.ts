import { randomUUID } from "node:crypto";
import type { Express } from "express";
import { z } from "zod";
import { all, cloud, execute, idSet, one, transaction } from "./store.ts";
import { fail } from "./errors.ts";

export async function ownedProject(owner: number, id: string) {
  if (!(await one("SELECT 1 FROM projects WHERE owner=? AND id=?", owner, id)))
    throw fail(404, "Project unavailable.");
}
export function projectRoutes(app: Express) {
  app.get("/api/projects", async (_req, res) =>
    res.json(
      await all(
        "SELECT id,name FROM projects WHERE owner=? ORDER BY name",
        res.locals.owner,
      ),
    ),
  );
  app.delete("/api/projects/:id", async (req, res) => {
    const owner = Number(res.locals.owner);
    const id = req.params.id;
    await transaction(owner, async () => {
      await ownedProject(owner, id);
      // History falls back to the exact chat_files snapshot without a folder selector.
      await execute("DELETE FROM chat_selectors WHERE project=?", id);
      await execute("DELETE FROM project_documents WHERE project=?", id);
      if (cloud)
        await execute(
          "UPDATE uploads SET project=NULL WHERE project=? AND owner=?",
          id,
          owner,
        );
      await execute("DELETE FROM projects WHERE id=? AND owner=?", id, owner);
    });
    res.sendStatus(204);
  });
  app.post("/api/projects", async (req, res) => {
    const name = z.string().trim().min(1).max(100).safeParse(req.body?.name);
    if (!name.success)
      throw fail(400, "Enter a project name of 1–100 characters.");
    const id = randomUUID();
    if (
      !(await execute(
        "INSERT INTO projects VALUES(?,?,?) ON CONFLICT DO NOTHING",
        id,
        res.locals.owner,
        name.data,
      ))
    )
      throw fail(409, "A project with that name already exists.");
    res.status(201).json({ id, name: name.data });
  });
}
export type ChatFile = { id: string; version: number };
export async function resolveScope(
  owner: number,
  selection: string[],
  project: string | null,
): Promise<ChatFile[]> {
  const ids = [...new Set(selection)];
  if (project) await ownedProject(owner, project);
  const individual = await all<ChatFile>(
    `SELECT id,version FROM documents WHERE owner=? AND state='ready' AND id IN (${idSet})`,
    owner,
    JSON.stringify(ids),
  );
  if (individual.length !== ids.length)
    throw fail(409, "A selected PDF is unavailable. Review your selection.");
  const members = project
    ? await all<ChatFile>(
        "SELECT d.id,d.version FROM project_documents m JOIN documents d ON d.id=m.doc WHERE m.project=? AND d.owner=? AND d.state='ready'",
        project,
        owner,
      )
    : [];
  const union = [
    ...new Map([...individual, ...members].map((f) => [f.id, f])).values(),
  ].sort((a, b) => a.id.localeCompare(b.id));
  if (!union.length) throw fail(409, "The selection contains no ready PDFs.");
  return union;
}
