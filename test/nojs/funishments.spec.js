import { expect, test } from "@playwright/test";

test("the public legal notice is complete without JavaScript", async ({ page }) => {
  await page.goto("/legal");

  await expect(page).toHaveURL(/\/legal\/index\.html$/);
  await expect(page).toHaveTitle("Funishments Terms of Service and Privacy Policy");
  await expect(page.getByRole("heading", { level: 1, name: "Funishments Legal" })).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: "Terms of Service" })).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: "Privacy Policy" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Return to Funishments" })).toHaveAttribute(
    "href",
    "/signin",
  );
  await expect(page.locator("script")).toHaveCount(0);
});

test("the complete workflow remains whole without JavaScript", async ({ browser }) => {
  const bobContext = await browser.newContext({ javaScriptEnabled: false });
  const bob = await bobContext.newPage();
  await bob.goto("/__test__/signin/1002");

  const aliceContext = await browser.newContext({ javaScriptEnabled: false });
  const alice = await aliceContext.newPage();
  await alice.goto("/__test__/signin/1001");
  await expect(alice.locator("[data-mode-link]")).toHaveCount(2);
  await expect(alice.locator('[data-account-header] a[data-route="play"]')).toBeVisible();
  await alice.getByRole("link", { name: "Chat" }).click();
  await expect(alice).toHaveURL("/chat");
  await expect(alice.getByRole("link", { name: "New", exact: true })).toBeHidden();
  await alice.getByLabel("Message").fill("Hello without JS");
  await alice.getByRole("button", { name: "Send" }).click();
  await expect(alice).toHaveURL("/chat");
  await expect(alice.locator('[data-chat-message][data-sender="member"]')).toHaveText(
    "Hello without JS",
  );
  await expect(alice.locator('[data-chat-message][data-sender="avatar"]')).toHaveText(
    "Pong: Hello without JS",
  );
  await alice.locator("[data-home]").click();
  await expect(alice).toHaveURL("/");
  await alice.getByRole("link", { name: "New", exact: true }).click();

  await expect(alice.locator('input[name="emoji"]')).toHaveValue(/\S/u);
  await expect(alice.locator("details[data-emoji-picker]")).toHaveCount(0);
  await expect(alice.getByRole("link", { name: "Cancel" })).toHaveAttribute("href", "/");
  await expect(alice.getByText("Recurrence options")).toBeVisible();
  await expect(alice.getByText("On days")).toBeVisible();
  await expect(alice.getByText("Monthly pattern")).toBeVisible();
  await expect(alice.getByText("Yearly pattern")).toBeVisible();
  await expect(alice.getByText("Ends")).toBeVisible();
  await expect(alice.getByLabel("Stay until done if missed")).toBeVisible();
  await alice.getByLabel("Title").fill("Read together");
  await alice.getByLabel("Assignee").selectOption({ label: "Member 1002 (@member_1002)" });
  await alice.getByLabel("Note").fill("Chapter 4 before bedtime");
  await alice.getByRole("button", { name: "Assign Funishment" }).click();

  await expect(alice).toHaveURL("/");
  const aliceIncomplete = alice.locator('[data-item-row][data-status="assigner-incomplete"]');
  await expect(aliceIncomplete).toContainText("Read together");
  await expect(aliceIncomplete).not.toContainText("Chapter 4 before bedtime");
  await expect(aliceIncomplete.locator("[data-view-note]")).toHaveCount(0);
  await expect(
    aliceIncomplete.getByRole("link", { name: "Edit Read together", exact: true }),
  ).toHaveText("📝");
  await bob.reload();
  const bobIncomplete = bob.locator('[data-item-row][data-status="assigned-incomplete"]');
  await expect(bobIncomplete).toContainText("Read together");
  await expect(bobIncomplete).not.toContainText("Chapter 4 before bedtime");
  await expect(bobIncomplete.getByRole("link", { name: "Edit Read together" })).toHaveCount(0);
  await expect(
    bobIncomplete.getByRole("button", { name: "Mark Read together complete" }),
  ).toHaveCount(0);
  const bobViewNote = bobIncomplete.getByRole("link", {
    name: "View note for Read together",
    exact: true,
  });
  await expect(bobViewNote).toHaveText("🗒️");
  await bobViewNote.click();
  await expect(bob.locator("[data-item-detail-note]")).toHaveText("Chapter 4 before bedtime");
  await expect(bob.locator("[data-item-detail-edit]")).toHaveCount(0);
  await bob.getByRole("link", { name: "Back" }).click();
  await expect(bob).toHaveURL("/");

  await aliceIncomplete.getByRole("link", { name: "Edit Read together", exact: true }).click();
  await expect(alice.getByRole("button", { name: "Save" })).toBeVisible();
  await expect(alice.getByRole("button", { name: "Assign Funishment" })).toHaveCount(0);
  await expect(alice.getByLabel("Note")).toHaveValue("Chapter 4 before bedtime");
  await alice.getByRole("link", { name: "Cancel" }).click();

  await aliceIncomplete.getByRole("button", { name: "Mark Read together complete" }).click();
  await expect(alice).toHaveURL("/");
  const aliceVerified = alice.locator('[data-item-row][data-status="assigner-verified"]');
  await expect(aliceVerified).toContainText("Read together");
  await bob.reload();
  await expect(bob.locator('[data-item-row][data-status="assigned-verified"]')).toContainText(
    "Read together",
  );

  await aliceVerified.getByRole("button", { name: "Mark Read together incomplete" }).click();
  await expect(alice).toHaveURL("/");
  await expect(aliceIncomplete).toContainText("Read together");

  await aliceIncomplete.getByRole("link", { name: "Edit Read together", exact: true }).click();
  await alice.locator("[data-delete-item]").click();
  await expect(alice).toHaveURL("/");
  await expect(alice.locator("[data-item-list]").getByText("Read together")).toHaveCount(0);
  await expect(alice.locator("[data-chat-log]")).not.toContainText("Verified");

  await aliceContext.close();
  await bobContext.close();
});
