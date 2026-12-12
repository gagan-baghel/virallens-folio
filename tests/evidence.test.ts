import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

test("one grounded answer follows identifiers across PDFs, validates numbers, and falls back", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "folio-evidence-"));
  process.env.DATA_DIR = dir;
  delete process.env.GEMINI_API_KEY;
  const { db } = await import("../api/db.ts");
  const { answer, geminiAvailable } = await import("../api/answers.ts");
  const { saveTurn } = await import("../api/history.ts");
  db.exec("INSERT INTO accounts VALUES(1,'one','hash'),(2,'two','hash')");
  const doc = db.prepare(
    "INSERT INTO documents VALUES(?,?,?,1,'ready',NULL,3,0,X'00')",
  );
  const insert = db.prepare(
    "INSERT INTO passages(doc,page,body) VALUES(?,?,?)",
  );
  const contents = [
    [
      "incident",
      1,
      2,
      "QA-869    OR-4101    43 minutes\nQA-870    OR-4102    60 minutes\nIncident QA-871 affected account OR-4103. A router restart restored service in 50 minutes.",
    ],
    [
      "contract",
      1,
      1,
      "Agreement AG-319: Contractual SLA 99.9%. The agreement adds a USD 100 rebate.",
    ],
    [
      "finance",
      1,
      3,
      "Account OR-4103    Customer Alder Works    Agreement AG-319\nOR-4103    Financial compensation approved    USD 1,500.00",
    ],
    [
      "noise",
      1,
      1,
      "Incident QA-999 also affected account OR-4103 and had a recovery time of 700 minutes.",
    ],
    ["unselected", 1, 1, "QA-871 OR-4103 unselected confidential sentinel."],
    ["theirs", 2, 1, "QA-871 OR-4103 private confidential sentinel."],
  ] as const;
  for (const [name, owner, page, body] of contents) {
    doc.run(name, owner, name + ".pdf");
    insert.run(name, page, body);
  }
  const question =
    "Which customer was affected by QA-871, what were the contractual SLA commitments, how long did recovery take, and what financial compensation was approved?";
  const scope = ["incident", "contract", "finance", "noise"];
  const selected = ["contract", "finance", "incident"];
  const askGemini = () => answer(1, question, scope, "", undefined, "gemini");
  let requests = 0;
  let mode = "good";
  const network = t.mock.method(globalThis, "fetch", async (_url, opts) => {
    if (opts?.method !== "POST")
      return Response.json({ supportedGenerationMethods: ["generateContent"] });
    requests++;
    if (mode === "rate-limit") return Response.json({}, { status: 429 });
    const payload = JSON.parse(opts.body);
    const prompt = JSON.parse(payload.contents[0].parts[0].text);
    assert.equal(prompt.parts.length, 4);
    assert.deepEqual(
      [
        ...new Set(
          prompt.passages.map((passage: { document: string }) =>
            passage.document.replace(".pdf", ""),
          ),
        ),
      ].sort(),
      selected,
    );
    assert.ok(!JSON.stringify(prompt).includes("confidential sentinel"));
    const id = (name: string) =>
      prompt.passages.find(
        (p: { document: string }) => p.document === name + ".pdf",
      ).id;
    if (mode === "retire") db.exec("DELETE FROM documents WHERE id='contract'");
    return Response.json({
      candidates: [
        {
          content: {
            parts: [
              {
                text: JSON.stringify({
                  findings: [
                    {
                      text: "QA-871 affected Alder Works and its 99.9% SLA.",
                      ids: [id("incident"), id("finance"), id("contract")],
                    },
                    {
                      text: "The outage lasted 50 minutes and the approved credit was $1500.",
                      ids: [id("incident"), id("finance")],
                    },
                    {
                      text: "The two credits total $1,600.",
                      ids: [id("contract"), id("finance")],
                      calculations: [
                        {
                          operation: "add",
                          operands: [100, 1500],
                          result: 1600,
                        },
                      ],
                    },
                    { text: "The credit was $9000.", ids: [id("finance")] },
                    { text: "Invented citation.", ids: [99] },
                  ],
                  missing: false,
                }),
              },
            ],
          },
        },
      ],
    });
  });
  try {
    assert.equal(await geminiAvailable(), false);
    const withoutKey = await askGemini();
    assert.equal(withoutKey.generation.fallbackReason, "missing-key");
    assert.equal(withoutKey.generation.provider, "local");
    assert.deepEqual(
      [...new Set(withoutKey.sources.map((hit) => hit.doc))].sort(),
      selected,
    );
    assert.equal(network.mock.callCount(), 0);
    assert.equal(
      (await answer(1, "What is the CEO’s favorite planet?", scope, "")).sources
        .length,
      0,
    );
    assert.equal(
      (await answer(1, "How long did unknown incident QA-000 take?", scope, ""))
        .sources.length,
      0,
    );

    process.env.GEMINI_API_KEY = "fixture-key";
    const combined = await askGemini();
    assert.equal(requests, 1);
    assert.equal(combined.generation.status, "generated");
    assert.deepEqual(
      combined.findings.map((finding) => finding.passageIds.length),
      [3, 2, 2],
    );
    assert.equal(combined.missing, true);
    assert.deepEqual(combined.sources.map((hit) => hit.page).sort(), [1, 2, 3]);

    const { sources, ...reply } = combined;
    const chat = await saveTurn(
      1,
      null,
      scope.map((id) => ({ id, version: 1 })),
      question,
      sources,
      scope,
      null,
      reply,
    );
    const stored = db
      .prepare(
        "SELECT reply FROM turn_replies JOIN turns ON turns.id=turn_replies.turn WHERE chat=?",
      )
      .get(chat);
    assert.deepEqual(JSON.parse(String(stored?.reply)), reply);

    mode = "rate-limit";
    const fallback = await askGemini();
    assert.equal(fallback.generation.fallbackReason, "rate-limit");
    assert.equal(fallback.generation.status, "fallback");
    assert(fallback.sources.some((hit) => hit.doc === "contract"));

    mode = "retire";
    const retired = await askGemini();
    assert(
      !retired.findings.some((finding) => finding.text.includes("Alder Works")),
    );
    assert(retired.sources.every((hit) => hit.doc !== "contract"));
    assert.equal(
      db.prepare("SELECT id FROM chats WHERE id=?").get(chat),
      undefined,
    );
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
