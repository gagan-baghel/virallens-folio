import { useState } from "react";
import Brand from "./brand";
import { api, json, type Account } from "./client";
export default function Access({
  onEnter,
  demoAvailable,
}: {
  onEnter: (account: Account) => void;
  demoAvailable: boolean;
}) {
  const [signup, setSignup] = useState(true),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  async function enter(action: string, credentials: unknown = {}) {
    setBusy(true);
    setError("");
    try {
      const user = await api<Account>("auth/" + action, json(credentials));
      onEnter(user);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="access">
      <section className="cover">
        <Brand />
        <figure className="cover-art">
          <img src="/folio-reader-teal.webp" width={1200} height={800} alt="" />
        </figure>
        <div className="cover-copy">
          <h1>
            Get to the answer.
            <br />
            <em>See the source.</em>
          </h1>
          <p>
            Ask questions across your PDFs and open the exact page behind each
            answer.
          </p>
        </div>
      </section>
      <section className="entry">
        <div className="formwrap">
          <h2>{signup ? "Create your desk" : "Welcome back"}</h2>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void enter(
                signup ? "register" : "login",
                Object.fromEntries(new FormData(e.currentTarget)),
              );
            }}
          >
            <label>
              Email address
              <input required type="email" name="email" autoComplete="email" />
            </label>
            <label>
              Password
              <input
                required
                minLength={10}
                maxLength={128}
                type="password"
                name="password"
                autoComplete={signup ? "new-password" : "current-password"}
              />
            </label>
            {signup && <p className="hint">Use at least 10 characters.</p>}
            {error && <p role="alert">{error}</p>}
            <button className="primary" disabled={busy}>
              {busy ? "Opening…" : signup ? "Create workspace" : "Sign in"}{" "}
              <span aria-hidden="true">→</span>
            </button>
          </form>
          {demoAvailable && (
            <>
              <button
                className="quiet demo-access"
                disabled={busy}
                onClick={() => void enter("demo")}
              >
                Try demo
              </button>
              <p className="hint">
                This demo is public. Anyone can see and change its PDFs and
                chats. Use sample files only.
              </p>
            </>
          )}
          <button
            className="link"
            onClick={() => {
              setSignup(!signup);
              setError("");
            }}
          >
            {signup
              ? "Already registered? Sign in"
              : "New here? Create a workspace"}
          </button>
        </div>
      </section>
    </main>
  );
}
