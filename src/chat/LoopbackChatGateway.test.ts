import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { InputError } from "../errors.ts";
import type { Member } from "../planner/Planner.ts";
import type { ChatMessage } from "./ChatGateway.ts";
import LoopbackChatGateway from "./LoopbackChatGateway.ts";

const ALICE: Member = {
  subject: "1001",
  uri: "acp://1001",
  username: "alice",
  displayName: "Alice",
  avatarUrl: null,
};

const BOB: Member = {
  subject: "1002",
  uri: "acp://1002",
  username: "bob",
  displayName: "Bob",
  avatarUrl: null,
};

describe("LoopbackChatGateway", () => {
  test("isolates continuous threads, notifies subscribers, and replays after cursor", async () => {
    const gateway = new LoopbackChatGateway();
    const received: ChatMessage[] = [];
    const unsubscribe = gateway.subscribe(ALICE, (message) => received.push(message));

    const firstTurn = await gateway.send(ALICE, "ping");
    assert.equal(firstTurn.memberMessage.text, "ping");
    assert.equal(firstTurn.avatarMessage.text, "pong");

    const secondTurn = await gateway.send(ALICE, "Ready for flashcards");
    assert.equal(secondTurn.avatarMessage.text, "Pong: Ready for flashcards");
    assert.equal(received.length, 4);

    unsubscribe();
    await gateway.send(BOB, "Bob message");
    assert.equal(received.length, 4);

    const delta = await gateway.history(ALICE, { after: firstTurn.avatarMessage.id });
    assert.deepEqual(
      delta.messages.map((message) => message.text),
      ["Ready for flashcards", "Pong: Ready for flashcards"],
    );

    const bobHistory = await gateway.history(BOB);
    assert.equal(bobHistory.messages.length, 2);
  });

  test("pages backward using the before cursor and persists across restarts when configured", async () => {
    const dir = await mkdtemp(join(tmpdir(), "funishments-chat-"));
    try {
      const storagePath = join(dir, "chat.json");
      const firstGateway = new LoopbackChatGateway({ defaultLimit: 2, storagePath });
      await firstGateway.send(ALICE, "One");
      await firstGateway.send(ALICE, "Two");
      await firstGateway.send(ALICE, "Three");

      const restartedGateway = new LoopbackChatGateway({ defaultLimit: 2, storagePath });
      const latest = await restartedGateway.history(ALICE);
      assert.deepEqual(
        latest.messages.map((message) => message.text),
        ["Three", "Pong: Three"],
      );
      assert.ok(latest.nextCursor);

      const middle = await restartedGateway.history(ALICE, { before: latest.nextCursor });
      assert.deepEqual(
        middle.messages.map((message) => message.text),
        ["Two", "Pong: Two"],
      );
      assert.ok(middle.nextCursor);

      const earliest = await restartedGateway.history(ALICE, { before: middle.nextCursor });
      assert.deepEqual(
        earliest.messages.map((message) => message.text),
        ["One", "Pong: One"],
      );
      assert.equal(earliest.nextCursor, null);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("rejects blank or oversized chat messages while accepting adult-scale chat and large event payloads", async () => {
    const gateway = new LoopbackChatGateway();
    await assert.rejects(() => gateway.send(ALICE, "   "), InputError);
    const maxChat = "x".repeat(16_000);
    const turn = await gateway.send(ALICE, maxChat);
    assert.equal(turn.memberMessage.text.length, 16_000);
    await assert.rejects(() => gateway.send(ALICE, "x".repeat(16_001)), InputError);

    await assert.rejects(
      () => gateway.sendEvent(ALICE, "   ", { source: "funishments:///play/essay#completed" }),
      InputError,
    );
    await gateway.sendEvent(ALICE, "e".repeat(48_000), {
      source: "funishments:///play/essay#completed",
    });
    const history = await gateway.history(ALICE);
    assert.ok(history.messages.some((m) => m.sender === "avatar" && m.text.length > 48_000));
  });
});
