import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import SqlRite from "@possumtech/sqlrite";
import { AuthorizationError, InputError, NotFoundError } from "../errors.ts";
import { InMemoryPlurnkWorkspace } from "../plurnk/PlurnkWorkspace.ts";
import Planner from "./Planner.ts";

const TODAY = "2026-08-23";

describe("Planner", () => {
  let currentNow: Date;
  let db: SqlRite;
  let plurnk: InMemoryPlurnkWorkspace;
  let planner: Planner;
  let alice: Awaited<ReturnType<Planner["enrollMember"]>>;
  let bob: Awaited<ReturnType<Planner["enrollMember"]>>;
  let charlie: Awaited<ReturnType<Planner["enrollMember"]>>;

  beforeEach(async () => {
    currentNow = new Date("2026-08-23T16:00:00.000Z");
    db = await SqlRite.open({
      path: ":memory:",
      dir: ["migrations", "src"],
      enableForeignKeyConstraints: true,
    });
    plurnk = new InMemoryPlurnkWorkspace({
      clock: () => currentNow,
    });
    planner = new Planner({
      db,
      plurnk,
      clock: () => currentNow,
      randomEmoji: () => "🎲",
    });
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
    await planner.createItem(alice.subject, {
      title: "Read chapter five",
      emoji: "📖",
      assigneeSubject: bob.subject,
      startsOn: TODAY,
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });

    assert.deepEqual(
      (await planner.today(alice.subject)).map(({ title, status }) => ({ title, status })),
      [{ title: "Read chapter five", status: "assigner-incomplete" }],
    );
    assert.deepEqual(
      (await planner.today(bob.subject)).map(({ title, status }) => ({ title, status })),
      [{ title: "Read chapter five", status: "assigned-incomplete" }],
    );
    assert.deepEqual(await planner.today(charlie.subject), []);
  });

  test("only the immutable assigner can complete or uncomplete today's occurrence", async () => {
    const item = await planner.createItem(alice.subject, {
      title: "Practice multiplication",
      emoji: "✖️",
      assigneeSubject: bob.subject,
      startsOn: TODAY,
      recurrence: { repeat: "daily", interval: 1, weekdays: [] },
    });

    await assert.rejects(() => planner.completeToday(bob.subject, item.id), AuthorizationError);
    await assert.rejects(() => planner.completeToday(charlie.subject, item.id), AuthorizationError);
    assert.equal(
      await db.getTaskCompletion.get({ taskAlias: item.id, occursOn: TODAY }),
      undefined,
    );
    await planner.completeToday(alice.subject, item.id);
    await planner.completeToday(alice.subject, item.id);

    const completion = await db.getTaskCompletion.get<{ completed_by_subject: string }>({
      taskAlias: item.id,
      occursOn: TODAY,
    });
    assert.equal(completion?.completed_by_subject, alice.subject);

    assert.deepEqual(
      (await planner.today(alice.subject)).map(({ status, canComplete, canUncomplete }) => ({
        status,
        canComplete,
        canUncomplete,
      })),
      [{ status: "assigner-verified", canComplete: false, canUncomplete: true }],
    );
    assert.deepEqual(
      (await planner.today(bob.subject)).map(({ status, canComplete, canUncomplete }) => ({
        status,
        canComplete,
        canUncomplete,
      })),
      [{ status: "assigned-verified", canComplete: false, canUncomplete: false }],
    );

    await assert.rejects(() => planner.uncompleteToday(bob.subject, item.id), AuthorizationError);
    await assert.rejects(
      () => planner.uncompleteToday(charlie.subject, item.id),
      AuthorizationError,
    );
    await planner.uncompleteToday(alice.subject, item.id);
    await planner.uncompleteToday(alice.subject, item.id);
    assert.equal(
      await db.getTaskCompletion.get({ taskAlias: item.id, occursOn: TODAY }),
      undefined,
    );

    assert.deepEqual(
      (await planner.today(alice.subject)).map(({ status, canComplete, canUncomplete }) => ({
        status,
        canComplete,
        canUncomplete,
      })),
      [{ status: "assigner-incomplete", canComplete: true, canUncomplete: false }],
    );

    await assert.rejects(() => planner.submitToday(alice.subject, item.id), AuthorizationError);
    await assert.rejects(() => planner.submitToday(charlie.subject, item.id), AuthorizationError);
    const submitted = await planner.submitToday(bob.subject, item.id);
    assert.equal(submitted.submittedToday, true);
    assert.equal(submitted.status, "assigned-submitted");
    assert.equal(submitted.canSubmit, false);
    assert.equal(submitted.canUnsubmit, true);
    assert.deepEqual(
      (await planner.today(alice.subject)).map(({ status, canComplete, submittedToday }) => ({
        status,
        canComplete,
        submittedToday,
      })),
      [{ status: "assigner-submitted", canComplete: true, submittedToday: true }],
    );

    const withdrawn = await planner.unsubmitToday(bob.subject, item.id);
    assert.equal(withdrawn.submittedToday, false);
    assert.equal(withdrawn.status, "assigned-incomplete");
    assert.equal(withdrawn.canSubmit, true);

    await planner.submitToday(bob.subject, item.id);
    await planner.completeToday(alice.subject, item.id);
    const verifiedForBob = (await planner.today(bob.subject))[0];
    assert.equal(verifiedForBob?.status, "assigned-verified");
    assert.equal(verifiedForBob?.submittedToday, false);
    assert.equal(verifiedForBob?.canUnsubmit, false);
    await assert.rejects(() => planner.unsubmitToday(bob.subject, item.id), AuthorizationError);
  });

  test("self-assignment appears once and follows the same completion path", async () => {
    const item = await planner.createItem(alice.subject, {
      title: "Plan tomorrow",
      emoji: "🗓️",
      assigneeSubject: alice.subject,
      startsOn: TODAY,
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });

    assert.deepEqual(
      (await planner.today(alice.subject)).map(({ status, canComplete, canUncomplete }) => ({
        status,
        canComplete,
        canUncomplete,
      })),
      [{ status: "assigned-incomplete", canComplete: true, canUncomplete: false }],
    );
    await planner.completeToday(alice.subject, item.id);
    assert.deepEqual(
      (await planner.today(alice.subject)).map(({ status, canComplete, canUncomplete }) => ({
        status,
        canComplete,
        canUncomplete,
      })),
      [{ status: "assigned-verified", canComplete: false, canUncomplete: true }],
    );
    await planner.uncompleteToday(alice.subject, item.id);
    assert.deepEqual(
      (await planner.today(alice.subject)).map(({ status, canComplete, canUncomplete }) => ({
        status,
        canComplete,
        canUncomplete,
      })),
      [{ status: "assigned-incomplete", canComplete: true, canUncomplete: false }],
    );
  });

  test("completion is occurrence-specific for repeating items", async () => {
    const item = await planner.createItem(alice.subject, {
      title: "Feed the pets",
      emoji: "🐕",
      assigneeSubject: bob.subject,
      startsOn: TODAY,
      recurrence: { repeat: "daily", interval: 1, weekdays: [] },
    });
    assert.equal(item.currentStreak, 0);

    await planner.completeToday(alice.subject, item.id);
    assert.equal(
      (await planner.getTask(item.id, { actorSubject: alice.subject })).currentStreak,
      1,
    );

    currentNow = new Date("2026-08-24T16:00:00.000Z");

    assert.deepEqual(
      (await planner.today(bob.subject)).map(({ id, currentStreak }) => ({ id, currentStreak })),
      [{ id: item.id, currentStreak: 1 }],
    );

    await planner.completeToday(alice.subject, item.id);
    assert.equal(
      (await planner.getTask(item.id, { actorSubject: alice.subject })).currentStreak,
      2,
    );
  });

  test("carries uncompleted one-time items forward until verified and ages them out the day after completion", async () => {
    currentNow = new Date("2026-08-22T16:00:00.000Z");
    const completedYesterday = await planner.createItem(alice.subject, {
      title: "Finished yesterday",
      emoji: "✅",
      assigneeSubject: bob.subject,
      startsOn: "2026-08-22",
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });
    await planner.completeToday(alice.subject, completedYesterday.id);

    const carriedOver = await planner.createItem(alice.subject, {
      title: "Pay Bob 20 points",
      emoji: "💸",
      assigneeSubject: bob.subject,
      startsOn: "2026-08-22",
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });

    const submittedYesterday = await planner.createItem(alice.subject, {
      title: "Submitted yesterday",
      emoji: "🟠",
      assigneeSubject: bob.subject,
      startsOn: "2026-08-22",
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });
    await planner.submitToday(bob.subject, submittedYesterday.id);

    const partialPlay = await planner.createTask(
      {
        title: "Two-day Quest",
        emoji: "🕹️",
        assigneeSubject: bob.subject,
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
      { actorSubject: alice.subject },
    );
    await planner.submitPlayAttempt(bob.subject, partialPlay.id, "0");

    currentNow = new Date("2026-08-23T16:00:00.000Z");
    const futureItem = await planner.createItem(alice.subject, {
      title: "Tomorrow only",
      emoji: "🔜",
      assigneeSubject: bob.subject,
      startsOn: "2026-08-24",
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });

    const agedOutInspection = await planner.getTask(completedYesterday.id, { admin: true });
    assert.equal(agedOutInspection.occursToday, false);
    assert.equal(agedOutInspection.verifiedToday, false);
    assert.equal(agedOutInspection.lastCompletedOn, "2026-08-22");
    assert.equal(agedOutInspection.currentStreak, 1);
    assert.equal(agedOutInspection.status, "assigner-inactive");
    await assert.rejects(
      () => planner.completeToday(alice.subject, completedYesterday.id),
      InputError,
    );
    await assert.rejects(
      () => planner.uncompleteToday(alice.subject, completedYesterday.id),
      InputError,
    );

    assert.deepEqual(
      (await planner.today(bob.subject)).map(({ title, status, submittedToday }) => ({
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
      (await planner.today(alice.subject)).map(({ title, status }) => ({ title, status })),
      [
        { title: "Submitted yesterday", status: "assigner-submitted" },
        { title: "Pay Bob 20 points", status: "assigner-incomplete" },
        { title: "Two-day Quest", status: "assigner-incomplete" },
        { title: "Tomorrow only", status: "assigner-inactive" },
      ],
    );

    const withdrawn = await planner.unsubmitToday(bob.subject, submittedYesterday.id);
    assert.equal(withdrawn.submittedToday, false);
    await planner.submitToday(bob.subject, submittedYesterday.id);
    await planner.completeToday(alice.subject, submittedYesterday.id);

    const resumedPlay = await planner.getPlayTask(bob.subject, partialPlay.id);
    assert.equal(resumedPlay.play?.activeCard?.index, 1);
    const finishedPlay = await planner.submitPlayAttempt(
      bob.subject,
      partialPlay.id,
      "Owls fly silently thanks to serrated wing feathers.",
    );
    assert.equal(finishedPlay.verifiedToday, true);
    assert.equal(finishedPlay.lastCompletedOn, TODAY);
    assert.equal(finishedPlay.currentStreak, 1);

    await planner.completeToday(alice.subject, carriedOver.id);
    const verifiedCarriedOver = await planner.getTask(carriedOver.id, {
      actorSubject: alice.subject,
    });
    assert.equal(verifiedCarriedOver.occursToday, true);
    assert.equal(verifiedCarriedOver.verifiedToday, true);
    assert.equal(verifiedCarriedOver.lastCompletedOn, TODAY);
    assert.equal(verifiedCarriedOver.currentStreak, 1);
    assert.equal(verifiedCarriedOver.canUncomplete, true);
    await planner.uncompleteToday(alice.subject, carriedOver.id);
    assert.equal((await planner.getTask(carriedOver.id, { admin: true })).verifiedToday, false);
    await planner.completeToday(alice.subject, carriedOver.id);

    await assert.rejects(() => planner.completeToday(alice.subject, futureItem.id), InputError);
    await assert.rejects(() => planner.uncompleteToday(alice.subject, futureItem.id), InputError);

    currentNow = new Date("2026-08-24T16:00:00.000Z");
    assert.deepEqual(
      (await planner.today(bob.subject)).map(({ title, status }) => ({ title, status })),
      [{ title: "Tomorrow only", status: "assigned-incomplete" }],
    );
    assert.deepEqual(
      (await planner.listTasks({}, { admin: true })).map(({ title }) => title),
      ["Tomorrow only"],
    );
    const inspectedQuestTomorrow = await planner.getTask(partialPlay.id, { admin: true });
    assert.equal(inspectedQuestTomorrow.occursToday, false);
    assert.equal(inspectedQuestTomorrow.verifiedToday, false);
    assert.equal(inspectedQuestTomorrow.lastCompletedOn, TODAY);
    assert.equal(
      inspectedQuestTomorrow.play?.cards[1]?.response,
      "Owls fly silently thanks to serrated wing feathers.",
    );
  });

  test("repeating habits expire daily without carrying over submissions or partial Play attempts", async () => {
    currentNow = new Date("2026-08-22T16:00:00.000Z");
    const dailyChore = await planner.createItem(alice.subject, {
      title: "Make bed",
      emoji: "🛏️",
      assigneeSubject: bob.subject,
      startsOn: "2026-08-22",
      recurrence: { repeat: "daily", interval: 1, weekdays: [] },
    });
    await planner.submitToday(bob.subject, dailyChore.id);

    const dailyPlay = await planner.createTask(
      {
        title: "Daily mental math",
        emoji: "🧮",
        assigneeSubject: bob.subject,
        startsOn: "2026-08-22",
        recurrence: { repeat: "daily", interval: 1, weekdays: [] },
        content: ["Card 1\n- [x] Yes\n- [ ] No", "---", "Card 2\n- [x] Done\n- [ ] Not yet"].join(
          "\n",
        ),
      },
      { actorSubject: alice.subject },
    );
    await planner.submitPlayAttempt(bob.subject, dailyPlay.id, "0");

    const saturdayHabit = await planner.createItem(alice.subject, {
      title: "Saturday yard work",
      emoji: "🌿",
      assigneeSubject: bob.subject,
      startsOn: "2026-08-22",
      recurrence: { repeat: "weekly", interval: 1, weekdays: ["SA"] },
    });

    currentNow = new Date("2026-08-23T16:00:00.000Z");
    const bobToday = await planner.today(bob.subject);
    assert.deepEqual(
      bobToday.map(({ title, submittedToday }) => ({ title, submittedToday })),
      [
        { title: "Make bed", submittedToday: false },
        { title: "Daily mental math", submittedToday: false },
      ],
    );
    const bobDailyPlay = await planner.getPlayTask(bob.subject, dailyPlay.id);
    assert.equal(bobDailyPlay.play?.activeCard?.index, 0);
    await assert.rejects(() => planner.completeToday(alice.subject, saturdayHabit.id), InputError);
  });

  test("orders uncompleted today above verified today, sorts by assignee identity, and parks inactive last", async () => {
    await planner.createItem(bob.subject, {
      title: "Assigned incomplete",
      emoji: "1️⃣",
      assigneeSubject: alice.subject,
      startsOn: TODAY,
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });
    const assignedSubmitted = await planner.createItem(bob.subject, {
      title: "Assigned submitted",
      emoji: "🟠",
      assigneeSubject: alice.subject,
      startsOn: TODAY,
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });
    await planner.submitToday(alice.subject, assignedSubmitted.id);
    const assignedVerified = await planner.createItem(charlie.subject, {
      title: "Assigned verified",
      emoji: "2️⃣",
      assigneeSubject: alice.subject,
      startsOn: TODAY,
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });
    await planner.completeToday(charlie.subject, assignedVerified.id);
    await planner.createItem(alice.subject, {
      title: "Charlie incomplete",
      emoji: "🇨",
      assigneeSubject: charlie.subject,
      startsOn: TODAY,
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });
    await planner.createItem(alice.subject, {
      title: "Bob incomplete",
      emoji: "3️⃣",
      assigneeSubject: bob.subject,
      startsOn: TODAY,
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });
    const charlieSubmitted = await planner.createItem(alice.subject, {
      title: "Charlie submitted",
      emoji: "🟨",
      assigneeSubject: charlie.subject,
      startsOn: TODAY,
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });
    await planner.submitToday(charlie.subject, charlieSubmitted.id);
    const bobSubmitted = await planner.createItem(alice.subject, {
      title: "Bob submitted",
      emoji: "🟧",
      assigneeSubject: bob.subject,
      startsOn: TODAY,
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });
    await planner.submitToday(bob.subject, bobSubmitted.id);
    const charlieVerified = await planner.createItem(alice.subject, {
      title: "Charlie verified",
      emoji: "✅",
      assigneeSubject: charlie.subject,
      startsOn: TODAY,
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });
    await planner.completeToday(alice.subject, charlieVerified.id);
    const bobVerified = await planner.createItem(alice.subject, {
      title: "Bob verified",
      emoji: "4️⃣",
      assigneeSubject: bob.subject,
      startsOn: TODAY,
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });
    await planner.completeToday(alice.subject, bobVerified.id);
    await planner.createItem(alice.subject, {
      title: "Charlie inactive",
      emoji: "💤",
      assigneeSubject: charlie.subject,
      startsOn: "2026-08-24",
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });
    await planner.createItem(alice.subject, {
      title: "Bob inactive",
      emoji: "5️⃣",
      assigneeSubject: bob.subject,
      startsOn: "2026-08-24",
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });
    await planner.createItem(alice.subject, {
      title: "Self inactive",
      emoji: "🗓️",
      assigneeSubject: alice.subject,
      startsOn: "2026-08-24",
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });
    await planner.createItem(alice.subject, {
      title: "Self assigned",
      emoji: "6️⃣",
      assigneeSubject: alice.subject,
      startsOn: TODAY,
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });

    assert.deepEqual(
      (await planner.today(alice.subject)).map(({ title, status }) => ({ title, status })),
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
    const item = await planner.createItem(alice.subject, {
      title: "Original",
      emoji: "",
      assigneeSubject: bob.subject,
      startsOn: TODAY,
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });
    assert.equal(item.emoji, "🎲");

    await assert.rejects(
      () =>
        planner.updateItem(bob.subject, item.id, {
          title: "Changed",
          emoji: "🧪",
          assigneeSubject: charlie.subject,
          startsOn: TODAY,
          recurrence: { repeat: "once", interval: 1, weekdays: [] },
        }),
      AuthorizationError,
    );

    const updated = await planner.updateItem(alice.subject, item.id, {
      title: "Changed",
      emoji: "🧪",
      assigneeSubject: charlie.subject,
      startsOn: TODAY,
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });
    assert.equal(updated.title, "Changed");
    assert.equal(updated.assigneeSubject, charlie.subject);

    await assert.rejects(() => planner.deleteItem(bob.subject, item.id), AuthorizationError);
    await planner.deleteItem(alice.subject, item.id);
    assert.deepEqual(await planner.today(charlie.subject), []);
  });

  test("refreshes SCIM presentation by stable subject and deactivates members removed from the roster", async () => {
    await plurnk.patchActor({
      id: alice.subject,
      roles: [{ value: "parent" }],
      "urn:funishments:scim": { householdRole: "steward" },
    });
    await plurnk.patchActor({
      id: bob.subject,
      "urn:funishments:scim": { householdRole: "learner" },
    });

    const refreshedAlice = await planner.enrollMember({
      subject: alice.subject,
      username: "alice_renamed",
      displayName: "Alice Renamed",
      avatarUrl: "https://example.test/alice-new.png",
    });

    assert.equal(refreshedAlice.subject, alice.subject);
    assert.equal(refreshedAlice.username, "alice_renamed");
    await planner.synchronizeRoster(new Set([alice.subject, charlie.subject]));

    assert.deepEqual(
      (await planner.members()).map(({ subject }) => subject),
      [refreshedAlice.subject, charlie.subject],
    );
    await assert.rejects(() => planner.member(bob.subject), NotFoundError);

    const rawActors = await plurnk.listActors({ includeInactive: true });
    const rawAlice = rawActors.find((a) => a.id === alice.subject);
    const rawBob = rawActors.find((a) => a.id === bob.subject);
    assert.deepEqual(rawAlice?.roles, [{ value: "parent" }]);
    assert.deepEqual(rawAlice?.["urn:funishments:scim"], { householdRole: "steward" });
    assert.equal(rawBob?.active, false);
    assert.equal(rawBob?.displayName, bob.displayName);
    assert.deepEqual(rawBob?.["urn:funishments:scim"], { householdRole: "learner" });
  });

  test("Agent session identity manages tasks across the roster without polluting SCIM human roster", async () => {
    const agent = planner.agent();
    assert.equal(agent.subject, "agent:assistant");
    assert.equal(agent.uri, "session://assistant");
    assert.equal(agent.displayName, "Assistant");
    assert.equal(agent.avatarUrl, "/agent.svg");

    const assignableSubjects = (await planner.assignableMembers()).map(({ subject }) => subject);
    assert.ok(!assignableSubjects.includes(agent.subject));
    await assert.rejects(
      () => planner.createTask({ title: "Assign to Assistant", assigneeSubject: agent.subject }),
      InputError,
    );

    const agentTask = await planner.createTask({
      title: "Review chapter notes",
      assigneeSubject: bob.subject,
      emoji: "📘",
    });
    assert.equal(agentTask.assigner.subject, agent.subject);
    assert.equal(agentTask.assigner.uri, "session://assistant");
    assert.equal(agentTask.assigner.avatarUrl, "/agent.svg");
    assert.equal(agentTask.assignee.subject, bob.subject);
    assert.equal(agentTask.status, "assigned-incomplete");
    assert.equal(agentTask.occursToday, true);
    assert.equal(agentTask.verifiedToday, false);

    // Submitting an agent-owned obligation wakes session://assistant natively via Plurnk #review!
    await planner.submitToday(bob.subject, agentTask.id);
    assert.equal(plurnk.reviewEvents.length, 1);
    assert.equal(plurnk.reviewEvents[0]?.alias, agentTask.id);
    assert.equal(plurnk.reviewEvents[0]?.sessionName, "assistant");
    assert.equal(plurnk.reviewEvents[0]?.actorId, bob.subject);

    // Settling directly in Plurnk reconciles verifiedToday and streak automatically!
    await plurnk.setScheduleStatus(agentTask.id, "done");
    const reconciled = await planner.getTask(agentTask.id, { admin: true });
    assert.equal(reconciled.verifiedToday, true);
    assert.equal(reconciled.currentStreak, 1);

    const aliceTask = await planner.createItem(alice.subject, {
      title: "Feed the pets",
      emoji: "🥕",
      assigneeSubject: charlie.subject,
      startsOn: TODAY,
      recurrence: { repeat: "daily", interval: 1, weekdays: [] },
    });

    const allTasks = await planner.listTasks({}, { admin: true });
    assert.equal(allTasks.length, 2);
    assert.deepEqual(
      (await planner.listTasks({ assignerSubject: agent.subject }, { admin: true })).map(
        ({ id }) => id,
      ),
      [agentTask.id],
    );

    const updatedAliceTask = await planner.updateTask(
      aliceTask.id,
      { title: "Feed the pets and refill water", assigneeSubject: bob.subject },
      { admin: true },
    );
    assert.equal(updatedAliceTask.title, "Feed the pets and refill water");
    assert.equal(updatedAliceTask.assigneeSubject, bob.subject);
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

  test("projects agent-authored Plurnk schedules without vendor extensions and attaches Play decks via setPlayDeck", async () => {
    await plurnk.addSchedule("morning-piano", {
      rule: "DTSTART;VALUE=DATE:20260823\nRRULE:FREQ=DAILY",
      title: "Morning Piano Scales",
      description: "C major & G major",
      owner: "session://assistant",
      assignee: `acp://${bob.subject}`,
    });
    // Internal agent housekeeping cron without human assignee is ignored by Funishments task board.
    await plurnk.addSchedule("nightly-digest", {
      rule: "0 3 * * *",
      target: "session://assistant",
      prompt: "Compile nightly summary.",
    });

    const bobTasks = await planner.today(bob.subject);
    assert.equal(bobTasks.length, 1);
    assert.equal(bobTasks[0]?.id, "morning-piano");
    assert.equal(bobTasks[0]?.emoji, "📋");
    assert.equal(bobTasks[0]?.note, "C major & G major");
    assert.equal(bobTasks[0]?.hasPlay, false);

    const withDeck = await planner.setPlayDeck({
      alias: "morning-piano",
      content: "### Card 1\nHow many sharps are in G major?\n- [ ] 0\n- [x] 1",
    });
    assert.equal(withDeck.hasPlay, true);
    assert.equal(withDeck.emoji, "🎮");
    assert.equal(withDeck.playUrl, "/play/morning-piano");

    const cleared = await planner.setPlayDeck({
      alias: "morning-piano",
      content: null,
    });
    assert.equal(cleared.hasPlay, false);
    assert.equal(cleared.emoji, "📋");
  });

  test("Play task tracks retry-until-correct cards, auto-completes on final card, and resets on uncomplete", async () => {
    const playTask = await planner.createTask(
      {
        title: "7s Multiplication Quest",
        assigneeSubject: bob.subject,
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
      { actorSubject: alice.subject },
    );

    assert.equal(playTask.hasPlay, true);
    assert.equal(playTask.canPlay, false);
    assert.equal(playTask.playUrl, `/play/${playTask.id}`);
    assert.equal(playTask.play?.totalCards, 2);
    assert.equal(playTask.play?.activeCard?.index, 0);
    assert.equal(playTask.verifiedToday, false);

    const bobView = await planner.getPlayTask(bob.subject, playTask.id);
    assert.equal(bobView.canPlay, true);
    const aliceView = await planner.getPlayTask(alice.subject, playTask.id);
    assert.equal(aliceView.canPlay, false);

    await assert.rejects(
      () => planner.submitPlayAttempt(alice.subject, playTask.id, "1"),
      AuthorizationError,
    );
    await assert.rejects(() => planner.resetPlay(alice.subject, playTask.id), AuthorizationError);
    await assert.rejects(
      () => planner.getPlayTask(charlie.subject, playTask.id),
      AuthorizationError,
    );

    const afterWrong = await planner.submitPlayAttempt(bob.subject, playTask.id, "0");
    assert.equal(afterWrong.play?.activeCard?.index, 0);
    assert.equal(afterWrong.play?.completed, false);
    assert.equal(afterWrong.play?.activeCard?.feedbackHtml, "<p>Count up one more 2!</p>");
    assert.equal(afterWrong.verifiedToday, false);

    const afterCorrect = await planner.submitPlayAttempt(bob.subject, playTask.id, "1");
    assert.equal(afterCorrect.play?.activeCard?.index, 1);
    assert.equal(afterCorrect.play?.completed, false);
    assert.equal(afterCorrect.verifiedToday, false);

    const afterFinish = await planner.submitPlayAttempt(
      bob.subject,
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

    const afterReplayReset = await planner.resetPlay(bob.subject, playTask.id);
    assert.equal(afterReplayReset.verifiedToday, true);
    assert.equal(afterReplayReset.play?.completed, false);
    assert.equal(afterReplayReset.play?.activeCard?.index, 0);

    const afterUncomplete = await planner.uncompleteTask(playTask.id, { admin: true });
    assert.equal(afterUncomplete.verifiedToday, false);
    assert.equal(afterUncomplete.play?.completed, false);
    assert.equal(afterUncomplete.play?.activeCard?.index, 0);
  });

  test("off-day Play tasks reject attempts and reassigning an item clears stale submissions", async () => {
    const futureSelfPlay = await planner.createTask(
      {
        title: "Tomorrow Reading",
        assigneeSubject: alice.subject,
        startsOn: "2026-08-24",
        content: "Read chapter 1.",
      },
      { actorSubject: alice.subject },
    );
    assert.equal(futureSelfPlay.occursToday, false);
    assert.equal(futureSelfPlay.canPlay, false);
    await assert.rejects(
      () => planner.submitPlayAttempt(alice.subject, futureSelfPlay.id, "continue"),
      InputError,
    );

    const chore = await planner.createTask(
      {
        title: "Feed the cat",
        assigneeSubject: bob.subject,
      },
      { actorSubject: alice.subject },
    );
    const submitted = await planner.submitToday(bob.subject, chore.id);
    assert.equal(submitted.submittedToday, true);

    const reassigned = await planner.updateTask(
      chore.id,
      { assigneeSubject: charlie.subject },
      { actorSubject: alice.subject },
    );
    assert.equal(reassigned.assignee.subject, charlie.subject);
    assert.equal(reassigned.submittedToday, false);
  });

  test("bounded repeating items age off Today and listTasks after their final occurrence and support yearly ordinals", async () => {
    const countTask = await planner.createTask(
      {
        title: "Two-day stretch",
        assigneeSubject: bob.subject,
        startsOn: "2026-08-23",
        recurrence: { repeat: "daily", count: 2 },
      },
      { actorSubject: alice.subject },
    );
    assert.equal(countTask.rrule, "FREQ=DAILY;COUNT=2");

    const untilTask = await planner.createTask(
      {
        title: "Short camp",
        assigneeSubject: bob.subject,
        startsOn: "2026-08-23",
        recurrence: { repeat: "daily", until: "2026-08-24" },
      },
      { actorSubject: alice.subject },
    );
    assert.match(untilTask.rrule ?? "", /^FREQ=DAILY;UNTIL=20260824$/u);

    const mothersDay = await planner.createTask(
      {
        title: "Mother's Day card",
        assigneeSubject: bob.subject,
        startsOn: "2026-08-23",
        recurrence: {
          repeat: "yearly",
          yearlyMonth: 5,
          yearlyOrdinal: 2,
          yearlyWeekday: "SU",
        },
      },
      { actorSubject: alice.subject },
    );
    assert.equal(mothersDay.rrule, "FREQ=YEARLY;BYDAY=SU;BYMONTH=5;BYSETPOS=2");
    assert.equal(mothersDay.occursToday, false);

    assert.deepEqual((await planner.today(bob.subject)).map((item) => item.title).sort(), [
      "Short camp",
      "Two-day stretch",
    ]);
    assert.deepEqual(
      (await planner.today(alice.subject)).map((item) => ({
        title: item.title,
        status: item.status,
      })),
      [
        { title: "Two-day stretch", status: "assigner-incomplete" },
        { title: "Short camp", status: "assigner-incomplete" },
        { title: "Mother's Day card", status: "assigner-inactive" },
      ],
    );
    assert.deepEqual((await planner.listTasks()).map((task) => task.title).sort(), [
      "Mother's Day card",
      "Short camp",
      "Two-day stretch",
    ]);

    currentNow = new Date("2026-08-24T16:00:00.000Z");
    assert.deepEqual((await planner.today(bob.subject)).map((item) => item.title).sort(), [
      "Short camp",
      "Two-day stretch",
    ]);
    assert.deepEqual((await planner.listTasks()).map((task) => task.title).sort(), [
      "Mother's Day card",
      "Short camp",
      "Two-day stretch",
    ]);

    currentNow = new Date("2026-08-25T16:00:00.000Z");
    assert.deepEqual(await planner.today(bob.subject), []);
    assert.deepEqual(
      (await planner.today(alice.subject)).map((item) => ({
        title: item.title,
        status: item.status,
      })),
      [{ title: "Mother's Day card", status: "assigner-inactive" }],
    );
    assert.deepEqual(
      (await planner.listTasks()).map((task) => task.title),
      ["Mother's Day card"],
    );
    const resolvedCount = await planner.getTask(countTask.id);
    const resolvedUntil = await planner.getTask(untilTask.id);
    assert.equal(resolvedCount.occursToday, false);
    assert.equal(resolvedUntil.occursToday, false);

    currentNow = new Date("2027-05-09T16:00:00.000Z");
    assert.deepEqual(
      (await planner.today(bob.subject)).map((item) => item.title),
      ["Mother's Day card"],
    );
    assert.deepEqual(
      (await planner.today(alice.subject)).map((item) => ({
        title: item.title,
        status: item.status,
      })),
      [{ title: "Mother's Day card", status: "assigner-incomplete" }],
    );
  });

  test("single-day items occur only on their assigned date without carryover while once items carry over until done", async () => {
    const singleDay = await planner.createTask(
      {
        title: "Spirit Day jersey",
        assigneeSubject: bob.subject,
        startsOn: "2026-08-23",
        recurrence: { repeat: "single-day" },
      },
      { actorSubject: alice.subject },
    );
    const untilDone = await planner.createTask(
      {
        title: "Clean desk",
        assigneeSubject: bob.subject,
        startsOn: "2026-08-23",
        recurrence: { repeat: "once" },
      },
      { actorSubject: alice.subject },
    );
    assert.equal(singleDay.rrule, "FREQ=DAILY;COUNT=1");
    assert.equal(singleDay.recurrence.repeat, "single-day");
    assert.equal(untilDone.rrule, null);
    assert.equal(untilDone.recurrence.repeat, "once");

    assert.deepEqual(
      (await planner.today(bob.subject)).map((item) => item.title),
      ["Spirit Day jersey", "Clean desk"],
    );

    currentNow = new Date("2026-08-24T16:00:00.000Z");
    assert.deepEqual(
      (await planner.today(bob.subject)).map((item) => item.title),
      ["Clean desk"],
    );
    assert.deepEqual(
      (await planner.today(alice.subject)).map((item) => item.title),
      ["Clean desk"],
    );
    assert.deepEqual(
      (await planner.listTasks()).map((task) => task.title),
      ["Clean desk"],
    );
    const expired = await planner.getTask(singleDay.id);
    assert.equal(expired.occursToday, false);
    assert.equal(expired.recurrence.repeat, "single-day");

    const promoted = await planner.updateTask(
      singleDay.id,
      { recurrence: { repeat: "daily" } },
      { actorSubject: alice.subject },
    );
    assert.equal(promoted.rrule, "FREQ=DAILY");
    assert.equal(promoted.occursToday, true);
  });

  test("stores optional plain-text task notes visible to assigner and assignee without resetting progress", async () => {
    const created = await planner.createItem(alice.subject, {
      title: "Math practice",
      emoji: "➗",
      note: "  Pages 42-45\r\nOdd problems only  ",
      assigneeSubject: bob.subject,
      startsOn: TODAY,
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });
    assert.equal(created.note, "Pages 42-45\nOdd problems only");

    const bobToday = await planner.today(bob.subject);
    assert.equal(bobToday[0]?.note, "Pages 42-45\nOdd problems only");

    await planner.submitToday(bob.subject, created.id);

    const preserved = await planner.updateTask(
      created.id,
      { title: "Math drills" },
      { actorSubject: alice.subject },
    );
    assert.equal(preserved.note, "Pages 42-45\nOdd problems only");
    assert.equal(preserved.submittedToday, true);

    const edited = await planner.updateItem(alice.subject, created.id, {
      title: "Math drills",
      emoji: "➗",
      note: "Even problems instead",
      assigneeSubject: bob.subject,
      startsOn: TODAY,
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });
    assert.equal(edited.note, "Even problems instead");
    assert.equal(edited.submittedToday, true);

    const cleared = await planner.updateItem(alice.subject, created.id, {
      title: "Math drills",
      emoji: "➗",
      note: "   ",
      assigneeSubject: bob.subject,
      startsOn: TODAY,
      recurrence: { repeat: "once", interval: 1, weekdays: [] },
    });
    assert.equal(cleared.note, null);
    assert.equal(cleared.submittedToday, true);

    await assert.rejects(
      () =>
        planner.updateTask(created.id, { note: "x".repeat(1001) }, { actorSubject: alice.subject }),
      InputError,
    );
  });

  test("sticky repeating obligations carry over missed occurrences, preserve submissions across midnight, and track cycle streaks", async () => {
    currentNow = new Date("2026-12-01T16:00:00.000Z");

    const haircut = await planner.createTask(
      {
        title: "Haircut",
        assigneeSubject: bob.subject,
        startsOn: "2026-12-01",
        recurrence: { repeat: "monthly", monthlyMode: "monthday", monthday: 1 },
        sticky: true,
      },
      { actorSubject: alice.subject },
    );
    assert.equal(haircut.sticky, true);
    assert.equal(haircut.occursToday, true);

    currentNow = new Date("2026-12-02T16:00:00.000Z");
    assert.equal((await planner.today(bob.subject))[0]?.title, "Haircut");
    await planner.submitToday(bob.subject, haircut.id);

    currentNow = new Date("2026-12-03T16:00:00.000Z");
    const dec3 = (await planner.today(bob.subject))[0];
    assert.equal(dec3?.status, "assigned-submitted");
    assert.equal(dec3?.submittedToday, true);

    currentNow = new Date("2026-12-05T16:00:00.000Z");
    await planner.completeToday(alice.subject, haircut.id);
    const dec5 = (await planner.today(bob.subject))[0];
    assert.equal(dec5?.status, "assigned-verified");
    assert.equal(dec5?.currentStreak, 1);
    assert.equal(dec5?.lastCompletedOn, "2026-12-05");

    currentNow = new Date("2026-12-06T16:00:00.000Z");
    assert.deepEqual(await planner.today(bob.subject), []);
    assert.equal((await planner.today(alice.subject))[0]?.status, "assigner-inactive");

    currentNow = new Date("2027-01-02T16:00:00.000Z");
    const jan2 = (await planner.today(bob.subject))[0];
    assert.equal(jan2?.status, "assigned-incomplete");
    assert.equal(jan2?.submittedToday, false);
    assert.equal(jan2?.currentStreak, 1);

    currentNow = new Date("2027-01-03T16:00:00.000Z");
    await planner.completeToday(alice.subject, haircut.id);
    assert.equal((await planner.today(bob.subject))[0]?.currentStreak, 2);

    currentNow = new Date("2027-03-01T16:00:00.000Z");
    const mar1 = await planner.today(bob.subject);
    assert.equal(mar1.length, 1);
    assert.equal(mar1[0]?.status, "assigned-incomplete");
    assert.equal(mar1[0]?.currentStreak, 0);

    const boundedSticky = await planner.createTask(
      {
        title: "Filter swap",
        assigneeSubject: bob.subject,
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
      { actorSubject: alice.subject },
    );
    currentNow = new Date("2027-04-10T16:00:00.000Z");
    assert.equal((await planner.getTask(boundedSticky.id)).occursToday, true);
    await planner.completeToday(alice.subject, boundedSticky.id);
    currentNow = new Date("2027-04-11T16:00:00.000Z");
    assert.equal(
      (await planner.listTasks()).some((task) => task.id === boundedSticky.id),
      false,
    );

    await assert.rejects(
      () =>
        planner.createTask(
          {
            title: "Bad once",
            assigneeSubject: bob.subject,
            recurrence: { repeat: "once" },
            sticky: false,
          },
          { actorSubject: alice.subject },
        ),
      InputError,
    );
    await assert.rejects(
      () =>
        planner.createTask(
          {
            title: "Bad single-day",
            assigneeSubject: bob.subject,
            recurrence: { repeat: "single-day" },
            sticky: true,
          },
          { actorSubject: alice.subject },
        ),
      InputError,
    );
  });

  test("tracks factual reward payouts without rigid caps, supports in-place unsettled amendments and Plurnk schedule sync, and supports single-card Play reopening", async () => {
    const first = await planner.issueReward({
      recipientSubject: bob.subject,
      payerSubject: alice.subject,
      amount: 200,
      title: "Plant Science Close-Reading",
      emoji: "🌱",
    });
    assert.equal(first.scheduledOn, TODAY);
    assert.equal(first.scheduledAhead, false);
    assert.equal(first.task.assignerSubject, alice.subject);
    assert.equal(first.task.assigneeSubject, alice.subject);
    assert.equal(first.task.rewardRecipientSubject, bob.subject);
    assert.equal(first.task.rewardAmount, 200);
    assert.equal(first.ledger.today.awarded, 200);

    // Parent-authorized jackpot above old 300/day ceiling lands cleanly in one call on todayDate!
    const jackpot = await planner.issueReward({
      recipientSubject: `acp://${bob.subject}`,
      payerSubject: `acp://${alice.subject}`,
      amount: 1000,
      title: "Holiday Check-In Bonus",
      emoji: "🎄",
    });
    assert.equal(jackpot.scheduledOn, TODAY);
    assert.equal(jackpot.scheduledAhead, false);
    assert.equal(jackpot.ledger.today.awarded, 1200);

    // Renegotiating an unsettled payout in place via `alias` updates amount, title, and ledger atomically!
    const amendedJackpot = await planner.issueReward({
      alias: jackpot.task.id,
      recipientSubject: bob.subject,
      payerSubject: alice.subject,
      amount: 750,
    });
    assert.equal(amendedJackpot.task.id, jackpot.task.id);
    assert.equal(amendedJackpot.task.title, "Pay Bob 750 points for Holiday Check-In Bonus");
    assert.equal(amendedJackpot.ledger.today.awarded, 950);

    const tomorrowPayout = await planner.issueReward({
      recipientSubject: bob.subject,
      payerSubject: alice.subject,
      amount: 150,
      startsOn: "2026-08-24",
      title: "Tomorrow Sprint",
    });
    assert.equal(tomorrowPayout.scheduledOn, "2026-08-24");
    assert.equal(tomorrowPayout.scheduledAhead, true);
    assert.equal(tomorrowPayout.ledger.tomorrow.awarded, 150);

    const upcomingContract = await planner.issueReward({
      recipientSubject: bob.subject,
      payerSubject: alice.subject,
      amount: 500,
      startsOn: "2026-08-28",
      title: "Merit Badge Capstone",
    });
    assert.equal(upcomingContract.scheduledOn, "2026-08-28");
    assert.equal(upcomingContract.scheduledAhead, true);
    assert.equal(upcomingContract.ledger.upcoming.awarded, 500);

    // Direct Plurnk schedule edit on an unsettled payout syncs back into the SQLite ledger!
    await plurnk.replaceSchedule(tomorrowPayout.task.id, {
      rule: "DTSTART;TZID=UTC;VALUE=DATE:20260824",
      sticky: true,
      title: "Pay Bob 225 points for Tomorrow Sprint",
      owner: `acp://${alice.subject}`,
      assignee: `acp://${alice.subject}`,
      "funishments:emoji": "💰",
      "funishments:rewardRecipient": `acp://${bob.subject}`,
      "funishments:rewardAmount": 225,
    });
    const afterDirectScheduleEdit = (await planner.getRewardLedger(bob.subject)).recipients[0];
    assert.equal(afterDirectScheduleEdit?.tomorrow.awarded, 225);

    // Payer settles `first` directly in Plurnk schedule (`status: "done"`): getRewardLedger reconciles settled=200
    // and refuses in-place amendments on already-settled payouts!
    await plurnk.setScheduleStatus(first.task.id, "done", alice.subject);
    const ledgerAfterSettle = (await planner.getRewardLedger(bob.subject)).recipients[0];
    assert.equal(ledgerAfterSettle?.today.settled, 200);
    assert.equal(ledgerAfterSettle?.today.pending, 750);
    assert.equal(ledgerAfterSettle?.recent14dSettledTotal, 200);

    await assert.rejects(
      () =>
        planner.issueReward({
          alias: first.task.id,
          recipientSubject: bob.subject,
          payerSubject: alice.subject,
          amount: 250,
        }),
      InputError,
    );

    // Removing unsettled reward schedules directly in Plurnk releases them,
    // while removing a settled reward schedule preserves its settled ledger record!
    await plurnk.removeSchedule(jackpot.task.id);
    await plurnk.removeSchedule(tomorrowPayout.task.id);
    await plurnk.removeSchedule(upcomingContract.task.id);
    await plurnk.removeSchedule(first.task.id);

    const ledgerAfterPlurnkRemoval = (await planner.getRewardLedger(bob.subject)).recipients[0];
    assert.equal(ledgerAfterPlurnkRemoval?.today.awarded, 200);
    assert.equal(ledgerAfterPlurnkRemoval?.today.settled, 200);
    assert.equal(ledgerAfterPlurnkRemoval?.today.pending, 0);
    assert.equal(ledgerAfterPlurnkRemoval?.tomorrow.awarded, 0);
    assert.equal(ledgerAfterPlurnkRemoval?.upcoming.awarded, 0);
    assert.equal(ledgerAfterPlurnkRemoval?.unsettledTotal, 0);
    assert.equal(ledgerAfterPlurnkRemoval?.recent14dSettledTotal, 200);
    assert.equal(ledgerAfterPlurnkRemoval?.recentlySettledPayouts.length, 1);
    assert.equal(ledgerAfterPlurnkRemoval?.recentlySettledPayouts[0]?.taskAlias, first.task.id);

    const playDeck = await planner.createTask({
      title: "Botany Synthesis",
      assigneeSubject: bob.subject,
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
    await planner.recordPlayCardView(bob.subject, playDeck.id);
    await planner.submitPlayAttempt(bob.subject, playDeck.id, "continue");
    await planner.submitPlayAttempt(bob.subject, playDeck.id, "1");
    const completedDeck = await planner.submitPlayAttempt(bob.subject, playDeck.id, "idk");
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
      bob.subject,
      playDeck.id,
      "Xylem carries water up from roots while phloem carries sugars from leaves.",
    );
    assert.equal(reSolved.verifiedToday, true);
    assert.equal(reSolved.play?.completed, true);
    assert.equal(reSolved.play?.firstTryScore, 1);
  });
});
