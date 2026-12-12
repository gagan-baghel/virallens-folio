import { randomUUID } from "node:crypto";
import { test, expect, type Page } from "@playwright/test";
import { mixedOperationsPDF, operationsPDF, resume } from "./pdf.ts";

// These tests replace and delete files. Never run them in the shared demo.
async function privateDesk(page: Page) {
  const email = "smoke-" + randomUUID() + "@example.test";
  await page.getByRole("button", { name: /Create account/ }).click();
  await page.getByLabel("Email address").fill(email);
  await page.getByLabel("Password", { exact: true }).fill(randomUUID());
  await page.getByRole("button", { name: "Create workspace" }).click();
  await expect(page.getByText(email)).toBeVisible();
}

test("hosted private uploads, scheduled indexing, OCR and cited project answers", async ({
  context,
  page,
  playwright,
  baseURL,
}) => {
  const options = await (await page.request.get("/api/options")).json();
  test.skip(!options.directUploads, "Cloud deployment required");
  test.setTimeout(280_000);
  await page.goto("/");
  await expect(page.locator(".cover-art img")).toBeVisible();
  await expect
    .poll(() =>
      page
        .locator(".cover-art img")
        .evaluate((img: HTMLImageElement) => img.naturalWidth),
    )
    .toBeGreaterThan(0);
  await privateDesk(page);
  await page.getByLabel("New project").fill("Mango review");
  await page.getByRole("button", { name: "Create", exact: true }).click();
  const region = page.getByRole("region", { name: "PDFs in Mango review" });
  const fileChooser = page.waitForEvent("filechooser");
  await page
    .getByRole("button", { name: "Upload PDFs to Mango review" })
    .click();
  await (
    await fileChooser
  ).setFiles([
    {
      name: "Resume A.pdf",
      mimeType: "application/pdf",
      buffer: resume("Inventory Tracker"),
    },
    {
      name: "Resume B.pdf",
      mimeType: "application/pdf",
      buffer: resume("Equipment Planner"),
    },
  ]);
  await expect(region.getByText("Resume B.pdf", { exact: true })).toBeVisible({
    timeout: 30_000,
  });

  const scan = mixedOperationsPDF();
  const ticketResponse = await context.request.post("/api/uploads", {
    data: { name: "Warehouse scan.pdf", size: scan.length },
  });
  expect(ticketResponse.status()).toBe(201);
  const ticket = await ticketResponse.json();
  const upload = await context.request.put(ticket.url, {
    headers: { "Content-Type": "application/pdf" },
    data: scan,
  });
  expect(upload.ok()).toBeTruthy();
  await page.close();
  // Without the browser completion request, the scheduler must reconcile and index the stored object.
  const list = async () =>
    (await (
      await context.request.get("/api/docs", { timeout: 8000, maxRetries: 2 })
    ).json()) as {
      id: string;
      name: string;
      state: string;
      project: string | null;
    }[];
  const outsider = await playwright.request.newContext({ baseURL });
  try {
    await expect
      .poll(
        async () => {
          try {
            return (await list()).map((d) => d.state).sort();
          } catch {
            return ["connection retry"];
          }
        },
        {
          timeout: 160_000,
          intervals: [1000, 3000, 6000],
        },
      )
      .toEqual(["ready", "ready", "ready"]);
    const docs = await list();
    const projectDocs = docs.filter((d) => d.project);
    expect(new Set(projectDocs.map((d) => d.name))).toEqual(
      new Set(["Resume A.pdf", "Resume B.pdf"]),
    );
    const scanned = docs.find((d) => d.name === "Warehouse scan.pdf")!;
    expect(scanned.project).toBeNull();
    const lookup = await context.request.post("/api/ask", {
      data: {
        question: "What is the inspection interval?",
        scope: [scanned.id],
      },
    });
    expect(lookup.status()).toBe(200);
    expect(
      (await lookup.json()).sources.some(
        (s: { page: number; body: string }) =>
          s.page === 2 && /42 days/i.test(s.body),
      ),
    ).toBeTruthy();

    const afterScan = await context.request.post("/api/ask", {
      data: {
        question: "What is dispatch authorization code FINAL-320?",
        scope: [scanned.id],
      },
    });
    expect(afterScan.ok()).toBe(true);
    expect(
      (await afterScan.json()).sources.some(
        (s: { page: number }) => s.page === 3,
      ),
    ).toBe(true);

    const desk = await context.newPage();
    await desk.goto("/");
    await desk
      .getByRole("button", { name: "Mango review", exact: true })
      .click();
    await desk
      .getByRole("button", { name: "Use in chat", exact: true })
      .click();
    await expect(
      desk.getByRole("switch", { name: "Gemini AI" }),
    ).toHaveAttribute("aria-checked", "false");
    const answer = desk.waitForResponse(
      (response) => response.url().endsWith("/api/ask"),
      { timeout: 35_000 },
    );
    await desk.getByLabel("Your question").fill("project");
    await desk.getByRole("button", { name: "Ask ↗" }).click();
    const response = await answer;
    expect(response.status()).toBe(200);
    const result = await response.json();
    expect(
      new Set(result.sources.map((s: { name: string }) => s.name)),
    ).toEqual(new Set(["Resume A.pdf", "Resume B.pdf"]));
    const sources = desk.getByRole("region", { name: "Answer sources" });
    await expect(
      sources.getByRole("button", { name: "Resume A.pdf · p. 2 ↗" }),
    ).toBeVisible();
    await sources
      .getByRole("button", { name: "Resume B.pdf · p. 2 ↗" })
      .click();
    const image = desk.locator("dialog img");
    await expect
      .poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth))
      .toBeGreaterThan(0);
    const citation = (await image.getAttribute("src"))!;
    expect(
      (
        await outsider.post("/api/auth/register", {
          data: {
            email: "outside-" + randomUUID() + "@example.test",
            password: randomUUID(),
          },
        })
      ).ok(),
    ).toBeTruthy();
    expect(await (await outsider.get("/api/docs")).json()).toEqual([]);
    expect((await outsider.get(citation)).status()).toBe(404);
    await desk.getByRole("button", { name: "Close", exact: true }).click();
    if (process.env.FOLIO_VERIFY_GEMINI === "1") {
      expect(options.gemini).toBe(true);
      await desk.getByRole("switch", { name: "Gemini AI" }).click();
      const reply = desk.waitForResponse(
        (event) => event.url().endsWith("/api/ask"),
        { timeout: 36_000 },
      );
      await desk
        .getByLabel("Your question")
        .fill("Which projects did the candidate build across the two résumés?");
      await desk.getByRole("button", { name: "Ask ↗" }).click();
      const generated = await reply;
      expect(generated.status()).toBe(200);
      expect((await generated.json()).generation).toMatchObject({
        requestedProvider: "gemini",
        provider: "gemini",
        status: "generated",
      });
      const turn = desk.locator(".turn").last();
      await expect(turn.locator(".generated-answer")).toContainText(
        "Inventory Tracker",
      );
      await expect(turn.locator(".generated-answer")).toContainText(
        "Equipment Planner",
      );
      const evidence = turn.getByText("Supporting evidence", { exact: true });
      await evidence.click();
      await expect(turn.locator(".supporting-evidence")).toContainText(
        "Inventory Tracker",
      );
      await expect(turn.locator(".supporting-evidence")).toContainText(
        "Equipment Planner",
      );
      await desk.reload();
      await expect(desk.locator(".generated-answer").last()).toContainText(
        "Equipment Planner",
      );
      await desk
        .getByRole("button", { name: "Mango review", exact: true })
        .click();
    }
    const card = desk
      .locator("article.doc")
      .filter({ hasText: "Resume B.pdf" });
    const replacementChooser = desk.waitForEvent("filechooser");
    await card.getByRole("button", { name: "Replace", exact: true }).click();
    await (
      await replacementChooser
    ).setFiles({
      name: "Resume B.pdf",
      mimeType: "application/pdf",
      buffer: resume("Replacement Project"),
    });
    await expect(card.getByText("PDF · V2")).toBeVisible({ timeout: 35_000 });
    const retired = await desk.evaluate(
      async ({ citation, chat }) => {
        const result = await Promise.all([
          fetch(citation),
          fetch("/api/chats/" + chat),
        ]);
        return result.map((response) => response.status);
      },
      { citation, chat: result.chatId },
    );
    expect(retired).toEqual([404, 404]);
  } finally {
    for (const doc of await list().catch(() => []))
      await context.request.delete("/api/docs/" + doc.id).catch(() => {});
    await context.request.post("/api/logout").catch(() => {});
    await outsider.post("/api/logout").catch(() => {});
    await outsider.dispose();
  }
});

