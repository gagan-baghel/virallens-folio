import { useEffect, useRef, useState } from "react";
import SaveDemo from "./save-demo";
import Brand from "./brand";
import SourcePicker from "./source-picker";
import {
  api,
  json,
  uploadPDF,
  type Account,
  type Doc,
  type Project,
  type Source,
  type Turn,
} from "./client";
const fallbackMessages = {
  "missing-key": "No Gemini key is configured.",
  "invalid-key": "Gemini rejected the API key.",
  "model-unavailable": "The configured Gemini model is unavailable.",
  "rate-limit": "Gemini’s rate limit was reached.",
  timeout: "Gemini did not respond in time.",
  "upstream-error": "Gemini returned an error.",
  unverified: "Gemini’s response could not be verified against its citations.",
};

type ChatEntry = { id: string; title: string; updated: number };
type SavedChat = ChatEntry & {
  scope: string[];
  project: string | null;
  turns: Turn[];
};
function TrashIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24">
      <path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5m4-5v5" />
    </svg>
  );
}
function processing(d: Doc) {
  return !!d.replacing || d.state === "queued" || d.state === "indexing";
}
export default function Desk({
  demo,
  onSave,
  email,
  leave,
  geminiAvailable,
  directUploads,
  maxBytes,
}: {
  email: string;
  demo: boolean;
  onSave: (account: Account) => void;
  leave: () => void;
  geminiAvailable: boolean;
  directUploads: boolean;
  maxBytes: number;
}) {
  const [docs, setDocs] = useState<Doc[]>([]),
    [projects, setProjects] = useState<Project[]>([]),
    [project, setProject] = useState<string | null>(null),
    [openProject, setOpenProject] = useState<string | null>(null),
    [projectName, setProjectName] = useState(""),
    [libraryQuery, setLibraryQuery] = useState(""),
    [libraryOpen, setLibraryOpen] = useState(true),
    [scope, setScope] = useState<string[]>([]),
    [chats, setChats] = useState<ChatEntry[]>([]),
    [historyOpen, setHistoryOpen] = useState(false),
    [chatId, setChatId] = useState<string | null>(null),
    [turns, setTurns] = useState<Turn[]>([]),
    [q, setQ] = useState(""),
    [useGemini, setUseGemini] = useState(false),
    [providerUnavailable, setProviderUnavailable] = useState(false),
    [error, setError] = useState(""),
    [pendingQuestion, setPendingQuestion] = useState<string | null>(null),
    [uploading, setUploading] = useState(false),
    [previewCollapsed, setPreviewCollapsed] = useState(false),
    [source, setSource] = useState<Source | null>(null);
  const file = useRef<HTMLInputElement>(null),
    uploadTarget = useRef<{ replace: string; project: string | null }>({
      replace: "",
      project: null,
    }),
    selection = useRef<string[]>([]),
    activeChat = useRef<string | null>(null),
    restored = useRef(false),
    lastDocs = useRef<Doc[]>([]),
    pending = useRef<AbortController | null>(null),
    epoch = useRef(0),
    refreshId = useRef(0),
    selectedFolder = useRef<string | null>(null),
    dialog = useRef<HTMLDialogElement>(null),
    bottom = useRef<HTMLDivElement>(null);
  const storageKey = "folio.active." + email;
  const asking = pendingQuestion !== null;
  const geminiUsable = geminiAvailable && !providerUnavailable;
  function remember(id: string | null) {
    activeChat.current = id;
    setChatId(id);
    if (id) sessionStorage.setItem(storageKey, id);
    else sessionStorage.removeItem(storageKey);
  }
  function selectFolder(id: string | null) {
    selectedFolder.current = id;
    setProject(id);
  }
  async function openChat(id: string, keepDraft = false) {
    reset(keepDraft);
    selectFolder(null);
    choose([]);
    remember(null);
    const ticket = epoch.current;
    try {
      const saved = await api<SavedChat>("chats/" + id);
      if (ticket !== epoch.current) return;
      selectFolder(saved.project);
      choose(saved.scope);
      setTurns(saved.turns);
      remember(saved.id);
    } catch (e) {
      if (ticket === epoch.current) setError((e as Error).message);
    }
  }
  function reset(keepDraft = false) {
    epoch.current++;
    pending.current?.abort();
    pending.current = null;
    setPendingQuestion(null);
    setError("");
    if (!keepDraft) setQ("");
    else if (pendingQuestion !== null) setQ(pendingQuestion);
    setTurns([]);
    setSource(null);
  }
  async function refresh(progressOnly = false) {
    const ticket = epoch.current,
      request = ++refreshId.current,
      startedWith = activeChat.current;
    const list = await api<Doc[]>("docs");
    if (request !== refreshId.current) return;
    // During indexing only the progress counters usually change.
    if (
      progressOnly &&
      list.some(processing) &&
      list.length === lastDocs.current.length &&
      list.every((d, i) => {
        const old = lastDocs.current[i];
        return (
          d.id === old.id &&
          d.version === old.version &&
          d.state === old.state &&
          d.project === old.project &&
          d.replacing === old.replacing
        );
      })
    ) {
      lastDocs.current = list;
      setDocs(list);
      return;
    }
    const [history, folders] = await Promise.all([
      api<ChatEntry[]>("chats"),
      api<Project[]>("projects"),
    ]);
    if (request !== refreshId.current) return;
    setChats(history);
    setProjects(folders);
    setOpenProject((current) =>
      folders.some((f) => f.id === current) ? current : null,
    );
    const removed =
      selectedFolder.current &&
      !folders.some((f) => f.id === selectedFolder.current);
    const previousDocs = lastDocs.current;
    lastDocs.current = list;
    setDocs(list);
    if (ticket !== epoch.current) return;
    if (removed) {
      if (startedWith && history.some((c) => c.id === startedWith)) {
        await openChat(startedWith, true);
      } else {
        const moved = previousDocs
          .filter((d) => d.project === selectedFolder.current)
          .map((d) => d.id);
        changeSources(
          list
            .filter(
              (d) =>
                d.state === "ready" &&
                (moved.includes(d.id) || selection.current.includes(d.id)),
            )
            .map((d) => d.id),
          null,
        );
      }
      return;
    }

    const valid = selection.current.filter((id) =>
      list.some(
        (d) =>
          d.id === id &&
          d.state === "ready" &&
          previousDocs.find((old) => old.id === id)?.version === d.version,
      ),
    );
    const changed = valid.length !== selection.current.length;
    if (
      changed ||
      (startedWith &&
        startedWith === activeChat.current &&
        !history.some((c) => c.id === startedWith))
    ) {
      reset();
      remember(null);
      choose(changed ? valid : []);
    }
    if (!restored.current) {
      restored.current = true;
      const stored = sessionStorage.getItem(storageKey);
      if (stored && history.some((c) => c.id === stored))
        await openChat(stored);
    }
  }
  function choose(ids: string[]) {
    selection.current = ids;
    setScope(ids);
  }
  function changeSources(ids: string[], folder: string | null) {
    reset(true);
    remember(null);
    choose(
      folder
        ? ids.filter(
            (id) => !docs.some((d) => d.id === id && d.project === folder),
          )
        : ids,
    );
    selectFolder(folder);
  }
  function newChat() {
    selectFolder(null);
    restored.current = true;
    reset();
    remember(null);
    choose([]);
  }
  const indexing = docs.some(processing);
  useEffect(() => {
    void refresh().catch((e) => setError((e as Error).message));
    return () => {
      ++refreshId.current;
      epoch.current++;
      pending.current?.abort();
    };
  }, []);
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    function schedule() {
      clearTimeout(timer);
      if (alive && !document.hidden)
        timer = setTimeout(() => void poll(indexing), indexing ? 2200 : 15000);
    }
    async function poll(progressOnly = false) {
      clearTimeout(timer);
      if (document.hidden) return;
      try {
        await refresh(progressOnly);
      } catch (e) {
        if (alive) setError((e as Error).message);
      } finally {
        schedule();
      }
    }
    const resume = () => void poll();
    document.addEventListener("visibilitychange", resume);
    schedule();
    return () => {
      alive = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [indexing]);
  const previewOpen = source !== null && !previewCollapsed;
  function openPreview(selected: Source) {
    setSource(selected);
    setPreviewCollapsed(false);
  }
  useEffect(() => {
    const panel = dialog.current;
    if (!panel) return;
    if (!previewOpen) {
      panel.close();
      return;
    }
    const wide = window.matchMedia("(min-width: 1120px)");
    function place() {
      if (!panel) return;
      if (panel.open) panel.close();
      if (wide.matches) panel.show();
      else panel.showModal();
    }
    place();
    wide.addEventListener("change", place);
    return () => wide.removeEventListener("change", place);
  }, [previewOpen]);
  useEffect(() => {
    bottom.current?.scrollIntoView({ block: "nearest" });
  }, [turns, asking]);
  function pick(id = "", folder: string | null = null) {
    uploadTarget.current = { replace: id, project: folder };
    if (folder) setOpenProject(folder);
    if (file.current) {
      file.current.multiple = !id;
      file.current.click();
    }
  }
  function renderPDF(d: Doc) {
    const included =
      project !== null && d.project === project && d.state === "ready";
    return (
      <article className="doc" key={d.id}>
        <label className="pdf-face" title={d.name}>
          <input
            type="checkbox"
            aria-label={"Select " + d.name}
            disabled={d.state !== "ready" || included}
            checked={included || scope.includes(d.id)}
            onChange={(e) =>
              changeSources(
                e.target.checked
                  ? [...scope, d.id]
                  : scope.filter((id) => id !== d.id),
                project,
              )
            }
          />
          <span className="pdf-icon" aria-hidden="true">
            PDF
          </span>
          <span className="file-details">
            <span className="file-name">{d.name}</span>
            <span className="status">
              {d.replacing
                ? "Indexing replacement…"
                : d.state === "ready"
                  ? d.pages + (d.pages === 1 ? " page" : " pages") + " · Ready"
                  : d.state === "failed"
                    ? d.error
                    : d.state === "queued"
                      ? "Queued for indexing"
                      : d.total
                        ? "Processing " +
                          (d.processed || 0) +
                          " of " +
                          d.total +
                          " pages"
                        : "Processing PDF…"}
            </span>
            {d.state === "ready" && d.error && (
              <small className="replacement-error" role="alert">
                {d.error}
              </small>
            )}
            {d.version > 1 && <small>PDF · V{d.version}</small>}
          </span>
        </label>
        <div className="actions">
          {d.state === "failed" && (
            <button
              onClick={async () => {
                try {
                  await api("docs/" + d.id + "/retry", json({}));
                  await refresh();
                } catch (e) {
                  setError((e as Error).message);
                }
              }}
            >
              Retry
            </button>
          )}
          {d.state === "ready" && (
            <button
              className="icon-button"
              aria-label="Preview"
              title="Preview PDF"
              onClick={() =>
                openPreview({
                  doc: d.id,
                  name: d.name,
                  version: d.version,
                  page: 1,
                  body: "",
                })
              }
            >
              <svg aria-hidden="true" viewBox="0 0 24 24">
                <path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12Z" />
                <circle cx="12" cy="12" r="2.5" />
              </svg>
            </button>
          )}
          <button
            className="icon-button"
            aria-label="Replace"
            title="Replace PDF"
            disabled={uploading || !!d.replacing}
            onClick={() => pick(d.id)}
          >
            <svg aria-hidden="true" viewBox="0 0 24 24">
              <path d="M4 8h15m-4-4 4 4-4 4m5 4H5m4-4-4 4 4 4" />
            </svg>
          </button>
          <button
            className="icon-button delete-file"
            aria-label="Delete"
            title="Delete PDF"
            onClick={async () => {
              if (!confirm("Delete " + d.name + " and its indexed passages?"))
                return;
              try {
                await api("docs/" + d.id, { method: "DELETE" });
                await refresh();
              } catch (e) {
                setError((e as Error).message);
              }
            }}
          >
            <TrashIcon />
          </button>
        </div>
        {processing(d) && !!d.total && (
          <progress
            aria-label={"Indexing progress for " + d.name}
            value={d.processed || 0}
            max={d.total}
          />
        )}
      </article>
    );
  }
  const search = libraryQuery.trim().toLowerCase();
  const matches = (name: string) => name.toLowerCase().includes(search);
  const libraryProjects = projects.filter(
    (p) =>
      matches(p.name) ||
      docs.some((d) => d.project === p.id && matches(d.name)),
  );
  const openedFolder = libraryProjects.find((p) => p.id === openProject);
  const folderPDFs = openedFolder
    ? docs.filter(
        (d) =>
          d.project === openedFolder.id &&
          (matches(openedFolder.name) || matches(d.name)),
      )
    : [];
  const standalone = docs.filter((d) => !d.project && matches(d.name));
  const selectedDocs = docs.filter((d) => scope.includes(d.id));
  const ready =
    (scope.length > 0 ||
      (!!project &&
        docs.some((d) => d.project === project && d.state === "ready"))) &&
    selectedDocs.length === scope.length &&
    selectedDocs.every((d) => d.state === "ready");
  const account = demo ? "Demo workspace" : email;
  return (
    <div className="shell">
      <header>
        <Brand />
        <div className="ai-control">
          <button
            type="button"
            role="switch"
            aria-label="Gemini AI"
            aria-checked={useGemini && geminiUsable}
            disabled={!geminiUsable || asking}
            onClick={() => setUseGemini(!useGemini)}
          >
            <span aria-hidden="true" className="switch-track" />
            AI {geminiUsable ? (useGemini ? "on" : "off") : "unavailable"}
          </button>
          {!geminiUsable && <small>A valid Gemini key is required.</small>}
        </div>
        <span className="account" title={account}>
          {account}
        </span>
        {demo && (
          <SaveDemo
            onSave={(user) => {
              sessionStorage.removeItem(storageKey);
              if (activeChat.current)
                sessionStorage.setItem(
                  "folio.active." + user.email,
                  activeChat.current,
                );
              onSave(user);
            }}
          />
        )}
        <button
          className="quiet account-signout"
          onClick={async () => {
            try {
              if (
                demo &&
                (docs.length || projects.length || uploading) &&
                !confirm(
                  "Sign out of this temporary demo? You won’t be able to reopen it. Cancel and choose Save workspace to keep your files.",
                )
              )
                return;
              await api("logout", { method: "POST" });
              remember(null);
              leave();
            } catch (e) {
              setError((e as Error).message);
            }
          }}
        >
          Sign out
        </button>
      </header>
      <main className={libraryOpen ? "gridDesk" : "gridDesk library-closed"}>
        <aside
          id="library-explorer"
          aria-label="Library explorer"
          hidden={!libraryOpen}
        >
          <div className="library-tools">
            <button className="primary" onClick={newChat}>
              <span aria-hidden="true">+</span> New chat
            </button>
            <label className="library-search">
              <svg aria-hidden="true" viewBox="0 0 24 24">
                <circle cx="10.5" cy="10.5" r="5.5" />
                <path d="m15 15 5 5" />
              </svg>
              <input
                type="search"
                aria-label="Search library"
                placeholder="Search library…"
                value={libraryQuery}
                onChange={(event) => setLibraryQuery(event.target.value)}
              />
            </label>
          </div>
          <section
            className="library-section"
            aria-labelledby="projects-heading"
          >
            <div className="library-heading">
              <h2 id="projects-heading">
                <svg aria-hidden="true" viewBox="0 0 24 24">
                  <path d="m3 8 9-5 9 5-9 5-9-5Zm0 4 9 5 9-5M3 16l9 5 9-5" />
                </svg>
                Projects{" "}
                <span className="library-count" aria-hidden="true">
                  {projects.length}
                </span>
              </h2>
            </div>
            <form
              className="project-form"
              onSubmit={async (e) => {
                e.preventDefault();
                try {
                  const p = await api<Project>(
                    "projects",
                    json({ name: projectName }),
                  );
                  setOpenProject(p.id);
                  setProjectName("");
                  await refresh();
                } catch (err) {
                  setError((err as Error).message);
                }
              }}
            >
              <label>
                <input
                  aria-label="New project"
                  value={projectName}
                  maxLength={100}
                  placeholder="Project name"
                  onChange={(e) => setProjectName(e.target.value)}
                />
              </label>
              <button
                type="submit"
                className="quiet"
                disabled={!projectName.trim()}
              >
                Create
              </button>
            </form>
            <div className="library-list">
              {libraryProjects.map((p) => (
                <div
                  className="folder-entry"
                  data-selected={project === p.id}
                  key={p.id}
                >
                  <div className="folder-row">
                    <button
                      className="folder-face"
                      aria-expanded={openProject === p.id}
                      aria-controls={
                        openProject === p.id ? "open-project" : undefined
                      }
                      title={p.name}
                      onClick={() =>
                        setOpenProject(openProject === p.id ? null : p.id)
                      }
                    >
                      <span className="chevron" aria-hidden="true" />
                      <svg
                        className="folder-icon"
                        aria-hidden="true"
                        viewBox="0 0 24 24"
                      >
                        <path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
                      </svg>
                      <span className="file-name">{p.name}</span>
                      <span className="library-count" aria-hidden="true">
                        {docs.filter((doc) => doc.project === p.id).length}
                      </span>
                    </button>
                    <button
                      className="add-pdf"
                      aria-label={"Upload PDFs to " + p.name}
                      title={"Upload PDFs to " + p.name}
                      disabled={uploading}
                      onClick={() => pick("", p.id)}
                    >
                      +
                    </button>
                    <button
                      className="icon-button delete-file"
                      title="Delete folder and keep PDFs"
                      aria-label={"Delete folder " + p.name}
                      disabled={uploading || asking}
                      onClick={async () => {
                        if (
                          !confirm(
                            "Delete folder “" +
                              p.name +
                              "”? Its PDFs will move to Standalone PDFs. Saved chats will stay available.",
                          )
                        )
                          return;
                        try {
                          await api("projects/" + p.id, { method: "DELETE" });
                          setLibraryQuery("");
                          await refresh();
                        } catch (e) {
                          setError((e as Error).message);
                        }
                      }}
                    >
                      <TrashIcon />
                    </button>
                  </div>
                  {openedFolder?.id === p.id && (
                    <section
                      id="open-project"
                      className="open-project"
                      aria-label={"PDFs in " + openedFolder.name}
                    >
                      <div className="project-chat">
                        <button
                          className="quiet"
                          aria-pressed={project === openedFolder.id}
                          onClick={() =>
                            changeSources(
                              scope,
                              project === openedFolder.id
                                ? null
                                : openedFolder.id,
                            )
                          }
                        >
                          {project === openedFolder.id
                            ? "In chat"
                            : "Use in chat"}
                        </button>
                      </div>
                      {!folderPDFs.length && (
                        <p className="hint">No PDFs in this project yet.</p>
                      )}
                      <div className="library-list">
                        {folderPDFs.map(renderPDF)}
                      </div>
                    </section>
                  )}
                </div>
              ))}
            </div>
          </section>
          <section
            className="library-section"
            aria-labelledby="standalone-heading"
          >
            <div className="library-heading">
              <h2 id="standalone-heading">
                <svg aria-hidden="true" viewBox="0 0 24 24">
                  <path d="M6 3h8l4 4v14H6zm8 0v5h4" />
                </svg>
                Standalone PDFs{" "}
                <span className="library-count" aria-hidden="true">
                  {docs.filter((doc) => !doc.project).length}
                </span>
              </h2>
              <button
                className="add-pdf"
                aria-label="Upload standalone PDFs"
                title="Upload standalone PDFs"
                disabled={uploading}
                onClick={() => pick()}
              >
                +
              </button>
            </div>
            {!standalone.length && (
              <p className="hint">
                {search
                  ? "No matching standalone PDFs."
                  : "No standalone PDFs yet."}
              </p>
            )}
            <div className="library-list">{standalone.map(renderPDF)}</div>
          </section>
          {uploading && <p role="status">Uploading PDFs…</p>}
          <input
            ref={file}
            type="file"
            accept="application/pdf"
            hidden
            onChange={async (e) => {
              const batch = Array.from(e.target.files || []);
              e.target.value = "";
              if (!batch.length) return;
              setUploading(true);
              setError("");
              const failed: string[] = [];
              const { replace: target, project: destination } =
                uploadTarget.current;
              const files = target ? batch.slice(0, 1) : batch;
              let next = 0;
              await Promise.all(
                Array.from({ length: Math.min(3, files.length) }, async () => {
                  while (next < files.length) {
                    const f = files[next++];
                    try {
                      if (f.size > maxBytes)
                        throw Error(
                          "Choose a PDF under " +
                            Math.round(maxBytes / 1_000_000) +
                            " MB.",
                        );
                      await uploadPDF(f, target, destination, directUploads);
                    } catch (err) {
                      failed.push(f.name + ": " + (err as Error).message);
                    }
                  }
                }),
              );
              try {
                await refresh();
              } catch (err) {
                failed.push((err as Error).message);
              }
              setUploading(false);
              if (failed.length) setError(failed.join(" · "));
            }}
            multiple
          />
          <section className="history">
            <button
              className="history-toggle"
              aria-expanded={historyOpen}
              aria-controls="chat-list"
              onClick={() => setHistoryOpen(!historyOpen)}
            >
              <svg aria-hidden="true" viewBox="0 0 24 24">
                <path d="M21 11.5a8.5 8.5 0 0 1-8.5 8.5H4l1.9-4.5A8.5 8.5 0 1 1 21 11.5Z" />
              </svg>
              Chat history{" "}
              <span className="library-count" aria-hidden="true">
                {chats.length}
              </span>
              <span className="chevron" aria-hidden="true" />
            </button>
            <div id="chat-list" hidden={!historyOpen}>
              {!chats.length && (
                <p className="hint">
                  Your conversations appear here after their first answer.
                </p>
              )}
              {chats.map((c) => (
                <div className="history-row" key={c.id}>
                  <button
                    aria-current={c.id === chatId ? "true" : undefined}
                    onClick={() => void openChat(c.id)}
                  >
                    {c.title}
                  </button>
                  <button
                    className="remove-chat"
                    aria-label={"Delete chat: " + c.title}
                    onClick={async () => {
                      if (
                        !confirm(
                          "Delete this conversation? Your uploaded PDFs will stay in the library.",
                        )
                      )
                        return;
                      try {
                        await api("chats/" + c.id, { method: "DELETE" });
                        if (activeChat.current === c.id) newChat();
                        await refresh();
                      } catch (e) {
                        setError((e as Error).message);
                      }
                    }}
                  >
                    <span className="trash-icon" aria-hidden="true" />
                  </button>
                </div>
              ))}
            </div>
          </section>
        </aside>
        <section className="desk">
          <div className="chat-top">
            <div className="deskhead">
              <h1>Ask your library</h1>
              <div className="pane-controls">
                <button
                  className="quiet"
                  aria-controls="library-explorer"
                  aria-expanded={libraryOpen}
                  onClick={() => setLibraryOpen(!libraryOpen)}
                >
                  {libraryOpen ? "Hide library" : "Show library"}
                </button>
                {!libraryOpen && (
                  <button className="quiet" onClick={newChat}>
                    New chat
                  </button>
                )}
                {source && (
                  <button
                    className="quiet"
                    aria-controls="document-preview"
                    aria-expanded={previewOpen}
                    onClick={() => setPreviewCollapsed(!previewCollapsed)}
                  >
                    {previewOpen ? "Hide preview" : "Show preview"}
                  </button>
                )}
              </div>
            </div>
            <SourcePicker
              docs={docs}
              projects={projects}
              scope={scope}
              project={project}
              change={changeSources}
            />
          </div>
          <div className="conversation" aria-live="polite">
            {!turns.length && !asking && (
              <div className="empty">
                <div className="empty-card">
                  <img
                    src="/folio-sources.webp"
                    width={300}
                    height={200}
                    alt=""
                  />
                  <h2>
                    {ready
                      ? "What would you like to find?"
                      : docs.length
                        ? "Choose PDFs for this chat"
                        : "Start with a source"}
                  </h2>
                  <p>
                    {ready
                      ? "Ask about a policy, figure, or clause. Open a citation to check it on the page."
                      : "Select a project or ready PDFs to start a chat."}
                  </p>
                </div>
              </div>
            )}
            {turns.map((turn, index) => {
              const sourceKey = (source: Source) =>
                source.doc + "/" + source.version + "/" + source.page;
              const pages = [
                ...new Map(
                  turn.sources.map((source) => [sourceKey(source), source]),
                ).values(),
              ];
              const findings = turn.findings || [];
              const fallback = turn.generation?.fallbackReason;
              return (
                <article className="turn" key={index}>
                  <h2 className="question-bubble">{turn.question}</h2>
                  <div className="reply-bubble" aria-label="Folio reply">
                    {fallback && (
                      <p className="reply-note" role="status">
                        {fallbackMessages[fallback]} Showing local document
                        excerpts when available.
                      </p>
                    )}
                    {!turn.sources.length ? (
                      <p>
                        I couldn’t find enough evidence in the selected
                        documents to answer that.
                      </p>
                    ) : (
                      <>
                        {findings.length ? (
                          <>
                            <div
                              className="generated-answer"
                              aria-label="Answer"
                            >
                              {findings.map((finding, i) => (
                                <p key={i}>
                                  {finding.text}{" "}
                                  {pages.map(
                                    (source, pageIndex) =>
                                      turn.sources.some(
                                        (hit) =>
                                          sourceKey(hit) ===
                                            sourceKey(source) &&
                                          hit.passageId !== undefined &&
                                          finding.passageIds.includes(
                                            hit.passageId,
                                          ),
                                      ) && (
                                        <button
                                          className="inline-citation"
                                          key={sourceKey(source)}
                                          aria-label={`Open citation ${pageIndex + 1}: ${source.name}, page ${source.page}`}
                                          onClick={() => openPreview(source)}
                                        >
                                          [{pageIndex + 1}]
                                        </button>
                                      ),
                                  )}
                                </p>
                              ))}
                            </div>
                            <details className="supporting-evidence">
                              <summary>Supporting evidence</summary>
                              {turn.sources.map((source) => (
                                <blockquote
                                  className="evidence"
                                  key={source.passageId}
                                >
                                  <cite>
                                    {source.name} · p. {source.page}
                                  </cite>
                                  {source.body}
                                </blockquote>
                              ))}
                            </details>
                          </>
                        ) : (
                          turn.sources.map((source, i) => (
                            <blockquote className="evidence" key={i}>
                              {source.summary || source.body}
                            </blockquote>
                          ))
                        )}
                        {turn.missing && (
                          <p className="reply-note">
                            Some requested details could not be verified in the
                            selected sources.
                          </p>
                        )}
                        <section
                          className="answer-sources"
                          aria-label="Answer sources"
                        >
                          <h3>Sources</h3>
                          {pages.map((source) => (
                            <button
                              className="citation-chip"
                              key={sourceKey(source)}
                              onClick={() => openPreview(source)}
                            >
                              {source.name} · p. {source.page} ↗
                            </button>
                          ))}
                        </section>
                      </>
                    )}
                  </div>
                </article>
              );
            })}
            {pendingQuestion !== null && (
              <article className="turn">
                <h2 className="question-bubble">{pendingQuestion.trim()}</h2>
                <p className="reply-bubble" role="status">
                  Reading the selected sources…
                </p>
              </article>
            )}
            <div ref={bottom} />
          </div>
          {error && (
            <div className="notice" role="alert">
              {error} <button onClick={() => setError("")}>Dismiss</button>
            </div>
          )}
          <form
            className="compose"
            onSubmit={async (e) => {
              e.preventDefault();
              if (!q.trim() || asking || !ready) return;
              const question = q.trim(),
                ticket = epoch.current;
              const controller = new AbortController();
              pending.current = controller;
              setPendingQuestion(q);
              setQ("");
              setError("");
              try {
                const { chatId: id, ...reply } = await api<
                  Omit<Turn, "question"> & { chatId: string }
                >("ask", {
                  ...json({
                    question,
                    scope,
                    project,
                    chatId,
                    provider: useGemini && geminiUsable ? "gemini" : "local",
                  }),
                  signal: controller.signal,
                });
                if (ticket === epoch.current) {
                  remember(id);
                  setChats((items) => [
                    {
                      id,
                      title:
                        items.find((c) => c.id === id)?.title ||
                        question.slice(0, 140),
                      updated: Date.now(),
                    },
                    ...items.filter((c) => c.id !== id),
                  ]);
                  setTurns((t) => [...t, { question, ...reply }]);
                  const reason = reply.generation?.fallbackReason;
                  if (
                    reason === "missing-key" ||
                    reason === "invalid-key" ||
                    reason === "model-unavailable"
                  ) {
                    setUseGemini(false);
                    setProviderUnavailable(true);
                  }
                }
              } catch (e) {
                if (ticket === epoch.current) {
                  setQ(q);
                  setError((e as Error).message);
                }
              } finally {
                if (ticket === epoch.current) {
                  pending.current = null;
                  setPendingQuestion(null);
                }
              }
            }}
          >
            <label htmlFor="question">Your question</label>
            <div>
              <input
                id="question"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                maxLength={1200}
                placeholder="Ask about your documents…"
                disabled={asking}
              />
              <button
                className="primary"
                disabled={!ready || asking || !q.trim()}
              >
                Ask ↗
              </button>
            </div>
            {!ready && (
              <p className="compose-hint">
                Select at least one ready PDF or a project with ready PDFs to
                enable Ask.
              </p>
            )}
            {useGemini && geminiUsable && (
              <p className="compose-hint">
                AI is on. Google receives your question and selected excerpts.
              </p>
            )}
          </form>
        </section>
        <dialog
          id="document-preview"
          className="document-preview"
          aria-label="Document preview"
          ref={dialog}
          onCancel={(event) => {
            event.preventDefault();
            setPreviewCollapsed(true);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              setPreviewCollapsed(true);
            }
          }}
        >
          {source && (
            <>
              <div className="viewerhead">
                <div>
                  <small>DOCUMENT PREVIEW</small>
                  <h3>
                    {source.name} · p. {source.page}
                  </h3>
                </div>
                <button
                  className="quiet"
                  onClick={() => setPreviewCollapsed(true)}
                >
                  Close
                </button>
              </div>
              <div className="viewer-controls">
                <button
                  className="quiet"
                  disabled={source.page <= 1}
                  onClick={() =>
                    setSource({ ...source, page: source.page - 1 })
                  }
                >
                  Previous page
                </button>
                <button
                  className="quiet"
                  disabled={
                    source.page >=
                    (docs.find((d) => d.id === source.doc)?.pages || 0)
                  }
                  onClick={() =>
                    setSource({ ...source, page: source.page + 1 })
                  }
                >
                  Next page
                </button>
              </div>
              <img
                alt={"Original page " + source.page}
                src={
                  "/api/docs/" +
                  source.doc +
                  "/" +
                  source.version +
                  "/pages/" +
                  source.page
                }
              />
            </>
          )}
        </dialog>
      </main>
    </div>
  );
}
