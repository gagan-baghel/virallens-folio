import type express from "express";
import { randomBytes, scrypt, timingSafeEqual, createHash } from "node:crypto";
import { promisify } from "node:util";
import { z } from "zod";
import { execute, one } from "./store.ts";
import { fail } from "./errors.ts";

const hashPassword = promisify(scrypt);
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
export const demoEnabled = process.env.FOLIO_DEMO === "1";
// This internal identity is outside the valid email namespace. It can never
// collide with a registered account or be used for a password sign-in.
const sharedDemo = "folio:shared-demo";
async function demoAccount() {
  // The unique account key also serializes concurrent first visits. No expiry
  // marker is created, so only the visitor's session expires.
  return (
    (await one<{ id: number }>(
      "INSERT INTO accounts(email,hash) VALUES(?,?) ON CONFLICT(email) DO NOTHING RETURNING id",
      sharedDemo,
      "!shared-demo",
    )) ??
    (await one<{ id: number }>(
      "SELECT id FROM accounts WHERE email=? AND hash=?",
      sharedDemo,
      "!shared-demo",
    ))
  );
}
const credentials = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(10).max(128),
});

const duration = 7 * 86400000;
async function encodePassword(password: string) {
  const salt = randomBytes(16).toString("hex");
  return (
    salt +
    ":" +
    ((await hashPassword(password, salt, 64)) as Buffer).toString("hex")
  );
}
export function authentication(app: express.Express) {
  const cookie = {
    httpOnly: true,
    sameSite: "strict" as const,
    secure: process.env.COOKIE_SECURE === "1" || Boolean(process.env.VERCEL),
    path: "/",
  };
  app.post("/api/auth/:action", async (req, res) => {
    const action = req.params.action;
    const demo = action === "demo" && demoEnabled;
    if (action !== "login" && action !== "register" && !demo)
      throw fail(404, "Unknown action.");
    const ip = process.env.VERCEL
      ? req.get("x-vercel-forwarded-for")?.split(",")[0]?.trim()
      : req.socket.remoteAddress;
    const now = Date.now();
    const rate = await one<{ count: number }>(
      `INSERT INTO auth_attempts(ip,count,expires) VALUES(?,1,?)
      ON CONFLICT(ip) DO UPDATE SET count=CASE WHEN auth_attempts.expires<=? THEN 1 ELSE auth_attempts.count+1 END,
      expires=CASE WHEN auth_attempts.expires<=? THEN excluded.expires ELSE auth_attempts.expires END RETURNING count`,
      digest(ip || "local"),
      now + 300_000,
      now,
      now,
    );
    if (Number(rate?.count) > 40)
      throw fail(429, "Try again in a few minutes.");
    let account: { id: number } | undefined;
    let email = sharedDemo;
    if (demo) {
      account = await demoAccount();
      if (!account)
        throw fail(503, "The shared demo is temporarily unavailable.");
    } else {
      const input = credentials.safeParse(req.body);
      if (!input.success)
        throw fail(
          400,
          "Enter a valid email and a password of 10–128 characters.",
        );
      email = input.data.email;
      const { password } = input.data;
      if (action === "register") {
        account = await one<{ id: number }>(
          "INSERT INTO accounts(email,hash) VALUES(?,?) ON CONFLICT DO NOTHING RETURNING id",
          email,
          await encodePassword(password),
        );
        if (!account)
          throw fail(409, "Unable to create this account. Try signing in.");
      } else {
        const user = await one<{ id: number; hash: string }>(
          "SELECT id,hash FROM accounts WHERE email=?",
          email,
        );
        const [salt, saved] = (
          user?.hash || "missing:" + "00".repeat(64)
        ).split(":");
        const derived = (await hashPassword(password, salt, 64)) as Buffer;
        if (!timingSafeEqual(derived, Buffer.from(saved, "hex")) || !user)
          throw fail(401, "Check your email and password.");
        account = user;
      }
    }
    const token = randomBytes(32).toString("hex");
    await execute(
      "INSERT INTO sessions VALUES(?,?,?)",
      digest(token),
      account.id,
      Date.now() + duration,
    );
    res
      .cookie("folio_session", token, { ...cookie, maxAge: duration })
      .json({ email, demo });
  });

  app.use("/api", async (req, res, next) => {
    const token = /\bfolio_session=([0-9a-f]{64})(?:;|$)/.exec(
      req.headers.cookie || "",
    )?.[1];
    if (!token) throw fail(401, "Sign in to your workspace.");
    const session = await one<{ owner: number; email: string; legacy: number }>(
      `SELECT s.owner,a.email,CASE WHEN d.owner IS NULL THEN 0 ELSE 1 END AS legacy
      FROM sessions s JOIN accounts a ON a.id=s.owner LEFT JOIN demo_workspaces d ON d.owner=s.owner
      WHERE s.token=? AND s.expires>?`,
      digest(token),
      Date.now(),
    );
    if (!session || (session.email === sharedDemo && !demoEnabled))
      throw fail(401, "Sign in to your workspace.");
    Object.assign(res.locals, {
      owner: Number(session.owner),
      email: session.email,
      demo: session.email === sharedDemo,
      legacyDemo: Boolean(session.legacy),
      token: digest(token),
    });
    next();
  });
  app.get("/api/me", (_req, res) =>
    res.json({
      email: res.locals.email,
      demo: res.locals.demo,
      legacyDemo: res.locals.legacyDemo,
    }),
  );
  app.post("/api/logout", async (_req, res) => {
    await execute("DELETE FROM sessions WHERE token=?", res.locals.token);
    res.clearCookie("folio_session", cookie).sendStatus(204);
  });
}
