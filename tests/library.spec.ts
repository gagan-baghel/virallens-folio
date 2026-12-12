import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { handbook, resume } from "./pdf.ts";
test("private library from signup through citation, replacement and deletion", async ({
  page,
  playwright,
  baseURL,
}) => {
  const email = "reader-" + randomUUID().slice(0, 8) + "@example.test";
  const password = randomUUID();
  const outsider = await playwright.request.newContext({ baseURL });
  const outsiderEmail = "other-" + randomUUID() + "@example.test";
  const frame = async (name: string) => {
    if (process.env.DEMO_FRAMES)
      await page.screenshot({
        path: process.env.DEMO_FRAMES + "/" + name + ".png",
      });
  };
  try {
    let releaseSession!: () => void;
    const sessionPending = new Promise<void>((resolve) => {
      releaseSession = resolve;
    });
    await page.route(
      "**/api/me",
      async (route) => {
        await sessionPending;
        await route.continue();
      },
      { times: 1 },
    );
    try {
      await page.goto("/");
      await expect(
        page.getByRole("heading", { name: "Welcome to Folio" }),
      ).toBeVisible();
      await expect(page.getByRole("banner")).toHaveCount(0);
      await frame("00-welcome");
    } finally {
      releaseSession();
    }
    await expect(
      page.getByRole("heading", { name: "Welcome back" }),
    ).toBeVisible();
    await page.getByRole("button", { name: /Create account/ }).click();
    await expect(
      page.getByRole("heading", { name: "Create your desk" }),
    ).toBeVisible();
    await page.getByLabel("Email address").fill(email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await frame("01-access");
    await page.getByRole("button", { name: "Create workspace" }).click();
    await expect(page.getByText("Start with a source")).toBeVisible();
    const upload = (days: number) => ({
      name: "Northline handbook.pdf",
      mimeType: "application/pdf",
      buffer: handbook(days),
    });
    await page.locator("input[type=file]").setInputFiles(upload(21));
    await expect(page.getByText("2 pages · Ready")).toBeVisible({
      timeout: 60000,
    });
    await expect(page.getByLabel("Your question")).toBeEnabled();
    await expect(page.getByRole("button", { name: "Ask ↗" })).toBeDisabled();
    await page
      .getByRole("checkbox", { name: "Select Northline handbook.pdf" })
      .check();
    await frame("02-library");
    const ask = async (question: string) => {
      await page.getByLabel("Your question").fill(question);
      await page.getByRole("button", { name: "Ask ↗" }).click();
    };
    await ask("How many days do I have to submit expense claims?");
    await expect(
      page.locator("blockquote").filter({ hasText: "21 days" }),
    ).toBeVisible({ timeout: 150000 });
    const turn = page.locator(".turn").first();
    const turnBox = (await turn.boundingBox())!;
    const questionBox = (await turn.locator(".question-bubble").boundingBox())!;
    const replyBox = (await turn.locator(".reply-bubble").boundingBox())!;
    expect(questionBox.x + questionBox.width).toBeCloseTo(
      turnBox.x + turnBox.width,
    );
    expect(replyBox.x).toBeCloseTo(turnBox.x);
    await frame("03-answer");
    await page
      .getByRole("button", { name: /handbook.pdf · p. 2/ })
      .first()
      .click();
    await expect
      .poll(() =>
        page
          .locator("dialog img")
          .evaluate((i: HTMLImageElement) => i.naturalWidth),
      )
      .toBeGreaterThan(0);
    await frame("04-page");
    const citation = (await page.locator("dialog img").getAttribute("src"))!;
    const preview = page.getByRole("dialog", { name: "Document preview" });
    const library = page.getByRole("complementary", {
      name: "Library explorer",
    });
    await expect(preview).toBeVisible();
    expect(await preview.evaluate((panel) => panel.matches(":modal"))).toBe(
      false,
    );
    await page.getByRole("button", { name: "Hide library" }).click();
    await expect(library).toBeHidden();
    await expect(preview).toBeVisible();
    await page.getByRole("button", { name: "Show library" }).click();
    await expect(library).toBeVisible();
    await page.getByRole("button", { name: "Hide preview" }).click();
    await expect(preview).toBeHidden();
    await page.getByRole("button", { name: "Show preview" }).click();
    await expect(preview.locator("img")).toHaveAttribute("src", citation);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect
      .poll(() => preview.evaluate((panel) => panel.matches(":modal")))
      .toBe(true);
    await page.keyboard.press("Escape");
    await expect(preview).toBeHidden();
    await page.setViewportSize({ width: 1340, height: 840 });
    await page.getByRole("button", { name: "Show preview" }).click();
    await page.getByRole("button", { name: "Close", exact: true }).click();
    const previewButton = page.getByRole("button", {
      name: "Preview",
      exact: true,
    });
    await expect(previewButton).toHaveText("");
    await previewButton.click();
    await expect(preview).toBeVisible();
    await expect(preview.locator("img")).toHaveAttribute(
      "alt",
      "Original page 1",
    );
    await page.getByRole("button", { name: "Close", exact: true }).click();
    const [{ id }] = await (await page.request.get("/api/docs")).json();
    expect(
      (
        await outsider.post("/api/auth/register", {
          data: { email: outsiderEmail, password },
        })
      ).ok(),
    ).toBe(true);
    expect(await (await outsider.get("/api/docs")).json()).toEqual([]);
    expect((await outsider.get(citation)).status()).toBe(404);
    expect((await outsider.delete("/api/docs/" + id)).status()).toBe(404);
    const invalid = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "Replace" }).click();
    await (
      await invalid
    ).setFiles({ ...upload(14), buffer: Buffer.from("%PDF-1.4 broken") });
    await expect(
      page.getByText("Replacement failed. Original PDF kept."),
    ).toBeVisible({ timeout: 15000 });
    expect((await page.request.get(citation)).status()).toBe(200);
    await expect(page.locator("blockquote").first()).toContainText("21 days");
    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "Replace" }).click();
    await (await chooser).setFiles(upload(14));
    await expect(page.getByText("PDF · V2")).toBeVisible();
    expect((await page.request.get(citation)).status()).toBe(404);
    await expect(page.locator("blockquote")).toHaveCount(0);
    await expect(page.getByText("2 pages · Ready")).toBeVisible();
    await page
      .getByRole("checkbox", { name: "Select Northline handbook.pdf" })
      .check();
    await ask("What is the deadline for submitting expense claims?");
    await expect(
      page.locator("blockquote").filter({ hasText: "14 days" }),
    ).toBeVisible({ timeout: 150000 });
    await frame("05-replace");
    await ask("What is the CEO's favorite planet?");
    await expect(page.getByText(/couldn’t find enough evidence/)).toBeVisible({
      timeout: 150000,
    });
    await frame("06-abstain");
    page.once("dialog", (d) => d.accept());
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(page.getByText("Start with a source")).toBeVisible();
    expect(
      (
        await page.request.get(citation.replace("/1/pages", "/2/pages"))
      ).status(),
    ).toBe(404);
    await frame("07-delete");
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page.getByText("Welcome back")).toBeVisible();
    await page.getByLabel("Email address").fill(email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.getByText("Start with a source")).toBeVisible();
  } finally {
    await outsider.dispose();
  }
});

