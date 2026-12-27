import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, test } from "@playwright/test";

async function callMcpTool(baseUrl, name, args) {
  const client = new Client({ name: "playwright-mcp-client", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL("/mcp", baseUrl));
  await client.connect(transport);
  try {
    return await client.callTool({ name, arguments: args });
  } finally {
    await client.close();
  }
}

async function ensureServiceWorkerControl(page) {
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    if (navigator.serviceWorker.controller) return;
    await new Promise((resolve) => {
      navigator.serviceWorker.oncontrollerchange = () => {
        navigator.serviceWorker.oncontrollerchange = null;
        resolve();
      };
    });
  });
}

test("one enhanced stack reflects both sides of an assignment", async ({ browser }) => {
  const bobContext = await browser.newContext();
  const bob = await bobContext.newPage();
  await bob.goto("/__test__/signin/1002");
  await expect(bob.locator("body")).toHaveAttribute("data-page", "task");
  await expect(bob.getByRole("heading", { name: "Funishments" })).toHaveCount(0);

  const aliceContext = await browser.newContext();
  const alice = await aliceContext.newPage();
  const cspViolations = [];
  alice.on("console", (message) => {
    if (/content security policy/i.test(message.text())) cspViolations.push(message.text());
  });
  const signInResponse = await alice.goto("/__test__/signin/1001");
  expect(signInResponse?.headers()["content-security-policy"]).toContain(
    "style-src 'self' 'unsafe-inline'",
  );
  await expect(alice.getByRole("link", { name: "New", exact: true })).toBeVisible();
  await expect(alice.getByRole("button", { name: "Sign out" })).toBeVisible();
  await expect(alice.getByRole("button", { name: "Add a funishment" })).toHaveCount(0);
  await expect(alice.locator("[data-mode-link]")).toHaveCount(2);
  await expect(alice.locator('[data-account-header] a[data-route="play"]')).toBeVisible();

  const alicePhoneContext = await browser.newContext();
  const alicePhone = await alicePhoneContext.newPage();
  const alicePhoneStreamReady = alicePhone.waitForResponse(
    (response) => new URL(response.url()).pathname === "/chat/stream" && response.status() === 200,
  );
  await alicePhone.goto("/__test__/signin/1001");
  await alicePhoneStreamReady;
  await expect(alicePhone).toHaveURL("/");
  await expect(alicePhone.locator("body")).toHaveAttribute("data-page", "task");

  await alice.getByRole("link", { name: "Chat" }).click();
  await expect(alice).toHaveURL("/chat");
  await expect(alice.locator("body")).toHaveAttribute("data-page", "chat");
  await expect(alice.locator("body")).toHaveCSS("overflow", "hidden");
  await expect(alice.locator("[data-chat-log]")).toHaveCSS("overflow-y", "auto");
  await expect(alice.locator('main > section[data-route="chat"]')).toBeVisible();
  await expect(alice.getByRole("link", { name: "New", exact: true })).toBeHidden();
  await expect(alice.locator("[data-chat-send-icon]")).toHaveText("↑");
  await alice.getByLabel("Message").fill("ping");
  await alice.getByRole("button", { name: "Send" }).click();
  await expect(alice.getByLabel("Message")).toHaveValue("");
  await expect(alice.locator('[data-chat-message][data-sender="member"]')).toHaveText("ping");
  await expect(alice.locator('[data-chat-message][data-sender="member"] p')).toHaveCSS(
    "color",
    "rgb(255, 255, 255)",
  );
  await expect(alice.locator('[data-chat-message][data-sender="avatar"]')).toHaveText("pong");
  await expect(alicePhone).toHaveURL("/chat");
  await expect(alicePhone.locator("body")).toHaveAttribute("data-page", "chat");
  await expect(alicePhone.locator('[data-chat-message][data-sender="member"]')).toHaveText("ping");
  await expect(alicePhone.locator('[data-chat-message][data-sender="avatar"]')).toHaveText("pong");

  await alicePhone.locator('[data-account-header] a[data-route="play"]').click();
  await expect(alicePhone).toHaveURL("/play");
  await expect(alicePhone.locator("body")).toHaveAttribute("data-page", "play");
  await alicePhoneContext.setOffline(true);
  await alice.getByLabel("Message").fill("Word.");
  await alice.getByLabel("Message").press("Enter");
  await expect(alice.getByLabel("Message")).toHaveValue("");
  await expect(alice.locator("[data-chat-message]")).toHaveCount(4);
  await alicePhoneContext.setOffline(false);
  await expect(alicePhone).toHaveURL("/chat");
  await expect(alicePhone.locator("body")).toHaveAttribute("data-page", "chat");
  await expect(alicePhone.locator("[data-chat-message]")).toHaveCount(4);
  await expect(alicePhone.locator("[data-chat-message] p")).toHaveText([
    "ping",
    "pong",
    "Word.",
    "Pong: Word.",
  ]);
  expect(
    await alicePhone.locator("[data-chat-log]").evaluate((log) => {
      return Math.abs(log.scrollHeight - log.scrollTop - log.clientHeight) <= 2;
    }),
  ).toBe(true);
  await alicePhoneContext.close();

  await alice.locator("[data-home]").click();
  await expect(alice).toHaveURL("/");
  await expect(alice.locator("body")).toHaveAttribute("data-page", "task");
  await expect(alice.locator('main > section[data-route="task"]')).toHaveCSS("display", "block");
  await expect(alice.getByRole("link", { name: "New", exact: true })).toBeVisible();
  const itemPageResponse = alice.waitForResponse(
    (response) => new URL(response.url()).pathname === "/items/new",
  );
  await alice.getByRole("link", { name: "New", exact: true }).click();
  const itemPageCsp = (await itemPageResponse).headers()["content-security-policy"];
  expect(itemPageCsp).toContain("style-src 'self' 'unsafe-inline'");

  await expect(alice.getByText("New funishment", { exact: true })).toHaveCount(0);
  await expect(alice.getByRole("button", { name: "Random" })).toHaveCount(0);
  await expect(alice.getByRole("link", { name: "Cancel" })).toHaveAttribute("href", "/");
  await expect(alice.getByRole("button", { name: "Assign Funishment" })).toBeVisible();
  expect(
    await alice.locator("[data-editor-actions]").evaluate((element) => {
      const cancel = element.querySelector("[data-cancel-item]");
      const save = element.querySelector("[data-save-item]");
      const note = element
        .closest("[data-item-form]")
        ?.querySelector('[data-note-field] textarea[name="note"]');
      if (
        !(cancel instanceof HTMLElement) ||
        !(save instanceof HTMLElement) ||
        !(note instanceof HTMLElement)
      ) {
        return false;
      }
      return (
        note.getBoundingClientRect().bottom <= element.getBoundingClientRect().top &&
        cancel.getBoundingClientRect().right <= save.getBoundingClientRect().left
      );
    }),
  ).toBe(true);
  await expect(alice.locator("[data-recurrence-options]")).toBeHidden();
  await expect(alice.locator('[data-text="selected-emoji"]')).not.toHaveText("");
  await expect(alice.locator("details[data-emoji-picker]")).toHaveCount(0);
  await alice.getByRole("button", { name: "Choose emoji" }).click();
  const emojiDialog = alice.locator("[data-emoji-dialog]");
  const emojiPicker = emojiDialog.locator("emoji-picker");
  await expect(emojiDialog).toBeVisible();
  expect(
    await emojiPicker.evaluate((picker) => {
      const visuallyHidden = picker.shadowRoot?.querySelector(".sr-only");
      const pickerSurface = picker.shadowRoot?.querySelector(".picker");
      if (!visuallyHidden || !pickerSurface) return null;
      return {
        hiddenPosition: getComputedStyle(visuallyHidden).position,
        surfaceDisplay: getComputedStyle(pickerSurface).display,
      };
    }),
  ).toEqual({ hiddenPosition: "absolute", surfaceDisplay: "flex" });
  await emojiPicker.getByRole("combobox", { name: "Search" }).fill("books");
  await emojiPicker.getByRole("option", { name: /books/i }).first().click();
  await expect(emojiDialog).not.toBeVisible();
  const selectedEmoji = await alice.locator('[data-text="selected-emoji"]').textContent();
  expect(selectedEmoji).toMatch(/^📚/u);
  expect(cspViolations).toEqual([]);
  await alice.getByLabel("Title").fill("Practice multiplication");
  await alice.getByLabel("Assignee").selectOption({ label: "Member 1002 (@member_1002)" });
  const repeatSelect = alice.locator('select[name="repeat"]');
  const repeatUnit = alice.locator('[data-text="repeat-unit"]');
  const recurrencePreview = alice.locator("[data-recurrence-preview-text]");
  await expect(repeatSelect.locator('option[value="once"]')).toHaveText("Until done");
  await expect(repeatSelect.locator('option[value="single-day"]')).toHaveText("That day only");
  await repeatSelect.selectOption("single-day");
  await expect(alice.locator("[data-recurrence-options]")).toBeHidden();
  await repeatSelect.selectOption("weekdays");
  await expect(alice.locator("[data-recurrence-options]")).toBeVisible();
  await expect(alice.locator("[data-interval-row]")).toBeHidden();
  await expect(alice.locator("[data-end-options]")).toBeVisible();
  await expect(recurrencePreview).toContainText("Next:");
  await repeatSelect.selectOption("weekly");
  await expect(alice.locator("[data-recurrence-options]")).toBeVisible();
  await expect(alice.locator("[data-interval-row]")).toBeVisible();
  await expect(repeatUnit).toHaveText("week");
  await expect(alice.locator('input[name="weekdays"]:checked')).toHaveCount(1);
  await repeatSelect.selectOption("monthly");
  await expect(repeatUnit).toHaveText("month");
  await alice.getByLabel("Ordinal", { exact: true }).selectOption("2");
  await expect(alice.locator('input[name="monthly_mode"][value="weekday"]')).toBeChecked();
  await repeatSelect.selectOption("yearly");
  await expect(repeatUnit).toHaveText("year");
  await expect(alice.locator("[data-yearly-options]")).toBeVisible();
  await alice.getByLabel("Yearly ordinal").selectOption("4");
  await alice.getByLabel("Yearly weekday").selectOption("TH");
  await alice.getByLabel("Yearly month").selectOption("11");
  await expect(alice.locator('input[name="yearly_mode"][value="weekday"]')).toBeChecked();
  await expect(recurrencePreview).toContainText("Nov");
  await alice.getByLabel("Occurrence count").fill("5");
  await expect(alice.locator('input[name="end_mode"][value="count"]')).toBeChecked();
  await alice.locator('input[name="end_mode"][value="never"]').check();
  await repeatSelect.selectOption("daily");
  await expect(repeatUnit).toHaveText("day");
  await alice.getByLabel("Repeat every").fill("2");
  await expect(repeatUnit).toHaveText("days");
  await alice.getByLabel("Repeat every").fill("1");
  await expect(repeatUnit).toHaveText("day");
  await expect(alice.getByLabel("Stay until done if missed")).not.toBeChecked();
  await alice.getByLabel("Stay until done if missed").check();
  await alice.getByLabel("Note").fill("Pages 42-45\nOdd problems only");
  await alice.getByRole("button", { name: "Assign Funishment" }).click();

  const aliceIncomplete = alice.locator('[data-item-row][data-status="assigner-incomplete"]');
  await expect(aliceIncomplete.getByText("Practice multiplication")).toBeVisible();
  await expect(aliceIncomplete.locator("[data-item-emoji]")).toHaveText(selectedEmoji);
  await expect(aliceIncomplete).not.toContainText("Pages 42-45");
  await expect(aliceIncomplete.locator("[data-view-note]")).toHaveCount(0);
  const editItem = aliceIncomplete.getByRole("link", {
    name: "Edit Practice multiplication",
    exact: true,
  });
  await expect(editItem).toHaveText("📝");
  const completeItem = aliceIncomplete.getByRole("button", {
    name: "Mark Practice multiplication complete",
  });
  await expect(completeItem).toBeVisible();
  const incompleteBackground = await aliceIncomplete.evaluate(
    (element) => getComputedStyle(element).backgroundColor,
  );
  // Live cross-device SSE `event: schedule` updates Bob's open board without `bob.reload()`!
  const bobIncomplete = bob.locator('[data-item-row][data-status="assigned-incomplete"]');
  await expect(bobIncomplete.getByText("Practice multiplication")).toBeVisible();
  await expect(bobIncomplete).not.toContainText("Pages 42-45");
  const bobViewNote = bobIncomplete.getByRole("link", {
    name: "View note for Practice multiplication",
    exact: true,
  });
  await expect(bobViewNote).toHaveText("🗒️");
  await bobViewNote.click();
  await expect(bob.locator("[data-item-detail-note]")).toHaveText("Pages 42-45\nOdd problems only");
  await expect(bob.locator("[data-item-detail-edit]")).toHaveCount(0);
  await bob.getByRole("link", { name: "Back" }).click();
  await expect(bob).toHaveURL("/");
  await expect(bobIncomplete.locator("[data-item-title]")).toHaveCSS("font-weight", "750");
  await expect(bobIncomplete).toHaveCSS("background-color", incompleteBackground);
  await expect(
    bob.getByRole("button", { name: "Mark Practice multiplication complete" }),
  ).toHaveCount(0);
  await expect(bob.getByRole("link", { name: "Edit Practice multiplication" })).toHaveCount(0);

  await alice.setViewportSize({ width: 390, height: 844 });
  expect(
    await aliceIncomplete.evaluate((element) => {
      const assigneeAvatar = element.querySelector('[data-avatar="assignee"]');
      const completeButton = element.querySelector("[data-complete-item]");
      const trailing = element.querySelector("[data-item-trailing]");
      const edit = element.querySelector("[data-edit-item]");
      const assignerAvatar = element.querySelector('[data-avatar="assigner"]');
      if (
        !(assigneeAvatar instanceof HTMLElement) ||
        !(completeButton instanceof HTMLElement) ||
        !(trailing instanceof HTMLElement) ||
        !(edit instanceof HTMLElement) ||
        !(assignerAvatar instanceof HTMLElement)
      ) {
        return false;
      }
      const assigneeBox = assigneeAvatar.getBoundingClientRect();
      const completeBox = completeButton.getBoundingClientRect();
      const trailingBox = trailing.getBoundingClientRect();
      const editBox = edit.getBoundingClientRect();
      const assignerBox = assignerAvatar.getBoundingClientRect();
      return (
        assigneeBox.right <= completeBox.left &&
        completeBox.right <= trailingBox.left &&
        editBox.right <= assignerBox.left &&
        editBox.width >= 44 &&
        editBox.height >= 44
      );
    }),
  ).toBe(true);
  await ensureServiceWorkerControl(alice);
  await aliceContext.setOffline(true);
  await expect(completeItem).toBeDisabled();
  await aliceContext.setOffline(false);

  await bob.setViewportSize({ width: 390, height: 844 });
  await ensureServiceWorkerControl(bob);
  await bobContext.setOffline(true);
  const avatars = bob.locator("[data-account-avatar], [data-avatar]");
  await avatars.evaluateAll((images) => {
    for (const image of images) {
      image.src = "https://tr.rbxcdn.com/funishments-unavailable-avatar.png";
    }
  });
  await expect
    .poll(() => avatars.evaluateAll((images) => images.every((image) => image.complete)))
    .toBe(true);
  expect(await avatars.evaluateAll((images) => images.map((image) => image.alt))).toEqual([
    "",
    "",
    "",
  ]);
  expect(
    await avatars.evaluateAll((images) =>
      images.map((image) => ({
        height: image.getBoundingClientRect().height,
        naturalHeight: image.naturalHeight,
        naturalWidth: image.naturalWidth,
        width: image.getBoundingClientRect().width,
      })),
    ),
  ).toEqual([
    expect.objectContaining({
      height: 36,
      naturalHeight: 128,
      naturalWidth: 128,
      width: 36,
    }),
    expect.objectContaining({
      height: 52,
      naturalHeight: 128,
      naturalWidth: 128,
      width: 52,
    }),
    expect.objectContaining({
      height: 52,
      naturalHeight: 128,
      naturalWidth: 128,
      width: 52,
    }),
  ]);
  expect(await bob.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await bobContext.setOffline(false);

  await editItem.click();
  await expect(alice.getByRole("button", { name: "Save" })).toBeVisible();
  await expect(alice.getByRole("button", { name: "Assign Funishment" })).toHaveCount(0);
  await expect(alice.locator('textarea[name="content"]')).toHaveCount(0);
  await expect(alice.getByLabel("Stay until done if missed")).toBeChecked();
  await expect(alice.getByLabel("Note")).toHaveValue("Pages 42-45\nOdd problems only");
  const practiceAlias = new URL(alice.url()).pathname.split("/")[2];
  const deleteDialog = alice.locator("[data-delete-dialog]");
  await expect(deleteDialog).toBeHidden();
  await alice.locator("[data-delete-item]").click();
  await expect(deleteDialog).toBeVisible();
  await expect(deleteDialog).toContainText("Delete Practice multiplication?");
  await deleteDialog.getByRole("button", { name: "Cancel" }).click();
  await expect(deleteDialog).toBeHidden();
  await callMcpTool(alice.url(), "set_play_deck", {
    alias: practiceAlias,
    content: [
      "What is 7 × 8?",
      "- [ ] 54",
      "  > Add two more!",
      "- [x] 56",
      "---",
      "Write one trick to remember 7 × 8:",
      '<textarea placeholder="Your trick..."></textarea>',
    ].join("\n"),
  });
  await alice.getByRole("button", { name: "Save" }).click();
  await expect(alice).toHaveURL("/");
  await aliceIncomplete.locator("[data-play-task]").click();
  await expect(alice.locator("body")).toHaveAttribute("data-page", "play");
  await expect(alice.locator("[data-play-preview]")).toContainText(
    "Read-only preview — assigned to Member 1002.",
  );
  await expect(alice.locator("[data-play-preview]")).toContainText("What is 7 × 8?");
  await expect(alice.locator("[data-play-form]")).toHaveCount(0);
  await expect(alice.locator("[data-play-reset]")).toHaveCount(0);
  await alice.locator("[data-home]").click();
  await expect(alice).toHaveURL("/");

  await bob.reload();
  const bobPlayLink = bobIncomplete.getByRole("link", {
    name: "Play Practice multiplication",
    exact: true,
  });
  await expect(bobPlayLink).toHaveText("🕹️");
  const bobPlayTaskButton = bobIncomplete.locator("[data-play-task]");
  await expect(bobPlayTaskButton).toContainText("Practice multiplication");
  await bobPlayTaskButton.click();
  await expect(bob.locator("body")).toHaveAttribute("data-page", "play");
  await expect(bob.locator("[data-play-note]")).toHaveText("Pages 42-45\nOdd problems only");
  await expect(bob.locator("[data-play-step]")).toHaveText("Card 1 of 2");
  await expect(bob.getByRole("button", { name: "54" })).not.toHaveCSS("color", "rgb(0, 0, 0)");
  await bob.getByRole("button", { name: "54" }).click();
  await expect(bob.locator("[data-play-feedback]")).toHaveText("Add two more!");
  await bob.getByRole("button", { name: "56" }).click();
  await expect(bob.locator("[data-play-step]")).toHaveText("Card 2 of 2");
  await bob.getByLabel("Your response").fill("5, 6, 7, 8 -> 56 = 7 × 8!");
  await bob.getByRole("button", { name: "Check Answer" }).click();
  await expect(bob.locator("[data-play-complete]")).toContainText("Activity Complete!");
  await expect(bob.locator("[data-play-reset]")).not.toHaveCSS("color", "rgb(0, 0, 0)");
  await bob.locator("[data-play-reset]").click();
  await expect(bob.locator("[data-play-step]")).toHaveText("Card 1 of 2");
  await bob.getByRole("button", { name: "56" }).click();
  await expect(bob.locator("[data-play-step]")).toHaveText("Card 2 of 2");
  await bob.getByLabel("Your response").fill("Replay practice!");
  await bob.getByRole("button", { name: "Check Answer" }).click();
  await expect(bob.locator("[data-play-complete]")).toContainText("Activity Complete!");
  await bob.locator("[data-play-chat-link]").click();
  await expect(bob.locator("body")).toHaveAttribute("data-page", "chat");
  // Human-assigned Play completion stays on the board and never wakes Assistant.
  await expect(bob.locator("[data-chat-message]")).toHaveCount(0);
  await bob.locator("[data-home]").click();

  await alice.reload();
  const aliceVerified = alice.locator('[data-item-row][data-status="assigner-verified"]');
  await expect(aliceVerified.getByText("Practice multiplication")).toBeVisible();
  await expect(aliceVerified.locator("[data-play-task]")).toContainText("Practice multiplication");
  await expect(aliceVerified.locator("[data-item-streak]")).toHaveText("🔥 1");
  const bobVerified = bob.locator('[data-item-row][data-status="assigned-verified"]');
  await expect(bobVerified.getByText("Practice multiplication")).toBeVisible();
  await expect(bobVerified.locator("[data-item-streak]")).toHaveText("🔥 1");

  await callMcpTool(alice.url(), "set_play_deck", {
    alias: practiceAlias,
    content: null,
  });
  await alice.reload();
  await expect(
    aliceVerified.getByRole("link", { name: "Edit Practice multiplication", exact: true }),
  ).toHaveText("📝");
  const uncompleteItem = aliceVerified.getByRole("button", {
    name: "Mark Practice multiplication incomplete",
  });
  await expect(uncompleteItem).toBeVisible();

  await uncompleteItem.click();
  await expect(aliceIncomplete.getByText("Practice multiplication")).toBeVisible();
  await bob.reload();
  await expect(bobIncomplete.getByText("Practice multiplication")).toBeVisible();
  await bob.getByRole("button", { name: "Submit Practice multiplication for approval" }).click();
  const bobSubmitted = bob.locator('[data-item-row][data-status="assigned-submitted"]');
  await expect(bobSubmitted.getByText("Practice multiplication")).toBeVisible();
  const submittedBackground = await bobSubmitted.evaluate(
    (element) => getComputedStyle(element).backgroundColor,
  );
  expect(submittedBackground).not.toBe(incompleteBackground);
  await expect(bob.locator("[data-chat-message]")).toHaveCount(0);

  // Live cross-device SSE `event: schedule` updates Alice's open board without `alice.reload()`!
  const aliceSubmitted = alice.locator('[data-item-row][data-status="assigner-submitted"]');
  await expect(aliceSubmitted.getByText("Practice multiplication")).toBeVisible();
  await aliceSubmitted
    .getByRole("button", { name: "Mark Practice multiplication complete" })
    .click();
  await expect(aliceVerified.getByText("Practice multiplication")).toBeVisible();

  await aliceVerified
    .getByRole("link", { name: "Edit Practice multiplication", exact: true })
    .click();
  await alice.getByLabel("Note").fill("");
  await alice.getByRole("button", { name: "Save" }).click();
  await expect(alice).toHaveURL("/");
  await bob.reload();
  await expect(bobVerified.locator("[data-view-note]")).toHaveCount(0);
  await aliceVerified
    .getByRole("link", { name: "Edit Practice multiplication", exact: true })
    .click();
  await alice.locator("[data-delete-item]").click();
  await expect(deleteDialog).toBeVisible();
  await deleteDialog.locator("[data-confirm-delete]").click();
  await expect(alice).toHaveURL("/");
  await expect(alice.locator("[data-item-list]").getByText("Practice multiplication")).toHaveCount(
    0,
  );
  await expect(alice.locator("[data-chat-log]")).not.toContainText("Verified");

  await aliceContext.close();
  await bobContext.close();
});

test("the installed app retains authenticated pages through a real network cut", async ({
  browser,
}) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto("/__test__/signin/1003");

  const manifest = await page.evaluate(async () => {
    const response = await fetch("/manifest.webmanifest");
    return response.json();
  });
  expect(manifest).toMatchObject({
    id: "/",
    name: "Funishments",
    short_name: "Funishments",
    start_url: "/",
    scope: "/",
    display: "standalone",
  });
  expect(manifest.icons).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ sizes: "192x192", type: "image/png" }),
      expect.objectContaining({ sizes: "512x512", purpose: "any maskable" }),
    ]),
  );

  await ensureServiceWorkerControl(page);
  await page.reload();
  await page.getByRole("link", { name: "New", exact: true }).click();
  await expect(page.getByRole("button", { name: "Assign Funishment" })).toBeEnabled();
  await page.locator("[data-home]").click();
  await expect(page.getByRole("list", { name: "Funishments" })).toBeAttached();

  await context.setOffline(true);
  await page.reload();
  await expect(page.getByText("Offline — showing saved Funishments.")).toBeVisible();
  await expect(page.getByRole("list", { name: "Funishments" })).toBeAttached();
  await page.getByRole("link", { name: "New", exact: true }).click();
  await expect(page.getByRole("button", { name: "Assign Funishment" })).toBeDisabled();
  await expect(page.locator('[data-text="selected-emoji"]')).not.toHaveText("");
  await page.getByRole("button", { name: "Choose emoji" }).click();
  const offlinePicker = page.locator("[data-emoji-dialog] emoji-picker");
  await offlinePicker.getByRole("combobox", { name: "Search" }).fill("books");
  await expect(offlinePicker.getByRole("option", { name: /books/i }).first()).toBeVisible();
  await page.getByRole("button", { name: "Close" }).click();

  await context.setOffline(false);
  await page.locator("[data-home]").click();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL("/signin");
  await context.setOffline(true);
  await page.goto("/");
  await expect(page.getByText("this page has not been saved yet")).toBeVisible();
  await expect(page.getByRole("link", { name: "New", exact: true })).toHaveCount(0);

  await context.setOffline(false);
  await context.close();
});
