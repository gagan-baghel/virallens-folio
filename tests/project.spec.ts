import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { handbook } from "./pdf.ts";

test("project, standalone and combined chats preserve source isolation and history", async ({
  page,
  playwright,
  baseURL,
}) => {
  test.setTimeout(600000);
  const email = "projects-" + randomUUID() + "@example.test",
    password = randomUUID();
  await page.goto("/");
  await page.getByLabel("Email address").fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Create workspace" }).click();
  await page.getByLabel("New project").fill("Field operations");
  await page.getByRole("button", { name: "Create", exact: true }).click();
  const folder = page.getByRole("button", {
    name: "Field operations",
    exact: true,
  });
  const projectPDFs = page.getByRole("region", {
    name: "PDFs in Field operations",
  });
  const standalone = page.getByRole("region", { name: "Standalone PDFs" });
  await expect(folder).toHaveAttribute("aria-expanded", "true");
  const file = (name: string, days: number) => ({
    name,
    mimeType: "application/pdf",
    buffer: handbook(days),
  });
  await folder.click();
  await expect(folder).toHaveAttribute("aria-expanded", "false");
  const projectUpload = page.waitForEvent("filechooser");
  await page
    .getByRole("button", { name: "Upload PDFs to Field operations" })
    .click();
  await (
    await projectUpload
  ).setFiles([file("East.pdf", 21), file("West.pdf", 7)]);
  await expect(folder).toHaveAttribute("aria-expanded", "true");
  await expect(projectPDFs.getByText("2 pages · Ready")).toHaveCount(2, {
    timeout: 45000,
  });
  const standaloneUpload = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Upload standalone PDFs" }).click();
  await (
    await standaloneUpload
  ).setFiles([file("Supplement.pdf", 14), file("Outside.pdf", 99)]);
  await expect(standalone.getByText("2 pages · Ready")).toHaveCount(2, {
    timeout: 45000,
  });
  await expect(standalone.getByText("East.pdf")).toHaveCount(0);
  await folder.click();
  await expect(projectPDFs).toHaveCount(0);
  await folder.click();
  await expect(projectPDFs.getByText("East.pdf")).toBeVisible();
  const outsider = await playwright.request.newContext({ baseURL });
  const docs = (await (await page.request.get("/api/docs")).json()) as {
    id: string;
    name: string;
    project: string | null;
  }[];
  const project = docs.find((d) => d.name === "East.pdf")!.project!;
  expect(project).toBeTruthy();
  expect(docs.filter((d) => d.project === project)).toHaveLength(2);
  const question = "What is the deadline for submitting expense claims?";
  async function ask(expected: string[]) {
    const response = page.waitForResponse(
      (r) => r.url().endsWith("/api/ask") && r.request().method() === "POST",
      { timeout: 260000 },
    );
    await page.getByLabel("Your question").fill(question);
    await page.getByRole("button", { name: "Ask ↗" }).click();
    const res = await response;
    expect(res.status()).toBe(200);
    const body = await res.json();
    expect(
      [
        ...new Set<string>(body.sources.map((s: { name: string }) => s.name)),
      ].sort(),
    ).toEqual([...expected].sort());
    await expect(page.locator(".turn")).not.toContainText("99 days");
    return body.chatId as string;
  }
  async function selectProject() {
    await page
      .getByRole("button", { name: "Choose sources", exact: true })
      .click();
    const option = page.locator(".picker-project");
    await option.getByText("Field operations", { exact: true }).click();
    await option.getByRole("button", { name: "Use in chat" }).click();
  }
  try {
    await page
      .getByRole("checkbox", { name: "Select Supplement.pdf", exact: true })
      .check();
    const solo = await ask(["Supplement.pdf"]);
    await page.getByRole("button", { name: "New chat", exact: true }).click();
    await selectProject();
    await page.getByRole("button", { name: "Done", exact: true }).click();
    const folderChat = await ask(["East.pdf", "West.pdf"]);
    await page.getByRole("button", { name: "New chat", exact: true }).click();
    await selectProject();
    await page
      .getByRole("checkbox", { name: "Supplement.pdf", exact: true })
      .check();
    const included = page.getByRole("checkbox", {
      name: "East.pdf",
      exact: true,
    });
    await expect(included).toBeChecked();
    await expect(included).toBeDisabled();
    await expect(
      page.getByRole("button", { name: "Remove PDF East.pdf" }),
    ).toHaveCount(0);
    await page.getByRole("button", { name: /Chat sources/ }).click();
    await expect(
      page.getByRole("button", { name: "Remove project Field operations" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Done", exact: true }).click();
    const mixed = await ask(["East.pdf", "West.pdf", "Supplement.pdf"]);
    await page.reload();
    await expect(page.locator(".turn")).toContainText("14 days");
    await expect(page.locator("#selected-pdfs")).toContainText(
      "Field operations",
    );
    expect(
      (
        await page.request.post("/api/ask", {
          data: {
            chatId: mixed,
            question,
            scope: [docs.find((d) => d.name === "Outside.pdf")!.id],
          },
        })
      ).status(),
    ).toBe(409);
    await outsider.post("/api/auth/register", {
      data: { email: "private-" + randomUUID() + "@example.test", password },
    });
    expect((await outsider.get("/api/chats/" + mixed)).status()).toBe(404);
    expect(await (await outsider.get("/api/chats")).json()).toEqual([]);
    expect(
      (
        await outsider.post("/api/ask", { data: { question, project } })
      ).status(),
    ).toBe(404);
    await page.getByRole("button", { name: "Sign out" }).click();
    await page.getByRole("button", { name: /Already registered/ }).click();
    await page.getByLabel("Email address").fill(email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page
      .locator("form")
      .getByRole("button", { name: /Sign in/ })
      .click();
    await page.getByRole("button", { name: /Chat history/ }).click();
    await expect(page.locator(".history-row")).toHaveCount(3);
    await page.locator(".history-row").last().locator("button").first().click();
    await expect(page.locator(".turn")).toContainText("14 days");
    await expect(page.locator("#selected-pdfs")).not.toContainText(
      "Field operations",
    );
    expect((await outsider.delete("/api/projects/" + project)).status()).toBe(
      404,
    );
    page.once("dialog", (dialog) => dialog.accept());
    await page
      .getByRole("button", { name: "Delete folder Field operations" })
      .click();
    await expect(folder).toHaveCount(0);
    await expect(standalone.getByText("East.pdf")).toBeVisible();
    const saved = await (await page.request.get("/api/chats/" + mixed)).json();
    expect(saved.project).toBeNull();
    expect(saved.scope.sort()).toEqual(
      docs
        .filter((d) => d.name !== "Outside.pdf")
        .map((d) => d.id)
        .sort(),
    );
    expect(saved.turns[0].sources.length).toBeGreaterThan(0);
    await page.request.delete(
      "/api/docs/" + docs.find((d) => d.name === "East.pdf")!.id,
    );
    for (const id of [mixed, folderChat])
      expect((await page.request.get("/api/chats/" + id)).status()).toBe(404);
    expect((await page.request.get("/api/chats/" + solo)).status()).toBe(200);
  } finally {
    await outsider.dispose();
    for (const d of docs) await page.request.delete("/api/docs/" + d.id);
  }
});