test("hosted bulk uploads overlap and index the last page of four PDFs", async ({
  page,
}) => {
  const options = await (await page.request.get("/api/options")).json();
  test.skip(!options.directUploads, "Cloud deployment required");
  test.setTimeout(140_000);
  await page.goto("/");
  await privateDesk(page);
  let active = 0;
  let peak = 0;
  const reservation = (url: string, method: string) =>
    url.endsWith("/api/uploads") && method === "POST";
  page.on("request", (request) => {
    if (reservation(request.url(), request.method()))
      peak = Math.max(peak, ++active);
  });
  page.on("requestfinished", (request) => {
    if (reservation(request.url(), request.method())) active--;
  });
  const getDocs = async () =>
    (await (await page.request.get("/api/docs")).json()) as {
      id: string;
      state: string;
      pages: number;
    }[];
  try {
    const started = performance.now();
    await page.locator("input[type=file]").setInputFiles(
      Array.from({ length: 4 }, (_, i) => ({
        name: `Operations ${i + 1}.pdf`,
        mimeType: "application/pdf",
        buffer: operationsPDF(26),
      })),
    );
    await expect
      .poll(
        async () =>
          (await getDocs()).filter((d) => d.state === "ready" && d.pages === 26)
            .length,
        { timeout: 90_000, intervals: [500, 1000, 2000] },
      )
      .toBe(4);
    console.log(
      `Four 26-page PDFs ready in ${((performance.now() - started) / 1000).toFixed(1)}s (peak upload reservations: ${peak})`,
    );
    expect(peak).toBeGreaterThanOrEqual(2);
    expect(peak).toBeLessThanOrEqual(3);
    const scope = (await getDocs()).map((doc) => doc.id);
    const reply = await page.request.post("/api/ask", {
      data: {
        question: "What is the warranty approval code ALPHA-497?",
        scope,
      },
    });
    expect(reply.ok()).toBe(true);
    const { sources } = await reply.json();
    expect(new Set(sources.map((hit: { doc: string }) => hit.doc))).toEqual(
      new Set(scope),
    );
    expect(sources.every((hit: { page: number }) => hit.page === 26)).toBe(
      true,
    );
  } finally {
    for (const doc of await getDocs().catch(() => []))
      await page.request.delete("/api/docs/" + doc.id);
    await page.request.post("/api/logout");
  }
});
