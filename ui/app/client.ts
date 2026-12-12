import type { Reply } from "../../api/answer-contract";

export type Account = { email: string; demo: boolean; legacyDemo?: boolean };
export type Project = { id: string; name: string };
export type Doc = {
  project: string | null;
  id: string;
  name: string;
  version: number;
  pages: number;
  state: string;
  replacing: number;
  error?: string;
  processed?: number;
  total?: number;
};
export type Features = {
  demo: boolean;
  gemini: boolean;
  directUploads: boolean;
  maxBytes: number;
};
export type Source = {
  passageId?: number;
  doc: string;
  name: string;
  version: number;
  page: number;
  body: string;
  summary?: string;
};
export type Turn = { question: string; sources: Source[] } & Partial<Reply>;
export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch("/api/" + path, { cache: "no-store", ...init });
  if (!r.ok) throw Error((await r.json()).error || "Request failed.");
  return r.status === 204 ? (undefined as T) : r.json();
}
export const json = (body: unknown) => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

export async function uploadPDF(
  file: File,
  replace: string,
  project: string | null,
  direct: boolean,
) {
  if (direct) {
    const { id, url } = await api<{ id: string; url: string }>(
      "uploads",
      json({
        name: file.name,
        size: file.size,
        replace: replace || null,
        project,
      }),
    );
    const upload = await fetch(url, {
      method: "PUT",
      headers: {
        "Content-Type": "application/pdf",
        "Cache-Control": "max-age=0",
      },
      body: file,
    });
    if (!upload.ok)
      throw Error("Storage could not upload this PDF. Try again.");
    await api("uploads/" + id + "/complete", json({}));
    return;
  }
  const query = new URLSearchParams({ name: file.name });
  if (!replace && project) query.set("project", project);
  await api("docs" + (replace ? "/" + replace : "") + "?" + query, {
    method: "POST",
    headers: { "Content-Type": "application/pdf" },
    body: file,
  });
}
