import type express from "express";
import { randomBytes, scrypt, timingSafeEqual, createHash } from "node:crypto";
import { promisify } from "node:util";
import { z } from "zod";
import { execute, one, transaction } from "./store.ts";
import { fail } from "./errors.ts";

const hashPassword = promisify(scrypt);
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
export const demoEnabled = process.env.FOLIO_DEMO === "1";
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
    const input = credentials.safeParse(
      demo
        ? {
            email:
              "demo-" + randomBytes(16).toString("hex") + "@demo.folio.invalid",
            password: randomBytes(32).toString("hex"),
          }
        : req.body,
    );
    if (!input.success)
      throw fail(
        400,
        "Enter a valid email and a password of 10–128 characters.",
      );
    const { email, password } = input.data;
    let account: { id: number; hash: string } | undefined;
    if (action === "register" || demo) {
      const hash = await encodePassword(password);
      account = await transaction(0, async () => {
        const user = await one<{ id: number; hash: string }>(
          "INSERT INTO accounts(email,hash) VALUES(?,?) ON CONFLICT DO NOTHING RETURNING id,hash",
          email,
          hash,
        );
        if (demo && user)
          await execute(
            "INSERT INTO demo_workspaces(owner,expires) VALUES(?,?)",
            user.id,
            Date.now() + duration,
          );
        return user;
      });
      if (!account)
        throw fail(409, "Unable to create this account. Try signing in.");
    } else {
      account = await one("SELECT id,hash FROM accounts WHERE email=?", email);
      const [salt, saved] = (
        account?.hash || "missing:" + "00".repeat(64)
      ).split(":");
      const derived = (await hashPassword(password, salt, 64)) as Buffer;
      if (!timingSafeEqual(derived, Buffer.from(saved, "hex")) || !account)
        throw fail(401, "Check your email and password.");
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
    const session = await one<{ owner: number; email: string; demo: number }>(
      `SELECT s.owner,a.email,CASE WHEN d.owner IS NULL THEN 0 ELSE 1 END AS demo
      FROM sessions s JOIN accounts a ON a.id=s.owner LEFT JOIN demo_workspaces d ON d.owner=s.owner
      WHERE s.token=? AND s.expires>?`,
      digest(token),
      Date.now(),
    );
    if (!session) throw fail(401, "Sign in to your workspace.");
    Object.assign(res.locals, {
      owner: Number(session.owner),
      email: session.email,
      demo: Boolean(session.demo),
      token: digest(token),
    });
    next();
  });
  app.get("/api/me", (_req, res) =>
    res.json({ email: res.locals.email, demo: res.locals.demo }),
  );
  app.post("/api/save-demo", async (req, res) => {
    const { owner, demo } = res.locals;
    if (!demo) throw fail(409, "This workspace already has a login.");
    const input = credentials.safeParse(req.body);
    if (!input.success)
      throw fail(400, "Enter an email and a password of 10–128 characters.");
    const { email, password } = input.data;
    const hash = await encodePassword(password);
    const token = randomBytes(32).toString("hex");
    await transaction(owner, async () => {
      if (
        !(await execute(
          "DELETE FROM demo_workspaces WHERE owner=? AND expires>?",
          owner,
          Date.now(),
        ))
      )
        throw fail(409, "This demo is no longer available to save.");
      try {
        await execute(
          "UPDATE accounts SET email=?,hash=? WHERE id=?",
          email,
          hash,
          owner,
        );
      } catch (error) {
        if (
          error instanceof Error &&
          (("code" in error && error.code === "23505") ||
            ("errcode" in error && error.errcode === 2067))
        )
          throw fail(
            409,
            "This email already has a workspace. Choose another email.",
          );
        throw error;
      }
      await execute("DELETE FROM sessions WHERE owner=?", owner);
      await execute(
        "INSERT INTO sessions VALUES(?,?,?)",
        digest(token),
        owner,
        Date.now() + duration,
      );
    });
    res
      .cookie("folio_session", token, { ...cookie, maxAge: duration })
      .json({ email, demo: false });
  });
  app.post("/api/logout", async (_req, res) => {
    await execute("DELETE FROM sessions WHERE token=?", res.locals.token);
    res.clearCookie("folio_session", cookie).sendStatus(204);
  });
}
