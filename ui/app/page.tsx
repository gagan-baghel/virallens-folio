"use client";
import { useEffect, useState } from "react";
import Desk from "./desk";
import Access from "./access";
import { api, type Account, type Features } from "./client";
export default function Home() {
  const [account, setAccount] = useState<Account | null | undefined>();
  const [features, setFeatures] = useState<Features | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(15000),
    ]);
    async function load() {
      const [settings, session] = await Promise.all([
        api<Features>("options", { signal }),
        fetch("/api/me", { cache: "no-store", signal }).then(
          async (response) => {
            if (response.status === 401) return null;
            if (!response.ok) throw Error("Session unavailable");
            return (await response.json()) as Account;
          },
        ),
      ]);
      if (!controller.signal.aborted) {
        setAccount(session);
        setFeatures(settings);
      }
    }
    void load().catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => controller.abort();
  }, [attempt]);
  return account === undefined || !features ? (
    <main className="welcome-loading" aria-labelledby="welcome-title">
      <div className="welcome-content">
        <img src="/folio-welcome.webp" width={480} height={320} alt="" />
        <h1 id="welcome-title">Welcome to Folio</h1>
        {failed ? (
          <>
            <p role="alert">Folio couldn’t load your workspace settings.</p>
            <button
              className="primary"
              onClick={() => {
                setFailed(false);
                setAttempt((a) => a + 1);
              }}
            >
              Try again
            </button>
          </>
        ) : (
          <p role="status">
            <span className="welcome-dots" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            Opening your document desk…
          </p>
        )}
      </div>
    </main>
  ) : account ? (
    <Desk
      email={account.email}
      demo={account.demo}
      legacyDemo={account.legacyDemo}
      leave={() => setAccount(null)}
      geminiAvailable={features.gemini}
      directUploads={features.directUploads}
      maxBytes={features.maxBytes}
    />
  ) : (
    <Access onEnter={setAccount} demoAvailable={features.demo} />
  );
}
