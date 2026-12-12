import { useRef, useState } from "react";
import { api, json, type Account } from "./client";

export default function SaveDemo({
  onSave,
}: {
  onSave: (account: Account) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <>
      <button
        className="quiet save-demo"
        onClick={() => dialog.current?.showModal()}
      >
        Save workspace
      </button>
      <dialog
        className="save-dialog"
        aria-labelledby="save-demo-title"
        ref={dialog}
        onCancel={(event) => {
          if (busy) event.preventDefault();
        }}
      >
        <form
          className="formwrap"
          onSubmit={async (event) => {
            event.preventDefault();
            setBusy(true);
            setError("");
            try {
              const account = await api<Account>(
                "save-demo",
                json(Object.fromEntries(new FormData(event.currentTarget))),
              );
              dialog.current?.close();
              onSave(account);
            } catch (e) {
              setError((e as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          <h2 id="save-demo-title">Keep your workspace</h2>
          <p className="hint">
            Create a login for this demo within 7 days and before signing out.
            Your PDFs, folders and chats will stay together on any device.
          </p>
          <label>
            Email address
            <input
              name="email"
              type="email"
              autoComplete="email"
              required
              maxLength={254}
            />
          </label>
          <label>
            Password
            <input
              name="password"
              type="password"
              autoComplete="new-password"
              required
              minLength={10}
              maxLength={128}
            />
          </label>
          <p className="hint">Use at least 10 characters.</p>
          {error && <p role="alert">{error}</p>}
          <button className="primary" disabled={busy}>
            {busy ? "Saving…" : "Create login"}
          </button>
          <button
            type="button"
            className="quiet"
            disabled={busy}
            onClick={() => dialog.current?.close()}
          >
            Cancel
          </button>
        </form>
      </dialog>
    </>
  );
}
