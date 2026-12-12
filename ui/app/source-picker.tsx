import { useState } from "react";
import type { Doc, Project } from "./client";
export default function SourcePicker({
  docs,
  projects,
  scope,
  project,
  change,
}: {
  docs: Doc[];
  projects: Project[];
  scope: string[];
  project: string | null;
  change: (ids: string[], project: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [showSelected, setShowSelected] = useState(false);
  const folder = projects.find((p) => p.id === project);
  const extras = docs.filter(
    (d) => scope.includes(d.id) && (!project || d.project !== project),
  );
  const selectedCount =
    extras.length +
    (folder
      ? docs.filter((d) => d.project === project && d.state === "ready").length
      : 0);
  function pdfChoice(d: Doc, included = false) {
    return (
      <label className="filechoice" key={d.id}>
        <input
          type="checkbox"
          disabled={d.state !== "ready" || included}
          checked={included || scope.includes(d.id)}
          onChange={(e) =>
            change(
              e.target.checked
                ? [...scope, d.id]
                : scope.filter((id) => id !== d.id),
              project,
            )
          }
        />
        {d.name}
      </label>
    );
  }
  return (
    <div className="picker">
      <div className="source-toolbar">
        <button
          className="source-disclosure"
          aria-expanded={showSelected}
          aria-controls="selected-pdfs"
          onClick={() => setShowSelected(!showSelected)}
        >
          <span className="chevron" aria-hidden="true" />
          Chat sources <span className="source-count">{selectedCount}</span>
        </button>
        <button
          className="quiet"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          Choose sources
        </button>
      </div>
      <div
        id="selected-pdfs"
        className="selected-files"
        aria-label="Selected PDFs"
        hidden={!showSelected}
      >
        {!folder && !extras.length && (
          <p className="hint">
            Select a ready PDF or project to ask a question.
          </p>
        )}
        {folder && (
          <span className="folder-chip">
            <svg aria-hidden="true" viewBox="0 0 24 24">
              <path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
            </svg>
            {folder.name}
            <button
              aria-label={"Remove project " + folder.name}
              onClick={() => change(scope, null)}
            >
              ×
            </button>
          </span>
        )}
        {extras.map((d) => (
          <span key={d.id}>
            <svg aria-hidden="true" viewBox="0 0 24 24">
              <path d="M6 3h8l4 4v14H6zM14 3v5h4m-9 5h6m-6 4h6" />
            </svg>
            {d.name}
            <button
              aria-label={"Remove PDF " + d.name}
              onClick={() =>
                change(
                  scope.filter((id) => id !== d.id),
                  project,
                )
              }
            >
              ×
            </button>
          </span>
        ))}
      </div>
      {open && (
        <div className="picker-panel">
          {projects.length > 0 && (
            <fieldset>
              <legend>Projects</legend>
              {projects.map((p) => (
                <details key={p.id} className="picker-project">
                  <summary>{p.name}</summary>
                  <button
                    className="quiet"
                    aria-pressed={project === p.id}
                    onClick={() =>
                      change(scope, project === p.id ? null : p.id)
                    }
                  >
                    {project === p.id ? "In chat" : "Use in chat"}
                  </button>
                  {docs
                    .filter((d) => d.project === p.id)
                    .map((d) =>
                      pdfChoice(d, project === p.id && d.state === "ready"),
                    )}
                </details>
              ))}
            </fieldset>
          )}
          <fieldset>
            <legend>Standalone PDFs</legend>
            {docs.filter((d) => !d.project).map((d) => pdfChoice(d))}
          </fieldset>
          <button className="quiet" onClick={() => setOpen(false)}>
            Done
          </button>
        </div>
      )}
    </div>
  );
}
