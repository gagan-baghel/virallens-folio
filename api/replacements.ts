import { cloud, execute, one } from "./store.ts";
import { fail } from "./errors.ts";

// All operations here run inside the owner's transaction. A staged PDF uses the
// normal indexing pipeline but never becomes a selectable library document.
export async function stageReplacement(
  staged: string,
  target: string,
  owner: number,
) {
  const original = await one<{ version: number }>(
    `SELECT version FROM documents
    WHERE id=? AND owner=? AND NOT EXISTS (SELECT 1 FROM pending_replacements WHERE staged=?)`,
    target,
    owner,
    target,
  );
  if (!original) throw fail(404, "Original PDF unavailable.");
  if (
    !(await execute(
      "INSERT INTO pending_replacements(staged,target,version) VALUES(?,?,?) ON CONFLICT DO NOTHING",
      staged,
      target,
      original.version,
    ))
  )
    throw fail(409, "A replacement is already being indexed.");
  await execute(
    "UPDATE documents SET error=NULL WHERE id=? AND state='ready'",
    target,
  );
}

async function retireObject(id: string) {
  if (cloud)
    await execute(
      `INSERT INTO storage_cleanup(path,available_at,expires)
    SELECT object_path,?,uploaded_expiry FROM documents WHERE id=? ON CONFLICT(path) DO NOTHING`,
      Date.now(),
      id,
    );
}

export async function deleteDocument(owner: number, id: string) {
  const doc = await one<{ staged: string | null }>(
    `SELECT r.staged FROM documents d
    LEFT JOIN pending_replacements r ON r.target=d.id
    WHERE d.owner=? AND d.id=? AND NOT EXISTS(SELECT 1 FROM pending_replacements WHERE staged=d.id)`,
    owner,
    id,
  );
  if (!doc) return false;
  if (doc.staged) {
    await retireObject(doc.staged);
    await execute(
      "DELETE FROM documents WHERE id=? AND owner=?",
      doc.staged,
      owner,
    );
  }
  await retireObject(id);
  await execute("DELETE FROM documents WHERE id=? AND owner=?", id, owner);
  return true;
}

export async function finishReplacement(
  staged: string,
  pages: number,
  success: boolean,
) {
  const replacement = await one<{
    target: string;
    version: number;
    current_version: number;
  }>(
    `
    SELECT r.target,r.version,d.version AS current_version FROM pending_replacements r
    JOIN documents d ON d.id=r.target WHERE r.staged=?`,
    staged,
  );
  if (!replacement) return false;
  const { target, version, current_version } = replacement;
  if (!success || version !== current_version) {
    await retireObject(staged);
    await execute("DELETE FROM documents WHERE id=?", staged);
    await execute(
      "UPDATE documents SET error=? WHERE id=? AND version=? AND state='ready'",
      "Replacement failed. Original PDF kept.",
      target,
      version,
    );
    return true;
  }

  await retireObject(target);
  if (cloud) await execute("DELETE FROM index_jobs WHERE doc=?", target);
  await execute("DELETE FROM passages WHERE doc=?", target);
  await execute("UPDATE passages SET doc=? WHERE doc=?", target, staged);
  // Free the unique Storage path before assigning it to the existing document ID.
  if (cloud) {
    const file = await one<{
      name: string;
      object_path: string;
      size: number;
      uploaded_expiry: string;
    }>(
      "DELETE FROM documents WHERE id=? RETURNING name,object_path,size,uploaded_expiry",
      staged,
    );
    if (!file) throw Error("Staged PDF unavailable");
    await execute(
      `UPDATE documents SET name=?,object_path=?,size=?,uploaded_expiry=?,version=version+1,
      state='ready',pages=?,updated=?,error=NULL WHERE id=?`,
      file.name,
      file.object_path,
      file.size,
      file.uploaded_expiry,
      pages,
      Date.now(),
      target,
    );
  } else {
    await execute(
      `UPDATE documents SET (name,pdf)=(SELECT name,pdf FROM documents WHERE id=?),
      version=version+1,state='ready',pages=?,updated=?,error=NULL WHERE id=?`,
      staged,
      pages,
      Date.now(),
      target,
    );
    await execute("DELETE FROM documents WHERE id=?", staged);
  }
  return true;
}