test("a shared demo session answers a résumé name question with a page citation", async ({
  page,
  playwright,
  baseURL,
}) => {
  const options = await (await page.request.get("/api/options")).json();
  test.skip(!options.demo, "Demo access is disabled");
  await page.goto("/");
  await page.getByRole("button", { name: "Try demo" }).click();
  await expect(page.getByText("Shared demo")).toBeVisible();
  const first = await (await page.request.get("/api/me")).json();
  const upload = await page.request.post("/api/docs?name=Resume.pdf", {
    headers: { "Content-Type": "application/pdf" },
    data: resume(),
  });
  expect(upload.status()).toBe(202);
  const { id } = await upload.json();
  const other = await playwright.request.newContext({ baseURL });
  try {
    const second = await (
      await other.post("/api/auth/demo", { data: {} })
    ).json();
    expect(first.email).toBe(second.email);
    expect(await (await other.get("/api/docs")).json()).toEqual(
      expect.arrayContaining([expect.objectContaining({ id })]),
    );
    await page.reload();
    await expect(page.getByText("Shared demo")).toBeVisible();
    expect(await (await page.request.get("/api/me")).json()).toEqual(first);
    await page.getByRole("checkbox", { name: "Select Resume.pdf" }).check();
    for (const provider of options.gemini ? ["local", "gemini"] : ["local"]) {
      if (provider === "gemini")
        await page.getByRole("switch", { name: "Gemini AI" }).click();
      const reply = page.waitForResponse((r) => r.url().endsWith("/api/ask"), {
        timeout: 55000,
      });
      await page.getByLabel("Your question").fill("his name?");
      await page.getByRole("button", { name: "Ask ↗" }).click();
      const response = await reply;
      expect(response.status()).toBe(200);
      const result = await response.json();
      expect(result.sources).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            doc: id,
            page: 1,
            body: expect.stringContaining("Mira Rowan"),
          }),
        ]),
      );
      await expect(page.locator(".reply-bubble").last()).toContainText(
        "Mira Rowan",
      );
      await expect(
        page.getByRole("button", { name: "Resume.pdf · p. 1 ↗" }).last(),
      ).toBeVisible();
    }
  } finally {
    await page.request.delete("/api/docs/" + id);
    await other.dispose();
  }
});

