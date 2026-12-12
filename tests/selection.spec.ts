import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { handbook } from "./pdf.ts";

test("new chats require explicit sources and exclude conflicting unselected PDFs", async ({
  page,
}) => {
  test.setTimeout(420000);
  const email = "scope-" + randomUUID() + "@example.test";
  await page.route("**/api/options", (route) =>
    route.fulfill({
      json: {
        demo: false,
        gemini: false,
        directUploads: false,
        maxBytes: 10_000_000,
      },
    }),
  );
  await page.goto("/");
  await page.getByRole("button", { name: /Create account/ }).click();
  await page.getByLabel("Email address").fill(email);
  await page.getByLabel("Password", { exact: true }).fill(randomUUID());
  await page.getByRole("button", { name: "Create workspace" }).click();
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
  const gemini = page.getByRole("switch", { name: "Gemini AI" });
  await expect(gemini).toBeDisabled();
  await expect(gemini).toHaveAttribute("aria-checked", "false");
  const policies = [
    ["North.pdf", 21],
    ["South.pdf", 14],
    ["West.pdf", 99],
  ] as const;
  const ids: string[] = [];
  for (const [name, days] of policies) {
    const upload = await page.request.post("/api/docs?name=" + name, {
      headers: { "Content-Type": "application/pdf" },
      data: handbook(days),
    });
    expect(upload.status()).toBe(202);
    ids.push((await upload.json()).id);
  }
  try {
    await expect(page.getByText("2 pages · Ready")).toHaveCount(3, {
      timeout: 30000,
    });
    const input = page.getByLabel("Your question");
    await page.getByRole("button", { name: /Chat sources/ }).click();
    const list = page.locator("#selected-pdfs");
    const question = "What is the deadline for submitting expense claims?";
    await input.click();
    await expect(input).toBeFocused();
    await input.fill(question);
    await expect(page.getByRole("button", { name: "Ask ↗" })).toBeDisabled();
    for (const scope of [undefined, null, [], [ids[0], "unknown"]]) {
      const response = await page.request.post("/api/ask", {
        data: { question, scope },
      });
      expect(response.status()).toBe(
        Array.isArray(scope) && scope.length ? 409 : 400,
      );
    }
    const choose = (name: string) =>
      page
        .getByRole("checkbox", { name: "Select " + name, exact: true })
        .check();
    async function ask() {
      const response = page.waitForResponse(
        (r) => r.url().endsWith("/api/ask") && r.request().method() === "POST",
        { timeout: 220000 },
      );
      await input.fill(question);
      await page.getByRole("button", { name: "Ask ↗" }).click();
      const res = await response;
      expect(res.ok()).toBeTruthy();
      return (await res.json()).sources as { doc: string; body: string }[];
    }
    await choose("North.pdf");
    await expect(input).toHaveValue(question);
    await expect(list).toContainText("North.pdf");
    await expect(list).not.toContainText("South.pdf");
    const one = await ask();
    expect([...new Set(one.map((s) => s.doc))]).toEqual([ids[0]]);
    await expect(page.locator(".turn")).toContainText("21 days");
    await expect(page.locator(".turn")).not.toContainText("99 days");
    await page.getByRole("button", { name: "New chat", exact: true }).click();
    await expect(page.locator(".turn")).toHaveCount(0);
    await expect(input).toBeEnabled();
    await expect(input).toHaveValue("");
    await expect(page.locator("input[type=checkbox]:checked")).toHaveCount(0);
    await expect(page.locator(".doc")).toHaveCount(3);
    await choose("North.pdf");
    await choose("South.pdf");
    await expect(list).toContainText("North.pdf");
    await expect(list).toContainText("South.pdf");
    await expect(list).not.toContainText("West.pdf");
    const both = await ask();
    expect([...new Set(both.map((s) => s.doc))].sort()).toEqual(
      ids.slice(0, 2).sort(),
    );
    await expect(page.locator(".turn")).toContainText("21 days");
    await expect(page.locator(".turn")).toContainText("14 days");
    await expect(page.locator(".turn")).not.toContainText("99 days");
    await expect(page.locator(".turn")).not.toContainText("West.pdf");
  } finally {
    for (const id of ids) await page.request.delete("/api/docs/" + id);
  }
});

test("New chat discards a pending reply and preserves the uploaded PDF", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: /Create account/ }).click();
  await page
    .getByLabel("Email address")
    .fill("reset-" + randomUUID() + "@example.test");
  await page.getByLabel("Password", { exact: true }).fill(randomUUID());
  await page.getByRole("button", { name: "Create workspace" }).click();
  await page.getByRole("heading", { name: "Start with a source" }).waitFor();
  await page.locator("input[type=file]").setInputFiles({
    name: "Pending.pdf",
    mimeType: "application/pdf",
    buffer: handbook(21),
  });
  const checkbox = page.getByRole("checkbox", {
    name: "Select Pending.pdf",
    exact: true,
  });
  await checkbox.check();
  const received = page.waitForRequest((r) => r.url().endsWith("/api/ask"));
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/ask", async (route) => {
    await hold;
    await route.fulfill({ json: { sources: [] } }).catch(() => {
      /* The original fetch was aborted. */
    });
  });
  await page.getByLabel("Your question").fill("Check my policy");
  await page.getByRole("button", { name: "Ask ↗" }).click();
  await received;
  try {
    await expect(page.locator(".question-bubble")).toHaveText(
      "Check my policy",
    );
    await expect(page.getByLabel("Your question")).toHaveValue("");
    await page.getByRole("button", { name: "New chat", exact: true }).click();
    await expect(checkbox).not.toBeChecked();
    await expect(page.getByLabel("Your question")).toBeEnabled();
  } finally {
    release();
  }
  await page.unrouteAll({ behavior: "wait" });
  await expect(page.locator(".turn")).toHaveCount(0);
  await expect(page.getByRole("status")).toHaveCount(0);
  await checkbox.check();
  const draft = page.getByLabel("Your question");
  await expect(draft).toBeEnabled();
  await page.route(
    "**/api/ask",
    (route) =>
      route.fulfill({
        status: 503,
        json: { error: "Please try again." },
      }),
    { times: 1 },
  );
  await draft.fill("Retry this question");
  await page.getByRole("button", { name: "Ask ↗" }).click();
  await expect(
    page.getByRole("alert").filter({ hasText: "Please try again." }),
  ).toBeVisible();
  await expect(draft).toHaveValue("Retry this question");
  await expect(page.locator(".turn")).toHaveCount(0);
  const [{ id }] = await (await page.request.get("/api/docs")).json();
  await page.request.delete("/api/docs/" + id);
});
