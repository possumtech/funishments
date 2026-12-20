import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import SqlRite from "@possumtech/sqlrite";
import { AuthorizationError, InputError, NotFoundError } from "../errors.ts";
import Planner from "./Planner.ts";

const TODAY = "2026-08-23";
const CLOCK = () => new Date("2026-08-23T16:00:00.000Z");

describe("Planner", () => {
  let db: SqlRite;
  let planner: Planner;
  let alice: Awaited<ReturnType<Planner["enrollMember"]>>;
  let bob: Awaited<ReturnType<Planner["enrollMember"]>>;
  let charlie: Awaited<ReturnType<Planner["enrollMember"]>>;

  beforeEach(async () => {
    db = await SqlRite.open({
      path: ":memory:",
      dir: ["migrations", "src"],
      enableForeignKeyConstraints: true,
    });
    planner = new Planner({ db, clock: CLOCK, randomEmoji: () => "🎲" });
    alice = await planner.enrollMember({
      subject: "1001",
      username: "alice",
      displayName: "Alice",
      avatarUrl: "https://example.test/alice.png",
    });
    bob = await planner.enrollMember({
      subject: "1002",
      username: "bob",
      displayName: "Bob",
      avatarUrl: "https://example.test/bob.png",
    });
    charlie = await planner.enrollMember({
      subject: "1003",
      username: "charlie",
      displayName: "Charlie",
      avatarUrl: null,
    });
  });

  afterEach(async () => {
    await db.close();
  });

  test("shows one item to its assignee and assigner but nobody else", async () => {
    await planner.createItem(alice.id, {
      title: "Read chapter five",
      emoji: "📖",
      assigneeId: bob.id,
      startsOn: TODAY,
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });

    assert.deepEqual(
      (await planner.today(alice.id)).map(({ title, status }) => ({ title, status })),
      [{ title: "Read chapter five", status: "assigner-incomplete" }],
    );
    assert.deepEqual(
      (await planner.today(bob.id)).map(({ title, status }) => ({ title, status })),
      [{ title: "Read chapter five", status: "assigned-incomplete" }],
    );
    assert.deepEqual(await planner.today(charlie.id), []);
  });

  test("only the immutable assigner can complete or uncomplete today's occurrence", async () => {
    const item = await planner.createItem(alice.id, {
      title: "Practice multiplication",
      emoji: "✖️",
      assigneeId: bob.id,
      startsOn: TODAY,
      recurrence: { repeat: "daily", interval: 1, weekdays: [] },
    });

    await assert.rejects(() => planner.completeToday(bob.id, item.id), AuthorizationError);
    await assert.rejects(() => planner.completeToday(charlie.id, item.id), AuthorizationError);
    assert.equal(await db.getItemCompletion.get({ itemId: item.id, occursOn: TODAY }), undefined);
    await planner.completeToday(alice.id, item.id);
    await planner.completeToday(alice.id, item.id);

    const completion = await db.getItemCompletion.get<{ completed_by: number }>({
      itemId: item.id,
      occursOn: TODAY,
    });
    assert.equal(completion?.completed_by, alice.id);

    assert.deepEqual(
      (await planner.today(alice.id)).map(({ status, canComplete, canUncomplete }) => ({
        status,
        canComplete,
        canUncomplete,
      })),
      [{ status: "assigner-verified", canComplete: false, canUncomplete: true }],
    );
    assert.deepEqual(
      (await planner.today(bob.id)).map(({ status, canComplete, canUncomplete }) => ({
        status,
        canComplete,
        canUncomplete,
      })),
      [{ status: "assigned-verified", canComplete: false, canUncomplete: false }],
    );

    await assert.rejects(() => planner.uncompleteToday(bob.id, item.id), AuthorizationError);
    await assert.rejects(() => planner.uncompleteToday(charlie.id, item.id), AuthorizationError);
    await planner.uncompleteToday(alice.id, item.id);
    await planner.uncompleteToday(alice.id, item.id);
    assert.equal(await db.getItemCompletion.get({ itemId: item.id, occursOn: TODAY }), undefined);

    assert.deepEqual(
      (await planner.today(alice.id)).map(({ status, canComplete, canUncomplete }) => ({
        status,
        canComplete,
        canUncomplete,
      })),
      [{ status: "assigner-incomplete", canComplete: true, canUncomplete: false }],
    );

    await assert.rejects(() => planner.submitToday(alice.id, item.id), AuthorizationError);
    await assert.rejects(() => planner.submitToday(charlie.id, item.id), AuthorizationError);
    const submitted = await planner.submitToday(bob.id, item.id);
    assert.equal(submitted.submittedToday, true);
    assert.equal(submitted.status, "assigned-submitted");
    assert.equal(submitted.canSubmit, false);
    assert.equal(submitted.canUnsubmit, true);
    assert.deepEqual(
      (await planner.today(alice.id)).map(({ status, canComplete, submittedToday }) => ({
        status,
        canComplete,
        submittedToday,
      })),
      [{ status: "assigner-submitted", canComplete: true, submittedToday: true }],
    );

    const withdrawn = await planner.unsubmitToday(bob.id, item.id);
    assert.equal(withdrawn.submittedToday, false);
    assert.equal(withdrawn.status, "assigned-incomplete");
    assert.equal(withdrawn.canSubmit, true);

    await planner.submitToday(bob.id, item.id);
    await planner.completeToday(alice.id, item.id);
    const verifiedForBob = (await planner.today(bob.id))[0];
    assert.equal(verifiedForBob?.status, "assigned-verified");
    assert.equal(verifiedForBob?.submittedToday, false);
    assert.equal(verifiedForBob?.canUnsubmit, false);
    await assert.rejects(() => planner.unsubmitToday(bob.id, item.id), AuthorizationError);
  });

  test("self-assignment appears once and follows the same completion path", async () => {
    const item = await planner.createItem(alice.id, {
      title: "Plan tomorrow",
      emoji: "🗓️",
      assigneeId: alice.id,
      startsOn: TODAY,
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });

    assert.deepEqual(
      (await planner.today(alice.id)).map(({ status, canComplete, canUncomplete }) => ({
        status,
        canComplete,
        canUncomplete,
      })),
      [{ status: "assigned-incomplete", canComplete: true, canUncomplete: false }],
    );
    await planner.completeToday(alice.id, item.id);
    assert.deepEqual(
      (await planner.today(alice.id)).map(({ status, canComplete, canUncomplete }) => ({
        status,
        canComplete,
        canUncomplete,
      })),
      [{ status: "assigned-verified", canComplete: false, canUncomplete: true }],
    );
    await planner.uncompleteToday(alice.id, item.id);
    assert.deepEqual(
      (await planner.today(alice.id)).map(({ status, canComplete, canUncomplete }) => ({
        status,
        canComplete,
        canUncomplete,
      })),
      [{ status: "assigned-incomplete", canComplete: true, canUncomplete: false }],
    );
  });

  test("completion is occurrence-specific for repeating items", async () => {
    const item = await planner.createItem(alice.id, {
      title: "Feed the pets",
      emoji: "🐕",
      assigneeId: bob.id,
      startsOn: TODAY,
      recurrence: { repeat: "daily", interval: 1, weekdays: [] },
    });
    assert.equal(item.currentStreak, 0);

    await planner.completeToday(alice.id, item.id);
    assert.equal((await planner.getTask(item.id, { memberId: alice.id })).currentStreak, 1);

    const tomorrowPlanner = new Planner({
      db,
      clock: () => new Date("2026-08-24T16:00:00.000Z"),
      randomEmoji: () => "🎲",
    });

    assert.deepEqual(
      (await tomorrowPlanner.today(bob.id)).map(({ id, currentStreak }) => ({ id, currentStreak })),
      [{ id: item.id, currentStreak: 1 }],
    );

    await tomorrowPlanner.completeToday(alice.id, item.id);
    assert.equal((await tomorrowPlanner.getTask(item.id, { memberId: alice.id })).currentStreak, 2);
  });

  test("carries uncompleted one-time items forward until verified and ages them out the day after completion", async () => {
    const yesterdayPlanner = new Planner({
      db,
      clock: () => new Date("2026-08-22T16:00:00.000Z"),
      randomEmoji: () => "🎲",
    });
    const completedYesterday = await yesterdayPlanner.createItem(alice.id, {
      title: "Finished yesterday",
      emoji: "✅",
      assigneeId: bob.id,
      startsOn: "2026-08-22",
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });
    await yesterdayPlanner.completeToday(alice.id, completedYesterday.id);

    const carriedOver = await yesterdayPlanner.createItem(alice.id, {
      title: "Pay Bob 20 points",
      emoji: "💸",
      assigneeId: bob.id,
      startsOn: "2026-08-22",
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });

    const submittedYesterday = await yesterdayPlanner.createItem(alice.id, {
      title: "Submitted yesterday",
      emoji: "🟠",
      assigneeId: bob.id,
      startsOn: "2026-08-22",
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });
    await yesterdayPlanner.submitToday(bob.id, submittedYesterday.id);

    const partialPlay = await yesterdayPlanner.createTask(
      {
        title: "Two-day Quest",
        emoji: "🕹️",
        assigneeId: bob.id,
        startsOn: "2026-08-22",
        content: [
          "What is $3 \\times 4$?",
          "- [x] 12",
          "- [ ] 14",
          "---",
          "Write one fact about owls:",
          '<textarea placeholder="Fact..."></textarea>',
        ].join("\n"),
      },
      { memberId: alice.id },
    );
    await yesterdayPlanner.submitPlayAttempt(bob.id, partialPlay.id, "0");

    const futureItem = await planner.createItem(alice.id, {
      title: "Tomorrow only",
      emoji: "🔜",
      assigneeId: bob.id,
      startsOn: "2026-08-24",
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });

    // Completed yesterday one-shot ages out of Today and listTasks, while getTask preserves lastCompletedOn
    const agedOutInspection = await planner.getTask(completedYesterday.id, { admin: true });
    assert.equal(agedOutInspection.occursToday, false);
    assert.equal(agedOutInspection.verifiedToday, false);
    assert.equal(agedOutInspection.lastCompletedOn, "2026-08-22");
    assert.equal(agedOutInspection.currentStreak, 1);
    assert.equal(agedOutInspection.status, "assigner-inactive");
    await assert.rejects(() => planner.completeToday(alice.id, completedYesterday.id), InputError);
    await assert.rejects(
      () => planner.uncompleteToday(alice.id, completedYesterday.id),
      InputError,
    );

    // Uncompleted, submitted, and in-progress Play one-shots carry forward as active on 2026-08-23
    assert.deepEqual(
      (await planner.today(bob.id)).map(({ title, status, submittedToday }) => ({
        title,
        status,
        submittedToday,
      })),
      [
        { title: "Pay Bob 20 points", status: "assigned-incomplete", submittedToday: false },
        { title: "Two-day Quest", status: "assigned-incomplete", submittedToday: false },
        { title: "Submitted yesterday", status: "assigned-submitted", submittedToday: true },
      ],
    );
    assert.deepEqual(
      (await planner.today(alice.id)).map(({ title, status }) => ({ title, status })),
      [
        { title: "Submitted yesterday", status: "assigner-submitted" },
        { title: "Pay Bob 20 points", status: "assigner-incomplete" },
        { title: "Two-day Quest", status: "assigner-incomplete" },
        { title: "Tomorrow only", status: "assigner-inactive" },
      ],
    );

    // Bob can withdraw and re-submit a carried-over submission, and Alice can verify it
    const withdrawn = await planner.unsubmitToday(bob.id, submittedYesterday.id);
    assert.equal(withdrawn.submittedToday, false);
    await planner.submitToday(bob.id, submittedYesterday.id);
    await planner.completeToday(alice.id, submittedYesterday.id);

    // Bob resumes the carried-over Play deck on Card 2 of 2 and completes it on 2026-08-23
    const resumedPlay = await planner.getPlayTask(bob.id, partialPlay.id);
    assert.equal(resumedPlay.play?.activeCard?.index, 1);
    const finishedPlay = await planner.submitPlayAttempt(
      bob.id,
      partialPlay.id,
      "Owls fly silently thanks to serrated wing feathers.",
    );
    assert.equal(finishedPlay.verifiedToday, true);
    assert.equal(finishedPlay.lastCompletedOn, TODAY);
    assert.equal(finishedPlay.currentStreak, 1);

    // Alice completes carriedOver on 2026-08-23; it stays visible in Verified all day and allows undo
    await planner.completeToday(alice.id, carriedOver.id);
    const verifiedCarriedOver = await planner.getTask(carriedOver.id, { memberId: alice.id });
    assert.equal(verifiedCarriedOver.occursToday, true);
    assert.equal(verifiedCarriedOver.verifiedToday, true);
    assert.equal(verifiedCarriedOver.lastCompletedOn, TODAY);
    assert.equal(verifiedCarriedOver.currentStreak, 1);
    assert.equal(verifiedCarriedOver.canUncomplete, true);
    await planner.uncompleteToday(alice.id, carriedOver.id);
    assert.equal((await planner.getTask(carriedOver.id, { admin: true })).verifiedToday, false);
    await planner.completeToday(alice.id, carriedOver.id);

    await assert.rejects(() => planner.completeToday(alice.id, futureItem.id), InputError);
    await assert.rejects(() => planner.uncompleteToday(alice.id, futureItem.id), InputError);

    // On 2026-08-24, all one-shots verified on 2026-08-23 age out of Today and listTasks, while futureItem activates
    const tomorrowPlanner = new Planner({
      db,
      clock: () => new Date("2026-08-24T16:00:00.000Z"),
      randomEmoji: () => "🎲",
    });
    assert.deepEqual(
      (await tomorrowPlanner.today(bob.id)).map(({ title, status }) => ({ title, status })),
      [{ title: "Tomorrow only", status: "assigned-incomplete" }],
    );
    assert.deepEqual(
      (await tomorrowPlanner.listTasks({}, { admin: true })).map(({ title }) => title),
      ["Tomorrow only"],
    );
    const inspectedQuestTomorrow = await tomorrowPlanner.getTask(partialPlay.id, { admin: true });
    assert.equal(inspectedQuestTomorrow.occursToday, false);
    assert.equal(inspectedQuestTomorrow.verifiedToday, false);
    assert.equal(inspectedQuestTomorrow.lastCompletedOn, TODAY);
    assert.equal(
      inspectedQuestTomorrow.play?.cards[1]?.response,
      "Owls fly silently thanks to serrated wing feathers.",
    );
  });

  test("repeating habits expire daily without carrying over submissions or partial Play attempts", async () => {
    const yesterdayPlanner = new Planner({
      db,
      clock: () => new Date("2026-08-22T16:00:00.000Z"),
      randomEmoji: () => "🎲",
    });
    const dailyChore = await yesterdayPlanner.createItem(alice.id, {
      title: "Make bed",
      emoji: "🛏️",
      assigneeId: bob.id,
      startsOn: "2026-08-22",
      recurrence: { repeat: "daily", interval: 1, weekdays: [] },
    });
    await yesterdayPlanner.submitToday(bob.id, dailyChore.id);

    const dailyPlay = await yesterdayPlanner.createTask(
      {
        title: "Daily mental math",
        emoji: "🧮",
        assigneeId: bob.id,
        startsOn: "2026-08-22",
        recurrence: { repeat: "daily", interval: 1, weekdays: [] },
        content: ["Card 1\n- [x] Yes\n- [ ] No", "---", "Card 2\n- [x] Done\n- [ ] Not yet"].join(
          "\n",
        ),
      },
      { memberId: alice.id },
    );
    await yesterdayPlanner.submitPlayAttempt(bob.id, dailyPlay.id, "0");

    const saturdayHabit = await yesterdayPlanner.createItem(alice.id, {
      title: "Saturday yard work",
      emoji: "🌿",
      assigneeId: bob.id,
      startsOn: "2026-08-22",
      recurrence: { repeat: "weekly", interval: 1, weekdays: ["SA"] },
    });

    const bobToday = await planner.today(bob.id);
    assert.deepEqual(
      bobToday.map(({ title, submittedToday }) => ({ title, submittedToday })),
      [
        { title: "Make bed", submittedToday: false },
        { title: "Daily mental math", submittedToday: false },
      ],
    );
    const bobDailyPlay = await planner.getPlayTask(bob.id, dailyPlay.id);
    assert.equal(bobDailyPlay.play?.activeCard?.index, 0);
    await assert.rejects(() => planner.completeToday(alice.id, saturdayHabit.id), InputError);
  });

  test("orders uncompleted today above verified today, sorts by assignee identity, and parks inactive last", async () => {
    await planner.createItem(bob.id, {
      title: "Assigned incomplete",
      emoji: "1️⃣",
      assigneeId: alice.id,
      startsOn: TODAY,
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });
    const assignedSubmitted = await planner.createItem(bob.id, {
      title: "Assigned submitted",
      emoji: "🟠",
      assigneeId: alice.id,
      startsOn: TODAY,
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });
    await planner.submitToday(alice.id, assignedSubmitted.id);
    const assignedVerified = await planner.createItem(charlie.id, {
      title: "Assigned verified",
      emoji: "2️⃣",
      assigneeId: alice.id,
      startsOn: TODAY,
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });
    await planner.completeToday(charlie.id, assignedVerified.id);
    await planner.createItem(alice.id, {
      title: "Charlie incomplete",
      emoji: "🇨",
      assigneeId: charlie.id,
      startsOn: TODAY,
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });
    await planner.createItem(alice.id, {
      title: "Bob incomplete",
      emoji: "3️⃣",
      assigneeId: bob.id,
      startsOn: TODAY,
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });
    const charlieSubmitted = await planner.createItem(alice.id, {
      title: "Charlie submitted",
      emoji: "🟨",
      assigneeId: charlie.id,
      startsOn: TODAY,
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });
    await planner.submitToday(charlie.id, charlieSubmitted.id);
    const bobSubmitted = await planner.createItem(alice.id, {
      title: "Bob submitted",
      emoji: "🟧",
      assigneeId: bob.id,
      startsOn: TODAY,
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });
    await planner.submitToday(bob.id, bobSubmitted.id);
    const charlieVerified = await planner.createItem(alice.id, {
      title: "Charlie verified",
      emoji: "✅",
      assigneeId: charlie.id,
      startsOn: TODAY,
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });
    await planner.completeToday(alice.id, charlieVerified.id);
    const bobVerified = await planner.createItem(alice.id, {
      title: "Bob verified",
      emoji: "4️⃣",
      assigneeId: bob.id,
      startsOn: TODAY,
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });
    await planner.completeToday(alice.id, bobVerified.id);
    await planner.createItem(alice.id, {
      title: "Charlie inactive",
      emoji: "💤",
      assigneeId: charlie.id,
      startsOn: "2026-08-24",
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });
    await planner.createItem(alice.id, {
      title: "Bob inactive",
      emoji: "5️⃣",
      assigneeId: bob.id,
      startsOn: "2026-08-24",
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });
    await planner.createItem(alice.id, {
      title: "Self inactive",
      emoji: "🗓️",
      assigneeId: alice.id,
      startsOn: "2026-08-24",
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });
    await planner.createItem(alice.id, {
      title: "Self assigned",
      emoji: "6️⃣",
      assigneeId: alice.id,
      startsOn: TODAY,
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });

    assert.deepEqual(
      (await planner.today(alice.id)).map(({ title, status }) => ({ title, status })),
      [
        { title: "Assigned incomplete", status: "assigned-incomplete" },
        { title: "Self assigned", status: "assigned-incomplete" },
        { title: "Assigned submitted", status: "assigned-submitted" },
        { title: "Bob submitted", status: "assigner-submitted" },
        { title: "Charlie submitted", status: "assigner-submitted" },
        { title: "Bob incomplete", status: "assigner-incomplete" },
        { title: "Charlie incomplete", status: "assigner-incomplete" },
        { title: "Assigned verified", status: "assigned-verified" },
        { title: "Bob verified", status: "assigner-verified" },
        { title: "Charlie verified", status: "assigner-verified" },
        { title: "Self inactive", status: "assigner-inactive" },
        { title: "Bob inactive", status: "assigner-inactive" },
        { title: "Charlie inactive", status: "assigner-inactive" },
      ],
    );
  });

  test("assigner alone may edit or delete and the initial emoji can be generated", async () => {
    const item = await planner.createItem(alice.id, {
      title: "Original",
      emoji: "",
      assigneeId: bob.id,
      startsOn: TODAY,
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });
    assert.equal(item.emoji, "🎲");

    await assert.rejects(
      () =>
        planner.updateItem(bob.id, item.id, {
          title: "Changed",
          emoji: "🧪",
          assigneeId: charlie.id,
          startsOn: TODAY,
          recurrence: { repeat: "once", interval: 1, weekdays: [] },
        }),
      AuthorizationError,
    );

    const updated = await planner.updateItem(alice.id, item.id, {
      title: "Changed",
      emoji: "🧪",
      assigneeId: charlie.id,
      startsOn: TODAY,
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });
    assert.equal(updated.title, "Changed");
    assert.equal(updated.assigneeId, charlie.id);

    await assert.rejects(() => planner.deleteItem(bob.id, item.id), AuthorizationError);
    await planner.deleteItem(alice.id, item.id);
    assert.deepEqual(await planner.today(charlie.id), []);
  });

  test("refreshes presentation by stable subject and deactivates members removed from the roster", async () => {
    const refreshedAlice = await planner.enrollMember({
      subject: alice.subject,
      username: "alice_renamed",
      displayName: "Alice Renamed",
      avatarUrl: "https://example.test/alice-new.png",
    });

    assert.equal(refreshedAlice.id, alice.id);
    assert.equal(refreshedAlice.username, "alice_renamed");
    await planner.synchronizeRoster(new Set([alice.subject, charlie.subject]));

    assert.deepEqual(
      (await planner.members()).map(({ id }) => id),
      [refreshedAlice.id, charlie.id],
    );
    await assert.rejects(() => planner.member(bob.id), NotFoundError);
  });

  test("Agent administrative identity manages tasks across the roster without becoming assignable", async () => {
    const agent = await planner.agent();
    assert.equal(agent.subject, "agent:assistant");
    assert.equal(agent.displayName, "Assistant");
    assert.equal(agent.avatarUrl, "/agent.svg");

    const assignableIds = (await planner.assignableMembers()).map(({ id }) => id);
    assert.ok(!assignableIds.includes(agent.id));
    await assert.rejects(
      () => planner.createTask({ title: "Assign to Assistant", assigneeId: agent.id }),
      (error: unknown) =>
        error instanceof InputError && /list_members\.members, not Assistant/.test(error.message),
    );

    const agentTask = await planner.createTask({
      title: "Review chapter notes",
      assigneeId: bob.id,
      emoji: "📘",
    });
    assert.equal(agentTask.assigner.id, agent.id);
    assert.equal(agentTask.assigner.avatarUrl, "/agent.svg");
    assert.equal(agentTask.assignee.id, bob.id);
    assert.equal(agentTask.status, "assigned-incomplete");
    assert.equal(agentTask.occursToday, true);
    assert.equal(agentTask.verifiedToday, false);

    const aliceTask = await planner.createItem(alice.id, {
      title: "Feed the pets",
      emoji: "🥕",
      assigneeId: charlie.id,
      startsOn: TODAY,
      recurrence: { repeat: "daily", interval: 1, weekdays: [] },
    });

    const allTasks = await planner.listTasks({}, { admin: true });
    assert.equal(allTasks.length, 2);
    assert.deepEqual(
      (await planner.listTasks({ assignerId: agent.id }, { admin: true })).map(({ id }) => id),
      [agentTask.id],
    );

    const updatedAliceTask = await planner.updateTask(
      aliceTask.id,
      { title: "Feed the pets and refill water", assigneeId: bob.id },
      { admin: true },
    );
    assert.equal(updatedAliceTask.title, "Feed the pets and refill water");
    assert.equal(updatedAliceTask.assigneeId, bob.id);
    assert.equal(updatedAliceTask.recurrence.repeat, "daily");

    const completedAliceTask = await planner.completeTask(aliceTask.id, { admin: true });
    assert.equal(completedAliceTask.verifiedToday, true);
    assert.equal(completedAliceTask.status, "assigned-verified");

    const uncompletedAliceTask = await planner.uncompleteTask(aliceTask.id, { admin: true });
    assert.equal(uncompletedAliceTask.verifiedToday, false);
    assert.equal(uncompletedAliceTask.status, "assigned-incomplete");

    await planner.deleteTask(aliceTask.id, { admin: true });
    await assert.rejects(() => planner.getTask(aliceTask.id, { admin: true }), NotFoundError);
  });

  test("Play task tracks retry-until-correct cards, auto-completes on final card, and resets on uncomplete", async () => {
    const playTask = await planner.createTask(
      {
        title: "7s Multiplication Quest",
        assigneeId: bob.id,
        emoji: "🕹️",
        content: [
          "### Card 1",
          "What is $7 \\times 8$?",
          "- [ ] 54",
          "  > Count up one more 2!",
          "- [x] 56",
          "---",
          "### Card 2",
          "Write one sentence about what you learned today:",
          '<textarea placeholder="Write here..."></textarea>',
        ].join("\n"),
      },
      { memberId: alice.id },
    );

    assert.equal(playTask.hasPlay, true);
    assert.equal(playTask.canPlay, false);
    assert.equal(playTask.playUrl, `/play/${playTask.id}`);
    assert.equal(playTask.play?.totalCards, 2);
    assert.equal(playTask.play?.activeCard?.index, 0);
    assert.equal(playTask.verifiedToday, false);

    const bobView = await planner.getPlayTask(bob.id, playTask.id);
    assert.equal(bobView.canPlay, true);
    const aliceView = await planner.getPlayTask(alice.id, playTask.id);
    assert.equal(aliceView.canPlay, false);

    // Non-assignee assigner can inspect the Play task, yet cannot submit attempts or reset it
    await assert.rejects(
      () => planner.submitPlayAttempt(alice.id, playTask.id, "1"),
      AuthorizationError,
    );
    await assert.rejects(() => planner.resetPlay(alice.id, playTask.id), AuthorizationError);

    // Unrelated family member cannot play the task
    await assert.rejects(() => planner.getPlayTask(charlie.id, playTask.id), AuthorizationError);

    // Wrong first attempt on Card 1 keeps Bob on Card 1 with retry feedback
    const afterWrong = await planner.submitPlayAttempt(bob.id, playTask.id, "0");
    assert.equal(afterWrong.play?.activeCard?.index, 0);
    assert.equal(afterWrong.play?.completed, false);
    assert.equal(afterWrong.play?.activeCard?.feedbackHtml, "<p>Count up one more 2!</p>");
    assert.equal(afterWrong.verifiedToday, false);

    // Correct retry advances Bob to Card 2
    const afterCorrect = await planner.submitPlayAttempt(bob.id, playTask.id, "1");
    assert.equal(afterCorrect.play?.activeCard?.index, 1);
    assert.equal(afterCorrect.play?.completed, false);
    assert.equal(afterCorrect.verifiedToday, false);

    // Submitting final free-text card completes the Play deck AND marks today's occurrence verified
    const afterFinish = await planner.submitPlayAttempt(
      bob.id,
      playTask.id,
      "7 times 8 is 56 because 7 times 4 doubled is 56!",
    );
    assert.equal(afterFinish.play?.completed, true);
    assert.equal(afterFinish.play?.firstTryScore, 0);
    assert.equal(afterFinish.play?.gradableCards, 1);
    assert.equal(
      afterFinish.play?.cards[1]?.response,
      "7 times 8 is 56 because 7 times 4 doubled is 56!",
    );
    assert.equal(afterFinish.verifiedToday, true);
    assert.equal(afterFinish.status, "assigned-verified");

    // "Play again" (resetPlay) clears today's attempts for practice while preserving verification
    const afterReplayReset = await planner.resetPlay(bob.id, playTask.id);
    assert.equal(afterReplayReset.verifiedToday, true);
    assert.equal(afterReplayReset.play?.completed, false);
    assert.equal(afterReplayReset.play?.activeCard?.index, 0);

    // Uncompleting the task resets today's Play attempts AND clears verification so the assignee can redo it
    const afterUncomplete = await planner.uncompleteTask(playTask.id, { admin: true });
    assert.equal(afterUncomplete.verifiedToday, false);
    assert.equal(afterUncomplete.play?.completed, false);
    assert.equal(afterUncomplete.play?.activeCard?.index, 0);
  });

  test("off-day Play tasks reject attempts and reassigning an item clears stale submissions", async () => {
    const futureSelfPlay = await planner.createTask(
      {
        title: "Tomorrow Reading",
        assigneeId: alice.id,
        startsOn: "2026-08-24",
        content: "Read chapter 1.",
      },
      { memberId: alice.id },
    );
    assert.equal(futureSelfPlay.occursToday, false);
    assert.equal(futureSelfPlay.canPlay, false);
    await assert.rejects(
      () => planner.submitPlayAttempt(alice.id, futureSelfPlay.id, "continue"),
      InputError,
    );

    const chore = await planner.createTask(
      {
        title: "Feed the cat",
        assigneeId: bob.id,
      },
      { memberId: alice.id },
    );
    const submitted = await planner.submitToday(bob.id, chore.id);
    assert.equal(submitted.submittedToday, true);

    const reassigned = await planner.updateTask(
      chore.id,
      { assigneeId: charlie.id },
      { memberId: alice.id },
    );
    assert.equal(reassigned.assignee.id, charlie.id);
    assert.equal(reassigned.submittedToday, false);
  });

  test("bounded repeating items age off Today and listTasks after their final occurrence and support yearly ordinals", async () => {
    let now = new Date("2026-08-23T16:00:00.000Z");
    const timedPlanner = new Planner({ db, clock: () => now, randomEmoji: () => "🎲" });

    const countTask = await timedPlanner.createTask(
      {
        title: "Two-day stretch",
        assigneeId: bob.id,
        startsOn: "2026-08-23",
        recurrence: { repeat: "daily", count: 2 },
      },
      { memberId: alice.id },
    );
    assert.equal(countTask.rrule, "FREQ=DAILY;COUNT=2");

    const untilTask = await timedPlanner.createTask(
      {
        title: "Short camp",
        assigneeId: bob.id,
        startsOn: "2026-08-23",
        recurrence: { repeat: "daily", until: "2026-08-24" },
      },
      { memberId: alice.id },
    );
    assert.equal(untilTask.rrule, "FREQ=DAILY;UNTIL=20260824T235959Z");

    const mothersDay = await timedPlanner.createTask(
      {
        title: "Mother's Day card",
        assigneeId: bob.id,
        startsOn: "2026-08-23",
        recurrence: {
          repeat: "yearly",
          yearlyMonth: 5,
          yearlyOrdinal: 2,
          yearlyWeekday: "SU",
        },
      },
      { memberId: alice.id },
    );
    assert.equal(mothersDay.rrule, "FREQ=YEARLY;BYMONTH=5;BYDAY=SU;BYSETPOS=2");
    assert.equal(mothersDay.occursToday, false);

    // Day 1 (2026-08-23): both bounded tasks occur for assignee Bob; assigner Alice also sees future Mother's Day as inactive.
    assert.deepEqual((await timedPlanner.today(bob.id)).map((item) => item.title).sort(), [
      "Short camp",
      "Two-day stretch",
    ]);
    assert.deepEqual(
      (await timedPlanner.today(alice.id)).map((item) => ({
        title: item.title,
        status: item.status,
      })),
      [
        { title: "Two-day stretch", status: "assigner-incomplete" },
        { title: "Short camp", status: "assigner-incomplete" },
        { title: "Mother's Day card", status: "assigner-inactive" },
      ],
    );
    assert.deepEqual((await timedPlanner.listTasks()).map((task) => task.title).sort(), [
      "Mother's Day card",
      "Short camp",
      "Two-day stretch",
    ]);

    // Day 2 (2026-08-24): final scheduled day for both bounded tasks.
    now = new Date("2026-08-24T16:00:00.000Z");
    assert.deepEqual((await timedPlanner.today(bob.id)).map((item) => item.title).sort(), [
      "Short camp",
      "Two-day stretch",
    ]);
    assert.deepEqual((await timedPlanner.listTasks()).map((task) => task.title).sort(), [
      "Mother's Day card",
      "Short camp",
      "Two-day stretch",
    ]);

    // Day 3 (2026-08-25): both bounded tasks are exhausted and age off Today (even for assigner Alice)
    // and listTasks, while getTask(id) still resolves them.
    now = new Date("2026-08-25T16:00:00.000Z");
    assert.deepEqual(await timedPlanner.today(bob.id), []);
    assert.deepEqual(
      (await timedPlanner.today(alice.id)).map((item) => ({
        title: item.title,
        status: item.status,
      })),
      [{ title: "Mother's Day card", status: "assigner-inactive" }],
    );
    assert.deepEqual(
      (await timedPlanner.listTasks()).map((task) => task.title),
      ["Mother's Day card"],
    );
    const resolvedCount = await timedPlanner.getTask(countTask.id);
    const resolvedUntil = await timedPlanner.getTask(untilTask.id);
    assert.equal(resolvedCount.occursToday, false);
    assert.equal(resolvedUntil.occursToday, false);

    // Next Mother's Day (2027-05-09): yearly ordinal occurs on Today for both Bob and Alice.
    now = new Date("2027-05-09T16:00:00.000Z");
    assert.deepEqual(
      (await timedPlanner.today(bob.id)).map((item) => item.title),
      ["Mother's Day card"],
    );
    assert.deepEqual(
      (await timedPlanner.today(alice.id)).map((item) => ({
        title: item.title,
        status: item.status,
      })),
      [{ title: "Mother's Day card", status: "assigner-incomplete" }],
    );
  });

  test("single-day items occur only on their assigned date without carryover while once items carry over until done", async () => {
    let now = new Date("2026-08-23T16:00:00.000Z");
    const timedPlanner = new Planner({ db, clock: () => now, randomEmoji: () => "🎲" });

    const singleDay = await timedPlanner.createTask(
      {
        title: "Spirit Day jersey",
        assigneeId: bob.id,
        startsOn: "2026-08-23",
        recurrence: { repeat: "single-day" },
      },
      { memberId: alice.id },
    );
    const untilDone = await timedPlanner.createTask(
      {
        title: "Clean desk",
        assigneeId: bob.id,
        startsOn: "2026-08-23",
        recurrence: { repeat: "once" },
      },
      { memberId: alice.id },
    );
    assert.equal(singleDay.rrule, "FREQ=DAILY;COUNT=1");
    assert.equal(singleDay.recurrence.repeat, "single-day");
    assert.equal(untilDone.rrule, null);
    assert.equal(untilDone.recurrence.repeat, "once");

    // Day 1: both occur today.
    assert.deepEqual(
      (await timedPlanner.today(bob.id)).map((item) => item.title),
      ["Spirit Day jersey", "Clean desk"],
    );

    // Day 2: uncompleted single-day item expires and ages off Today + listTasks; until-done carries over.
    now = new Date("2026-08-24T16:00:00.000Z");
    assert.deepEqual(
      (await timedPlanner.today(bob.id)).map((item) => item.title),
      ["Clean desk"],
    );
    assert.deepEqual(
      (await timedPlanner.today(alice.id)).map((item) => item.title),
      ["Clean desk"],
    );
    assert.deepEqual(
      (await timedPlanner.listTasks()).map((task) => task.title),
      ["Clean desk"],
    );
    const expired = await timedPlanner.getTask(singleDay.id);
    assert.equal(expired.occursToday, false);
    assert.equal(expired.recurrence.repeat, "single-day");

    // Switching a single-day task to daily drops COUNT=1 instead of staying capped at 1 occurrence.
    const promoted = await timedPlanner.updateTask(
      singleDay.id,
      { recurrence: { repeat: "daily" } },
      { memberId: alice.id },
    );
    assert.equal(promoted.rrule, "FREQ=DAILY");
    assert.equal(promoted.occursToday, true);
  });

  test("stores optional plain-text task notes visible to assigner and assignee without resetting progress", async () => {
    const created = await planner.createItem(alice.id, {
      title: "Math practice",
      emoji: "➗",
      note: "  Pages 42-45\r\nOdd problems only  ",
      assigneeId: bob.id,
      startsOn: TODAY,
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });
    assert.equal(created.note, "Pages 42-45\nOdd problems only");

    const bobToday = await planner.today(bob.id);
    assert.equal(bobToday[0]?.note, "Pages 42-45\nOdd problems only");

    await planner.submitToday(bob.id, created.id);

    // Omitting note on partial updateTask preserves it; editing note preserves submission.
    const preserved = await planner.updateTask(
      created.id,
      { title: "Math drills" },
      { memberId: alice.id },
    );
    assert.equal(preserved.note, "Pages 42-45\nOdd problems only");
    assert.equal(preserved.submittedToday, true);

    const edited = await planner.updateItem(alice.id, created.id, {
      title: "Math drills",
      emoji: "➗",
      note: "Even problems instead",
      assigneeId: bob.id,
      startsOn: TODAY,
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });
    assert.equal(edited.note, "Even problems instead");
    assert.equal(edited.submittedToday, true);

    const cleared = await planner.updateItem(alice.id, created.id, {
      title: "Math drills",
      emoji: "➗",
      note: "   ",
      assigneeId: bob.id,
      startsOn: TODAY,
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });
    assert.equal(cleared.note, null);
    assert.equal(cleared.submittedToday, true);

    await assert.rejects(
      () => planner.updateTask(created.id, { note: "x".repeat(1001) }, { memberId: alice.id }),
      InputError,
    );
  });

  test("sticky repeating obligations carry over missed occurrences, preserve submissions across midnight, and track cycle streaks", async () => {
    let now = new Date("2026-12-01T16:00:00.000Z");
    const timedPlanner = new Planner({ db, clock: () => now, randomEmoji: () => "💈" });

    const haircut = await timedPlanner.createTask(
      {
        title: "Haircut",
        assigneeId: bob.id,
        startsOn: "2026-12-01",
        recurrence: { repeat: "monthly", monthlyMode: "monthday", monthday: 1 },
        sticky: true,
      },
      { memberId: alice.id },
    );
    assert.equal(haircut.sticky, true);
    assert.equal(haircut.occursToday, true);

    // Missed on 12/1: still active on 12/2, and assignee submission persists across midnight to 12/3.
    now = new Date("2026-12-02T16:00:00.000Z");
    assert.equal((await timedPlanner.today(bob.id))[0]?.title, "Haircut");
    await timedPlanner.submitToday(bob.id, haircut.id);

    now = new Date("2026-12-03T16:00:00.000Z");
    const dec3 = (await timedPlanner.today(bob.id))[0];
    assert.equal(dec3?.status, "assigned-submitted");
    assert.equal(dec3?.submittedToday, true);

    // Verified on 12/5: stays Green on 12/5 with streak 1, then hides until 1/1.
    now = new Date("2026-12-05T16:00:00.000Z");
    await timedPlanner.completeToday(alice.id, haircut.id);
    const dec5 = (await timedPlanner.today(bob.id))[0];
    assert.equal(dec5?.status, "assigned-verified");
    assert.equal(dec5?.currentStreak, 1);
    assert.equal(dec5?.lastCompletedOn, "2026-12-05");

    now = new Date("2026-12-06T16:00:00.000Z");
    assert.deepEqual(await timedPlanner.today(bob.id), []);
    assert.equal((await timedPlanner.today(alice.id))[0]?.status, "assigner-inactive");

    // Next cycle starts 2027-01-01; completing on 2027-01-03 advances streak to 2.
    now = new Date("2027-01-02T16:00:00.000Z");
    const jan2 = (await timedPlanner.today(bob.id))[0];
    assert.equal(jan2?.status, "assigned-incomplete");
    assert.equal(jan2?.submittedToday, false);
    assert.equal(jan2?.currentStreak, 1);

    now = new Date("2027-01-03T16:00:00.000Z");
    await timedPlanner.completeToday(alice.id, haircut.id);
    assert.equal((await timedPlanner.today(bob.id))[0]?.currentStreak, 2);

    // Skipping all of February resets streak on 2027-03-01 and shows a single active row.
    now = new Date("2027-03-01T16:00:00.000Z");
    const mar1 = await timedPlanner.today(bob.id);
    assert.equal(mar1.length, 1);
    assert.equal(mar1[0]?.status, "assigned-incomplete");
    assert.equal(mar1[0]?.currentStreak, 0);

    // Bounded sticky series keeps final uncompleted occurrence until done, then ages off next day.
    const boundedSticky = await timedPlanner.createTask(
      {
        title: "Filter swap",
        assigneeId: bob.id,
        startsOn: "2027-03-01",
        recurrence: {
          repeat: "monthly",
          monthlyMode: "monthday",
          monthday: 1,
          endMode: "count",
          count: 2,
        },
        sticky: true,
      },
      { memberId: alice.id },
    );
    now = new Date("2027-04-10T16:00:00.000Z");
    assert.equal((await timedPlanner.getTask(boundedSticky.id)).occursToday, true);
    await timedPlanner.completeToday(alice.id, boundedSticky.id);
    now = new Date("2027-04-11T16:00:00.000Z");
    assert.equal(
      (await timedPlanner.listTasks()).some((task) => task.id === boundedSticky.id),
      false,
    );

    // Reject contradictory sticky flags on single-occurrence repeat modes.
    await assert.rejects(
      () =>
        timedPlanner.createTask(
          { title: "Bad once", assigneeId: bob.id, recurrence: { repeat: "once" }, sticky: false },
          { memberId: alice.id },
        ),
      InputError,
    );
    await assert.rejects(
      () =>
        timedPlanner.createTask(
          {
            title: "Bad single-day",
            assigneeId: bob.id,
            recurrence: { repeat: "single-day" },
            sticky: true,
          },
          { memberId: alice.id },
        ),
      InputError,
    );
  });

  test("enforces the daily reward cap, tomorrow pre-bank cap, and targeted single-card Play reopening", async () => {
    const first = await planner.issueReward({
      recipientId: bob.id,
      payerId: alice.id,
      amount: 200,
      title: "Plant Science Close-Reading",
      emoji: "🌱",
    });
    assert.equal(first.scheduledOn, TODAY);
    assert.equal(first.prebanked, false);
    assert.equal(first.task.assignerId, alice.id);
    assert.equal(first.task.assigneeId, alice.id);
    assert.equal(first.task.rewardRecipientId, bob.id);
    assert.equal(first.task.rewardAmount, 200);
    assert.equal(first.ledger.today.remaining, 100);

    const second = await planner.issueReward({
      recipientId: bob.id,
      payerId: alice.id,
      amount: 100,
      title: "Times Tables Sprint",
    });
    assert.equal(second.scheduledOn, TODAY);
    assert.equal(second.ledger.today.awarded, 300);
    assert.equal(second.ledger.today.remaining, 0);

    const prebanked = await planner.issueReward({
      recipientId: bob.id,
      payerId: alice.id,
      amount: 100,
      title: "Evening Bonus Activity",
    });
    assert.equal(prebanked.scheduledOn, "2026-08-24");
    assert.equal(prebanked.prebanked, true);
    assert.match(prebanked.task.title, /\(Pre-Banked\)/u);
    assert.equal(prebanked.ledger.tomorrowPrebank.awarded, 100);
    assert.equal(prebanked.ledger.tomorrowPrebank.remaining, 50);

    await assert.rejects(
      () =>
        planner.issueReward({
          recipientId: bob.id,
          payerId: alice.id,
          amount: 75,
          title: "Too much pre-bank",
        }),
      InputError,
    );
    await assert.rejects(
      () =>
        planner.issueReward({
          recipientId: bob.id,
          payerId: alice.id,
          amount: 50,
          startsOn: "2026-08-25",
          title: "Two days ahead",
        }),
      InputError,
    );

    await planner.completeToday(alice.id, first.task.id);
    const ledgerAfterSettle = (await planner.getRewardLedger(bob.id)).recipients[0];
    assert.equal(ledgerAfterSettle?.today.settled, 200);
    assert.equal(ledgerAfterSettle?.today.pending, 100);
    assert.equal(ledgerAfterSettle?.unsettledTotal, 200);

    const playDeck = await planner.createTask({
      title: "Botany Synthesis",
      assigneeId: bob.id,
      content: [
        "### Reading: Xylem & Phloem",
        "Xylem carries water upward; phloem carries sugars.",
        "---",
        "### Check 1",
        "Which tissue carries sugars?",
        "- [ ] Xylem",
        "- [x] Phloem",
        "---",
        "### Check 2: Teach It Back",
        "Explain both tissues in one sentence:",
        '<textarea placeholder="Write one full sentence..."></textarea>',
      ].join("\n"),
    });
    await planner.recordPlayCardView(bob.id, playDeck.id);
    await planner.submitPlayAttempt(bob.id, playDeck.id, "continue");
    await planner.submitPlayAttempt(bob.id, playDeck.id, "1");
    const completedDeck = await planner.submitPlayAttempt(bob.id, playDeck.id, "idk");
    assert.equal(completedDeck.verifiedToday, true);

    const bounced = await planner.reopenPlayCard(playDeck.id, {
      cardNumber: 3,
      feedback: "Please write a full sentence naming both **xylem** and **phloem**.",
    });
    assert.equal(bounced.verifiedToday, false);
    assert.equal(bounced.status, "assigned-incomplete");
    assert.equal(bounced.play?.completed, false);
    assert.equal(bounced.play?.completedCards, 2);
    assert.equal(bounced.play?.activeCard?.index, 2);
    assert.equal(bounced.play?.activeCard?.coachReopened, true);

    const reSolved = await planner.submitPlayAttempt(
      bob.id,
      playDeck.id,
      "Xylem carries water up from roots while phloem carries sugars from leaves.",
    );
    assert.equal(reSolved.verifiedToday, true);
    assert.equal(reSolved.play?.completed, true);
    assert.equal(reSolved.play?.firstTryScore, 1);
  });
});
