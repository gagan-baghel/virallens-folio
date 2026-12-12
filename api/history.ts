import type { Express } from "express";
import { randomUUID } from "node:crypto";
import { all, execute, one, transaction } from "./store.ts";
import { fail } from "./errors.ts";
import type { AnswerHit } from "./answers.ts";
import type { Reply } from "./answer-contract.ts";
import { resolveScope, type ChatFile } from "./projects.ts";

async function selector(id: string) {
  const row = await one<{ project: string | null; extras: string }>(
    "SELECT project,extras FROM chat_selectors WHERE chat=?",
    id,
  );
  if (row)
    return { project: row.project, scope: JSON.parse(row.extras) as string[] };
  const files = await all<ChatFile>(
    "SELECT doc AS id,version FROM chat_files WHERE chat=? ORDER BY doc",
    id,
  );
  return { project: null, scope: files.map((f) => f.id) };
}
async function ownedChat(owner: number, id: string) {
  const chat = await one(
    "SELECT id,title,updated FROM chats WHERE id=? AND owner=?",
    id,
    owner,
  );
  if (!chat) throw fail(404, "Conversation unavailable.");
  return chat;
}
export async function prepareTurn(
  owner: number,
  chatId: string | null,
  selection: string[],
  project: string | null = null,
) {
  const ids = [...new Set(selection)].sort();
  const current = await resolveScope(owner, ids, project);
  if (!chatId) return { current, previous: "" };
  await ownedChat(owner, chatId);
  const saved = await selector(chatId);
  if (
    saved.project !== project ||
    JSON.stringify(saved.scope) !== JSON.stringify(ids)
  )
    throw fail(409, "Start a new chat to choose different sources.");
  const previous = await one<{ question: string }>(
    "SELECT question FROM turns WHERE chat=? ORDER BY id DESC LIMIT 1",
    chatId,
  );
  return { current, previous: previous?.question || "" };
}
export async function saveTurn(
  owner: number,
  chatId: string | null,
  snapshot: ChatFile[],
  question: string,
  sources: AnswerHit[],
  selection: string[],
  project: string | null,
  reply?: Reply,
) {
  return transaction(owner, async () => {
    const { current } = await prepareTurn(owner, chatId, selection, project);
    if (
      snapshot.some(
        (f) => !current.some((c) => c.id === f.id && c.version === f.version),
      )
    )
      throw fail(
        409,
        "A selected PDF changed. Ask again with the current version.",
      );
    const id = chatId || randomUUID();
    if (!chatId) {
      await execute(
        "INSERT INTO chats VALUES(?,?,?,?)",
        id,
        owner,
        question.slice(0, 140),
        Date.now(),
      );
      await execute(
        "INSERT INTO chat_selectors VALUES(?,?,?)",
        id,
        project,
        JSON.stringify([...new Set(selection)].sort()),
      );
    } else {
      await execute("UPDATE chats SET updated=? WHERE id=?", Date.now(), id);
    }
    for (const file of snapshot)
      await execute(
        "INSERT INTO chat_files VALUES(?,?,?) ON CONFLICT DO NOTHING",
        id,
        file.id,
        file.version,
      );
    const turn = (await one<{ id: number }>(
      "INSERT INTO turns(chat,question) VALUES(?,?) RETURNING id",
      id,
      question,
    ))!.id;
    if (reply)
      await execute(
        "INSERT INTO turn_replies VALUES(?,?)",
        turn,
        JSON.stringify(reply),
      );
    for (const [position, source] of sources.entries())
      await execute(
        "INSERT INTO citations VALUES(?,?,?,?)",
        turn,
        position,
        source.passageId,
        source.summary ?? null,
      );
    return id;
  });
}
export function historyRoutes(app: Express) {
  app.get("/api/chats", async (_req, res) =>
    res.json(
      await all(
        "SELECT id,title,updated FROM chats WHERE owner=? ORDER BY updated DESC,id",
        res.locals.owner,
      ),
    ),
  );
  app.get("/api/chats/:id", async (req, res) => {
    // Reading a chat and its citations uses the same workspace lock as file replacement.
    const saved = await transaction(res.locals.owner, async () => {
      const chat = await ownedChat(res.locals.owner, req.params.id);
      const questions = await all<{
        id: number;
        question: string;
        reply: string | null;
      }>(
        "SELECT t.id,t.question,r.reply FROM turns t LEFT JOIN turn_replies r ON r.turn=t.id WHERE t.chat=? ORDER BY t.id",
        req.params.id,
      );
      const sources = await all(
        `SELECT c.turn,p.id AS "passageId",p.doc,p.page,p.body,d.version,d.name,c.summary FROM citations c JOIN turns t ON t.id=c.turn
          JOIN passages p ON p.id=c.passage JOIN documents d ON d.id=p.doc
          WHERE t.chat=? AND d.owner=? ORDER BY c.turn,c.position`,
        req.params.id,
        res.locals.owner,
      );
      const grouped = new Map<number, object[]>();
      for (const { turn, ...source } of sources) {
        const key = Number(turn);
        if (!grouped.has(key)) grouped.set(key, []);
        grouped.get(key)!.push(source);
      }
      return {
        ...chat,
        ...(await selector(req.params.id)),
        turns: questions.map((t) => ({
          question: t.question,
          sources: grouped.get(t.id) || [],
          ...(t.reply ? (JSON.parse(t.reply) as Reply) : {}),
        })),
      };
    });
    res.json(saved);
  });
  app.delete("/api/chats/:id", async (req, res) => {
    const deleted = await transaction(res.locals.owner, () =>
      execute(
        "DELETE FROM chats WHERE id=? AND owner=?",
        req.params.id,
        res.locals.owner,
      ),
    );
    if (!deleted) throw fail(404, "Conversation unavailable.");
    res.sendStatus(204);
  });
}