test("a new visitor sees ready demo PDFs after logout, while a private account stays isolated", async ({
  page,
  browser,
  baseURL,
}) => {
  const options = await (await page.request.get("/api/options")).json();
  test.skip(!options.demo || options.directUploads, "Local demo only");
  const file = "Sample-" + randomUUID() + ".pdf";
  const second = await browser.newPage({ baseURL });
  await page.goto("/");
  await page.getByRole("button", { name: "Try demo" }).click();
  await expect(page.getByText(/Public demo ·/)).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Save workspace" }),
  ).toHaveCount(0);
  await page.locator("input[type=file]").setInputFiles({
    name: file,
    mimeType: "application/pdf",
    buffer: handbook(21),
  });
  await expect(page.getByLabel("Select " + file)).toBeEnabled({
    timeout: 30000,
  });
  const docs = await (await page.request.get("/api/docs")).json();
  const original = docs.find((d: { name: string }) => d.name === file);
  try {
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page.getByText("Welcome back")).toBeVisible();
    await second.goto("/");
    await second.getByRole("button", { name: "Try demo" }).click();
    await expect(second.getByLabel("Select " + file)).toBeEnabled();
    const list = await (await second.request.get("/api/docs")).json();
    expect(list).toContainEqual(original);
    const creds = {
      email: "private-" + randomUUID() + "@example.test",
      password: randomUUID(),
    };
    expect(
      (await second.request.post("/api/save-demo", { data: creds })).status(),
    ).toBe(404);
    expect(
      (await page.request.post("/api/auth/register", { data: creds })).ok(),
    ).toBe(true);
    expect(await (await page.request.get("/api/docs")).json()).toEqual([]);
    expect(
      (
        await page.request.get("/api/docs/" + original.id + "/1/pages/1")
      ).status(),
    ).toBe(404);
    expect(
      (
        await second.request.get("/api/docs/" + original.id + "/1/pages/1")
      ).status(),
    ).toBe(200);
  } finally {
    await second.request.delete("/api/docs/" + original.id);
    await second.close();
  }
});
