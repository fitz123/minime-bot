import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { PlatformContext } from "../types.js";
import { messageQueueRejectionNotices, messageQueueSaturation } from "../metrics.js";
import {
  MessageQueue,
  buildCollectPrompt,
  DEFAULT_DEBOUNCE_MS,
  DEFAULT_QUEUE_CAP,
  DEFAULT_REJECTION_NOTICE_COOLDOWN_MS,
  QUEUE_REJECTION_MESSAGE,
} from "../message-queue.js";

/** Minimal mock PlatformContext — the queue never inspects it deeply, only passes it through. */
function mockPlatform(
  onReplyError?: (message: string) => void | Promise<void>,
  typingIndicator = true,
): PlatformContext {
  return {
    maxMessageLength: 4096,
    typingIntervalMs: 4000,
    typingIndicator,
    async sendMessage() { return "1"; },
    async deleteMessage() {},
    async sendDraft() { return { status: "unsupported" } as const; },
    async sendTyping() {},
    async sendFile() {},
    async replyError(message: string) { await onReplyError?.(message); },
  };
}

/**
 * Create a tracked processFn for testing.
 * Can optionally block until manually unblocked.
 */
function createMockProcess() {
  const calls: Array<{ chatId: string; agentId: string; text: string }> = [];
  let shouldBlock = false;
  let blockResolve: (() => void) | null = null;

  const processFn = async (
    chatId: string,
    agentId: string,
    text: string,
    _platform: PlatformContext,
    onAgentOwnership?: () => void,
  ) => {
    calls.push({ chatId, agentId, text });
    // Mimic real bot: agent accepts the prompt as soon as the call begins
    // (in production this fires when the first stream event arrives). The
    // queue ignores ownership signals fired after the queue was cleared, so
    // clear-mid-process tests still see drop cleanups fire correctly.
    onAgentOwnership?.();
    if (shouldBlock) {
      await new Promise<void>((resolve) => {
        blockResolve = resolve;
      });
    }
  };

  return {
    processFn,
    calls,
    /** Make subsequent processFn calls block until unblock() is called. */
    setBlocking(block: boolean) {
      shouldBlock = block;
    },
    /** Unblock the currently blocked processFn call. */
    unblock() {
      if (blockResolve) {
        blockResolve();
        blockResolve = null;
      }
    },
  };
}

/** Wait for a given number of milliseconds. */
function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Flush promise and queueMicrotask callbacks without advancing real time. */
async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function createManualAcknowledgedSteer() {
  const calls: Array<{
    chatId: string;
    agentId: string;
    text: string;
    accept: () => void;
    resolve: (acknowledged: boolean) => void;
  }> = [];

  return {
    calls,
    steerFn(
      chatId: string,
      agentId: string,
      text: string,
      onEnqueued?: () => void,
    ): Promise<boolean> {
      return new Promise<boolean>((resolve) => {
        calls.push({
          chatId,
          agentId,
          text,
          accept: () => onEnqueued?.(),
          resolve,
        });
      });
    },
  };
}

// -------------------------------------------------------------------
// buildCollectPrompt
// -------------------------------------------------------------------

describe("buildCollectPrompt", () => {
  it("returns single message unchanged", () => {
    assert.strictEqual(buildCollectPrompt(["hello"]), "hello");
  });

  it("formats multiple messages with queue header and separators", () => {
    const result = buildCollectPrompt(["first msg", "second msg"]);
    const expected = [
      "[Queued messages while agent was busy]",
      "---",
      "Queued #1",
      "first msg",
      "---",
      "Queued #2",
      "second msg",
    ].join("\n");
    assert.strictEqual(result, expected);
  });

  it("formats three messages correctly", () => {
    const result = buildCollectPrompt(["a", "b", "c"]);
    assert.ok(result.includes("Queued #1"));
    assert.ok(result.includes("Queued #2"));
    assert.ok(result.includes("Queued #3"));
    assert.ok(result.includes("[Queued messages while agent was busy]"));
  });
});

// -------------------------------------------------------------------
// MessageQueue — defaults
// -------------------------------------------------------------------

describe("MessageQueue defaults", () => {
  it("exports expected default constants", () => {
    assert.strictEqual(DEFAULT_DEBOUNCE_MS, 3000);
    assert.strictEqual(DEFAULT_QUEUE_CAP, 20);
    assert.strictEqual(DEFAULT_REJECTION_NOTICE_COOLDOWN_MS, 30_000);
  });
});

describe("MessageQueue recovery notices", () => {
  it("does not retry prompt processing when lane preparation fails", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000 });
    const events: string[] = [];
    const errors: string[] = [];
    const queue = new MessageQueue(
      async () => {
        events.push("prompt");
      },
      {
        debounceMs: 10,
        prepareSessionFn: async () => {
          events.push("prepare");
          throw new Error("startup failed");
        },
        recoveryNoticeFn: async () => {
          events.push("notice");
        },
      },
    );

    queue.enqueue("chat1", "main", "triggering message", mockPlatform((error) => {
      errors.push(error);
    }, false));
    t.mock.timers.tick(10);
    await flushMicrotasks();

    assert.deepStrictEqual(events, ["prepare"]);
    assert.strictEqual(errors.length, 1);
    assert.match(errors[0], /startup failed/);
  });

  it("attempts the durable notice before the prompt and never strands the prompt on transport failure", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000 });
    const events: string[] = [];
    let noticeAttempts = 0;
    const queue = new MessageQueue(
      async (_chatId, _agentId, text, _platform, onAgentOwnership) => {
        events.push(`prompt:${text}`);
        onAgentOwnership();
      },
      {
        debounceMs: 10,
        recoveryNoticeFn: async () => {
          noticeAttempts += 1;
          events.push(`notice:${noticeAttempts}`);
          if (noticeAttempts === 1) throw new Error("transport unavailable");
        },
      },
    );
    const platform = mockPlatform(undefined, false);

    queue.enqueue("chat1", "main", "triggering message", platform);
    t.mock.timers.tick(10);
    await flushMicrotasks();
    assert.deepStrictEqual(events, ["notice:1", "prompt:triggering message"]);

    queue.enqueue("chat1", "main", "next message", platform);
    t.mock.timers.tick(10);
    await flushMicrotasks();
    assert.deepStrictEqual(events, [
      "notice:1",
      "prompt:triggering message",
      "notice:2",
      "prompt:next message",
    ]);
  });

  it("prepares a collected follow-up before checking for its recovery notice", async () => {
    const events: string[] = [];
    let releaseInitial!: () => void;
    const initialBlocked = new Promise<void>((resolve) => { releaseInitial = resolve; });
    let processCount = 0;
    let noticePending = false;
    const queue = new MessageQueue(
      async (_chatId, _agentId, text) => {
        processCount += 1;
        events.push(`prompt:${text}`);
        if (processCount === 1) await initialBlocked;
      },
      {
        debounceMs: 10,
        prepareSessionFn: async () => {
          events.push(`prepare:${processCount + 1}`);
          if (processCount === 1) noticePending = true;
        },
        recoveryNoticeFn: async () => {
          if (!noticePending) return;
          events.push("notice");
          noticePending = false;
        },
      },
    );
    const platform = mockPlatform(undefined, false);

    queue.enqueue("chat1", "main", "initial", platform);
    await wait(30);
    queue.enqueue("chat1", "main", "follow-up", platform);
    releaseInitial();
    await wait(50);

    assert.deepStrictEqual(events, [
      "prepare:1",
      "prompt:initial",
      "prepare:2",
      "notice",
      "prompt:follow-up",
    ]);
    queue.clearAll();
  });

  it("does not submit a triggering prompt cleared while its recovery notice is pending", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000 });
    const processCalls: string[] = [];
    let releaseNotice!: () => void;
    let signalNoticeStarted!: () => void;
    const noticeBlocked = new Promise<void>((resolve) => { releaseNotice = resolve; });
    const noticeStarted = new Promise<void>((resolve) => { signalNoticeStarted = resolve; });
    let cleanup = 0;
    let dropCleanup = 0;
    const queue = new MessageQueue(
      async (_chatId, _agentId, text) => {
        processCalls.push(text);
      },
      {
        debounceMs: 10,
        recoveryNoticeFn: async () => {
          signalNoticeStarted();
          await noticeBlocked;
        },
      },
    );

    queue.enqueue(
      "chat1",
      "main",
      "pre-clean message",
      mockPlatform(undefined, false),
      () => { cleanup++; },
      () => { dropCleanup++; },
    );
    t.mock.timers.tick(10);
    await noticeStarted;

    queue.clear("chat1");
    releaseNotice();
    await flushMicrotasks();

    assert.deepStrictEqual(processCalls, [], "a cleared pre-notice batch must not reach the agent");
    assert.strictEqual(cleanup, 1);
    assert.strictEqual(dropCleanup, 1);
  });

  it("does not submit a collected follow-up cleared while session preparation is pending", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000 });
    const processCalls: string[] = [];
    let releaseInitial!: () => void;
    let releaseCollectedPrepare!: () => void;
    let signalCollectedPrepareStarted!: () => void;
    const initialBlocked = new Promise<void>((resolve) => { releaseInitial = resolve; });
    const collectedPrepareBlocked = new Promise<void>((resolve) => { releaseCollectedPrepare = resolve; });
    const collectedPrepareStarted = new Promise<void>((resolve) => { signalCollectedPrepareStarted = resolve; });
    let prepareCount = 0;
    let cleanup = 0;
    let dropCleanup = 0;
    const queue = new MessageQueue(
      async (_chatId, _agentId, text) => {
        processCalls.push(text);
        if (processCalls.length === 1) await initialBlocked;
      },
      {
        debounceMs: 10,
        prepareSessionFn: async () => {
          prepareCount++;
          if (prepareCount === 2) {
            signalCollectedPrepareStarted();
            await collectedPrepareBlocked;
          }
        },
      },
    );
    const platform = mockPlatform(undefined, false);

    queue.enqueue("chat1", "main", "initial", platform);
    t.mock.timers.tick(10);
    await flushMicrotasks();
    queue.enqueue(
      "chat1",
      "main",
      "pre-clean follow-up",
      platform,
      () => { cleanup++; },
      () => { dropCleanup++; },
    );
    releaseInitial();
    await collectedPrepareStarted;

    queue.clear("chat1");
    releaseCollectedPrepare();
    await flushMicrotasks();

    assert.deepStrictEqual(processCalls, ["initial"], "a cleared collect batch must not reach the agent");
    assert.strictEqual(cleanup, 1);
    assert.strictEqual(dropCleanup, 1);
  });

  it("keeps the platform snapshot stable while preparation is pending", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000 });
    let releaseFirstPrepare!: () => void;
    let signalFirstPrepareStarted!: () => void;
    const firstPrepareBlocked = new Promise<void>((resolve) => { releaseFirstPrepare = resolve; });
    const firstPrepareStarted = new Promise<void>((resolve) => { signalFirstPrepareStarted = resolve; });
    let prepareCount = 0;
    const processPlatforms: PlatformContext[] = [];
    const queue = new MessageQueue(
      async (_chatId, _agentId, _text, platform) => {
        processPlatforms.push(platform);
      },
      {
        debounceMs: 10,
        prepareSessionFn: async () => {
          prepareCount++;
          if (prepareCount === 1) {
            signalFirstPrepareStarted();
            await firstPrepareBlocked;
          }
        },
      },
    );
    const firstPlatform = mockPlatform();
    const collectedPlatform = mockPlatform();

    queue.enqueue("chat1", "main", "initial", firstPlatform);
    t.mock.timers.tick(10);
    await firstPrepareStarted;
    assert.ok(firstPlatform.preStreamTypingTimer, "the initial platform owns the typing timer");

    queue.enqueue("chat1", "main", "follow-up", collectedPlatform);
    releaseFirstPrepare();
    await flushMicrotasks();
    await flushMicrotasks();

    assert.deepStrictEqual(processPlatforms, [firstPlatform, collectedPlatform]);
    assert.strictEqual(firstPlatform.preStreamTypingTimer, undefined, "the initial typing timer is cleared");
    assert.strictEqual(collectedPlatform.preStreamTypingTimer, undefined, "the collect typing timer is cleared");
  });

  it("keeps debounce input on its side of a standalone slot that expires before dispatch", async () => {
    const sent: string[] = [];
    const notices: string[] = [];
    const platform = mockPlatform(message => { notices.push(message); }, false);
    const deadline = new AbortController();
    let resumeDispatch!: () => void;
    let atDispatch!: () => void;
    const waiting = new Promise<void>(resolve => { atDispatch = resolve; });
    const queue = new MessageQueue(async (_lane, _agent, text, _platform, _ownership, _images, beforeDispatch) => {
      if (beforeDispatch) {
        await new Promise<void>(resolve => { resumeDispatch = resolve; atDispatch(); });
        beforeDispatch("/fixture/approved-workspace");
      }
      sent.push(text);
    });

    queue.enqueue("lane", "main", "older debounce input", platform);
    assert.ok(queue.enqueueStandalone("lane", { agentId: "main", owner: 1, requestId: 7, platform,
      workspaceRealpath: "/fixture/approved-workspace", expiresAt: Date.now() + 10_000,
      controller: new AbortController(), deadline: deadline.signal, unavailable: "pair unavailable",
      prepare: async () => "prepared facts" }));
    queue.enqueue("lane", "main", "newer input", platform);
    await waiting;
    assert.deepEqual(sent, ["older debounce input"]);
    deadline.abort();
    await queue.waitForIdle();
    assert.deepEqual(sent, ["older debounce input", "newer input"]);
    assert.deepEqual(notices, ["pair unavailable"]);
    assert.equal(queue.hasStandalone("lane"), false);
    resumeDispatch();
    await flushMicrotasks();
    assert.deepEqual(sent, ["older debounce input", "newer input"]);
  });

  it("releases a standalone deadline while the recovery notice and failure reply are still waiting", async () => {
    const sent: string[] = [];
    const notices: string[] = [];
    const platform = mockPlatform(undefined, false);
    const deadline = new AbortController();
    const recoveryStarted = deferred<AbortSignal>();
    const releaseRecovery = deferred<void>();
    const releaseReply = deferred<void>();
    platform.replyError = async (text, signal) => {
      assert.ok(signal && !signal.aborted);
      notices.push(text);
      await releaseReply.promise;
    };
    const queue = new MessageQueue(async (_lane, _agent, text) => { sent.push(text); }, {
      recoveryNoticeFn: async (_lane, _agent, _platform, signal) => {
        if (signal) {
          recoveryStarted.resolve(signal);
          await releaseRecovery.promise;
        }
      },
    });
    assert.ok(queue.enqueueStandalone("lane", { agentId: "main", owner: 1, requestId: 7, platform,
      workspaceRealpath: "/fixture/approved-workspace", expiresAt: Date.now() + 10_000,
      controller: new AbortController(), deadline: deadline.signal, unavailable: "pair unavailable",
      prepare: async () => "prepared facts" }));
    const recoverySignal = await recoveryStarted.promise;
    queue.enqueue("lane", "main", "follow-up", platform);
    deadline.abort();
    await queue.waitForIdle();
    assert.equal(recoverySignal.aborted, true);
    assert.deepEqual(sent, ["follow-up"]);
    assert.deepEqual(notices, ["pair unavailable"]);
    releaseRecovery.resolve();
    releaseReply.resolve();
    await flushMicrotasks();
    assert.deepEqual(sent, ["follow-up"]);
  });

  it("removes a cancelled pending slot and restores ordinary steering immediately", async () => {
    const firstStarted = deferred<void>();
    const releaseFirst = deferred<void>();
    const steered: string[] = [];
    const platform = mockPlatform(undefined, false);
    const queue = new MessageQueue(async (_lane, _agent, text) => {
      if (text === "first") {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
    }, { acknowledgedSteerFn: async (_lane, _agent, text) => { steered.push(text); return false; } });
    queue.enqueue("lane", "main", "first", platform);
    queue.flushPending();
    await firstStarted.promise;
    const controller = new AbortController();
    assert.ok(queue.enqueueStandalone("lane", { agentId: "main", owner: 1, requestId: 7, platform,
      workspaceRealpath: "/fixture/approved-workspace", expiresAt: Date.now() + 10_000,
      controller, deadline: new AbortController().signal, unavailable: "pair unavailable",
      prepare: async () => assert.fail("Cancelled pending request reached preparation") }));
    queue.enqueue("lane", "main", "follow-up", platform);
    assert.equal(queue.cancelStandalone("lane", 2, 7), false);
    assert.equal(queue.cancelStandalone("lane", 1, 8), false);
    assert.deepEqual(steered, []);
    assert.equal(queue.cancelStandalone("lane", 1, 7), true);
    assert.equal(controller.signal.aborted, true);
    assert.equal(queue.hasStandalone("lane"), false);
    assert.deepEqual(steered, ["follow-up"]);
    releaseFirst.resolve();
    await queue.waitForIdle();
  });
});

// -------------------------------------------------------------------
// MessageQueue — pre-send debounce
// -------------------------------------------------------------------

describe("MessageQueue debounce", () => {
  it("debounces rapid messages into a single send", async () => {
    const { processFn, calls } = createMockProcess();
    const queue = new MessageQueue(processFn, { debounceMs: 50 });
    const platform = mockPlatform();

    queue.enqueue("chat1", "main", "hello", platform);
    queue.enqueue("chat1", "main", "world", platform);
    queue.enqueue("chat1", "main", "foo", platform);

    // Before debounce fires, nothing sent
    assert.strictEqual(calls.length, 0);
    assert.strictEqual(queue.getPendingCount("chat1"), 3);

    // Wait for debounce to fire and flush to complete
    await wait(100);

    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].text, "hello\n\nworld\n\nfoo");
    assert.strictEqual(calls[0].chatId, "chat1");
    assert.strictEqual(calls[0].agentId, "main");
    assert.strictEqual(queue.getPendingCount("chat1"), 0);

    queue.clearAll();
  });

  it("sends single message without joining", async () => {
    const { processFn, calls } = createMockProcess();
    const queue = new MessageQueue(processFn, { debounceMs: 30 });
    const platform = mockPlatform();

    queue.enqueue("chat1", "main", "solo message", platform);

    await wait(80);

    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].text, "solo message");

    queue.clearAll();
  });

  it("treats separate chats independently", async () => {
    const { processFn, calls } = createMockProcess();
    const queue = new MessageQueue(processFn, { debounceMs: 30 });
    const platform = mockPlatform();

    queue.enqueue("chat1", "main", "msg1", platform);
    queue.enqueue("chat2", "agent-b", "msg2", platform);

    await wait(80);

    assert.strictEqual(calls.length, 2);
    const chat1Call = calls.find((c) => c.chatId === "chat1");
    const chat2Call = calls.find((c) => c.chatId === "chat2");
    assert.ok(chat1Call);
    assert.ok(chat2Call);
    assert.strictEqual(chat1Call.text, "msg1");
    assert.strictEqual(chat2Call.text, "msg2");

    queue.clearAll();
  });
});

// -------------------------------------------------------------------
// MessageQueue — mid-turn collect
// -------------------------------------------------------------------

describe("MessageQueue mid-turn collect", () => {
  it("buffers messages arriving while busy and drains them after", async () => {
    const mock = createMockProcess();
    const queue = new MessageQueue(mock.processFn, { debounceMs: 30 });
    const platform = mockPlatform();

    // First call will block to simulate processing
    mock.setBlocking(true);

    queue.enqueue("chat1", "main", "initial message", platform);

    // Wait for debounce to fire (flush starts, processFn blocks)
    await wait(60);

    assert.strictEqual(mock.calls.length, 1);
    assert.strictEqual(mock.calls[0].text, "initial message");
    assert.ok(queue.isBusy("chat1"));

    // Enqueue messages while busy — should go to collect buffer
    queue.enqueue("chat1", "main", "queued msg 1", platform);
    queue.enqueue("chat1", "main", "queued msg 2", platform);

    assert.strictEqual(queue.getCollectCount("chat1"), 2);
    assert.strictEqual(queue.getPendingCount("chat1"), 0);

    // Unblock the first call — drain should follow
    mock.setBlocking(false);
    mock.unblock();

    // Wait for drain to complete
    await wait(50);

    assert.strictEqual(mock.calls.length, 2);
    assert.strictEqual(mock.calls[1].chatId, "chat1");
    // Drain uses buildCollectPrompt for multiple messages
    assert.ok(mock.calls[1].text.includes("[Queued messages while agent was busy]"));
    assert.ok(mock.calls[1].text.includes("Queued #1"));
    assert.ok(mock.calls[1].text.includes("queued msg 1"));
    assert.ok(mock.calls[1].text.includes("Queued #2"));
    assert.ok(mock.calls[1].text.includes("queued msg 2"));

    assert.strictEqual(queue.isBusy("chat1"), false);
    assert.strictEqual(queue.getCollectCount("chat1"), 0);

    queue.clearAll();
  });

  it("drains single collected message without header", async () => {
    const mock = createMockProcess();
    const queue = new MessageQueue(mock.processFn, { debounceMs: 30 });
    const platform = mockPlatform();

    mock.setBlocking(true);
    queue.enqueue("chat1", "main", "first", platform);
    await wait(60);

    // Enqueue single message while busy
    queue.enqueue("chat1", "main", "followup", platform);

    mock.setBlocking(false);
    mock.unblock();
    await wait(50);

    assert.strictEqual(mock.calls.length, 2);
    // Single collected message is passed as-is (no header)
    assert.strictEqual(mock.calls[1].text, "followup");

    queue.clearAll();
  });
});

// -------------------------------------------------------------------
// MessageQueue — acknowledged mid-turn steering
// -------------------------------------------------------------------

describe("MessageQueue acknowledged mid-turn steering", () => {
  it("transfers acknowledged entries serially in arrival order with exactly-once cleanup", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000 });
    const steer = createManualAcknowledgedSteer();
    const processCalls: string[] = [];
    let releaseInitial!: () => void;
    const initialBlocked = new Promise<void>((resolve) => { releaseInitial = resolve; });
    const processFn = async (
      _chatId: string,
      _agentId: string,
      text: string,
      _platform: PlatformContext,
      onAgentOwnership: () => void,
    ) => {
      processCalls.push(text);
      onAgentOwnership();
      if (processCalls.length === 1) await initialBlocked;
    };
    const queue = new MessageQueue(processFn, {
      debounceMs: 10,
      acknowledgedSteerFn: steer.steerFn,
    });
    const platform = mockPlatform(undefined, false);
    const cleanups = [0, 0];
    const dropCleanups = [0, 0];

    queue.enqueue("chat1", "main", "initial", platform);
    t.mock.timers.tick(10);
    await flushMicrotasks();
    queue.enqueue("chat1", "main", "first correction", platform,
      () => { cleanups[0]++; }, () => { dropCleanups[0]++; });
    queue.enqueue("chat1", "main", "second correction", platform,
      () => { cleanups[1]++; }, () => { dropCleanups[1]++; });

    assert.deepStrictEqual(
      steer.calls.map(({ text }) => text),
      ["first correction"],
      "only the head entry is attempted while its acknowledgement is pending",
    );
    assert.strictEqual(queue.getCollectCount("chat1"), 2);

    steer.calls[0].accept();
    await flushMicrotasks();
    assert.deepStrictEqual(cleanups, [0, 0], "enqueue acceptance does not transfer ownership");
    assert.deepStrictEqual(dropCleanups, [0, 0]);
    assert.strictEqual(queue.getCollectCount("chat1"), 2);
    assert.deepStrictEqual(
      steer.calls.map(({ text }) => text),
      ["first correction", "second correction"],
      "enqueue acceptance opens the next serial submission before consumption",
    );

    steer.calls[1].accept();
    steer.calls[0].resolve(true);
    await flushMicrotasks();
    assert.deepStrictEqual(cleanups, [1, 0], "consumption transfers only the exact entry");
    assert.deepStrictEqual(dropCleanups, [0, 0], "Pi owns consumed persistent media");
    assert.strictEqual(queue.getCollectCount("chat1"), 1);

    steer.calls[1].resolve(true);
    await flushMicrotasks();
    assert.deepStrictEqual(cleanups, [1, 1]);
    assert.deepStrictEqual(dropCleanups, [0, 0]);
    assert.strictEqual(queue.getCollectCount("chat1"), 0);

    releaseInitial();
    await flushMicrotasks();
    assert.deepStrictEqual(processCalls, ["initial"], "acknowledged entries are not duplicated as followups");
    queue.clearAll();
    assert.deepStrictEqual(cleanups, [1, 1], "later clear cannot repeat acknowledged cleanup");
    assert.deepStrictEqual(dropCleanups, [0, 0]);
  });

  it("stops after a partial failure and preserves the remaining ordered fallback", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000 });
    const steer = createManualAcknowledgedSteer();
    const processCalls: string[] = [];
    let releaseInitial!: () => void;
    const initialBlocked = new Promise<void>((resolve) => { releaseInitial = resolve; });
    const processFn = async (
      _chatId: string,
      _agentId: string,
      text: string,
      _platform: PlatformContext,
      onAgentOwnership: () => void,
    ) => {
      processCalls.push(text);
      onAgentOwnership();
      if (processCalls.length === 1) await initialBlocked;
    };
    const queue = new MessageQueue(processFn, {
      debounceMs: 10,
      acknowledgedSteerFn: steer.steerFn,
    });
    const platform = mockPlatform(undefined, false);
    const cleanups = [0, 0, 0];
    const dropCleanups = [0, 0, 0];

    queue.enqueue("chat1", "main", "initial", platform);
    t.mock.timers.tick(10);
    await flushMicrotasks();
    for (const [index, text] of ["accepted", "fallback one", "fallback two"].entries()) {
      queue.enqueue("chat1", "main", text, platform,
        () => { cleanups[index]++; }, () => { dropCleanups[index]++; });
    }

    steer.calls[0].accept();
    await flushMicrotasks();
    steer.calls[1].resolve(false);
    await flushMicrotasks();
    steer.calls[0].resolve(true);
    await flushMicrotasks();

    assert.deepStrictEqual(
      steer.calls.map(({ text }) => text),
      ["accepted", "fallback one"],
      "a rejected head prevents later steering attempts in this busy turn",
    );
    assert.deepStrictEqual(cleanups, [1, 0, 0]);
    assert.deepStrictEqual(dropCleanups, [0, 0, 0]);
    assert.strictEqual(queue.getCollectCount("chat1"), 2);

    releaseInitial();
    await flushMicrotasks();
    assert.strictEqual(processCalls.length, 2);
    assert.strictEqual(
      processCalls[1],
      buildCollectPrompt(["fallback one", "fallback two"]),
      "unacknowledged entries retain one ordered followup",
    );
    assert.deepStrictEqual(cleanups, [1, 1, 1]);
    assert.deepStrictEqual(dropCleanups, [0, 0, 0], "fallback ownership transfers through processFn");
    assert.strictEqual(queue.getCollectCount("chat1"), 0);
  });

  it("keeps settlement fallback when an acknowledgement callback arrives late", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000 });
    const steer = createManualAcknowledgedSteer();
    const processCalls: string[] = [];
    let releaseInitial!: () => void;
    const initialBlocked = new Promise<void>((resolve) => { releaseInitial = resolve; });
    const processFn = async (
      _chatId: string,
      _agentId: string,
      text: string,
      _platform: PlatformContext,
      onAgentOwnership: () => void,
    ) => {
      processCalls.push(text);
      onAgentOwnership();
      if (processCalls.length === 1) await initialBlocked;
    };
    let cleanup = 0;
    let dropCleanup = 0;
    const queue = new MessageQueue(processFn, {
      debounceMs: 10,
      acknowledgedSteerFn: steer.steerFn,
    });
    const platform = mockPlatform(undefined, false);

    queue.enqueue("chat1", "main", "initial", platform);
    t.mock.timers.tick(10);
    await flushMicrotasks();
    queue.enqueue("chat1", "main", "settlement fallback", platform,
      () => { cleanup++; }, () => { dropCleanup++; });
    assert.strictEqual(steer.calls.length, 1);
    steer.calls[0].accept();
    await flushMicrotasks();

    releaseInitial();
    await flushMicrotasks();
    assert.deepStrictEqual(processCalls, ["initial", "settlement fallback"]);
    assert.strictEqual(cleanup, 1);
    assert.strictEqual(dropCleanup, 0);

    steer.calls[0].resolve(true);
    await flushMicrotasks();
    assert.deepStrictEqual(processCalls, ["initial", "settlement fallback"]);
    assert.strictEqual(cleanup, 1, "late success cannot consume the fallback twice");
    assert.strictEqual(dropCleanup, 0);
  });

  it("keeps the total collect cap while one head acknowledgement is pending", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000 });
    const steer = createManualAcknowledgedSteer();
    let releaseInitial!: () => void;
    const initialBlocked = new Promise<void>((resolve) => { releaseInitial = resolve; });
    const processFn = async (
      _chatId: string,
      _agentId: string,
      _text: string,
      _platform: PlatformContext,
      onAgentOwnership: () => void,
    ) => {
      onAgentOwnership();
      await initialBlocked;
    };
    const notices: string[] = [];
    let rejectedCleanup = 0;
    let rejectedDropCleanup = 0;
    const queue = new MessageQueue(processFn, {
      debounceMs: 10,
      queueCap: 2,
      acknowledgedSteerFn: steer.steerFn,
    });
    const platform = mockPlatform((message) => { notices.push(message); }, false);

    queue.enqueue("chat1", "main", "initial", platform);
    t.mock.timers.tick(10);
    await flushMicrotasks();
    queue.enqueue("chat1", "main", "head", platform);
    queue.enqueue("chat1", "main", "tail", platform);
    queue.enqueue("chat1", "main", "overflow", platform,
      () => { rejectedCleanup++; }, () => { rejectedDropCleanup++; });
    await flushMicrotasks();

    assert.strictEqual(queue.getCollectCount("chat1"), 2);
    assert.strictEqual(steer.calls.length, 1);
    assert.deepStrictEqual(notices, [QUEUE_REJECTION_MESSAGE]);
    assert.strictEqual(rejectedCleanup, 1);
    assert.strictEqual(rejectedDropCleanup, 1);

    queue.clear("chat1");
    releaseInitial();
    await flushMicrotasks();
  });

  it("clears a pending attempt once and ignores its callback after chat replacement", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000 });
    const steer = createManualAcknowledgedSteer();
    const processCalls: string[] = [];
    let releaseInitial!: () => void;
    const initialBlocked = new Promise<void>((resolve) => { releaseInitial = resolve; });
    const processFn = async (
      _chatId: string,
      _agentId: string,
      text: string,
      _platform: PlatformContext,
      onAgentOwnership: () => void,
    ) => {
      processCalls.push(text);
      onAgentOwnership();
      if (processCalls.length === 1) await initialBlocked;
    };
    let cleanup = 0;
    let dropCleanup = 0;
    const queue = new MessageQueue(processFn, {
      debounceMs: 10,
      acknowledgedSteerFn: steer.steerFn,
    });
    const platform = mockPlatform(undefined, false);

    queue.enqueue("chat1", "main", "initial", platform);
    t.mock.timers.tick(10);
    await flushMicrotasks();
    queue.enqueue("chat1", "main", "old correction", platform,
      () => { cleanup++; }, () => { dropCleanup++; });
    assert.strictEqual(steer.calls.length, 1);

    queue.clear("chat1");
    assert.strictEqual(cleanup, 1);
    assert.strictEqual(dropCleanup, 1);
    queue.enqueue("chat1", "main", "replacement message", platform);

    steer.calls[0].resolve(true);
    await flushMicrotasks();
    assert.strictEqual(queue.getPendingCount("chat1"), 1);
    assert.strictEqual(cleanup, 1);
    assert.strictEqual(dropCleanup, 1, "late acknowledgement cannot touch replacement state");

    releaseInitial();
    t.mock.timers.tick(10);
    await flushMicrotasks();
    assert.deepStrictEqual(processCalls, ["initial", "replacement message"]);
  });
});

// -------------------------------------------------------------------
// MessageQueue — queue cap
// -------------------------------------------------------------------

describe("MessageQueue queue cap", () => {
  it("reports pending and collect admission while rejecting saturation and shutdown", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000 });
    const process = createMockProcess();
    process.setBlocking(true);
    const queue = new MessageQueue(process.processFn, { debounceMs: 10, queueCap: 1 });
    const platform = mockPlatform(undefined, false);

    assert.strictEqual(queue.enqueue("chat1", "main", "pending", platform), true);
    assert.strictEqual(queue.enqueue("chat1", "main", "pending overflow", platform), false);

    t.mock.timers.tick(10);
    await flushMicrotasks();
    assert.strictEqual(queue.isBusy("chat1"), true);
    assert.strictEqual(queue.enqueue("chat1", "main", "collect", platform), true);
    assert.strictEqual(queue.enqueue("chat1", "main", "collect overflow", platform), false);

    queue.beginShutdown();
    assert.strictEqual(queue.enqueue("chat2", "main", "after shutdown", platform), false);

    process.setBlocking(false);
    process.unblock();
    await queue.waitForIdle();
    queue.clearAll();
  });

  it("rejects a concurrent debounce burst visibly while processing each accepted input once", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000 });
    const { processFn, calls } = createMockProcess();
    const notices: string[] = [];
    const platform = mockPlatform((message) => { notices.push(message); }, false);
    const queue = new MessageQueue(processFn, { debounceMs: 50, queueCap: 3 });
    const rejectedCleanups = Array.from({ length: 5 }, () => ({ cleanup: 0, drop: 0 }));
    const saturationBefore = (await messageQueueSaturation.get()).values
      .find(({ labels }) => labels.buffer === "debounce")?.value ?? 0;
    const noticesBefore = (await messageQueueRejectionNotices.get()).values
      .find(({ labels }) => labels.buffer === "debounce" && labels.result === "sent")?.value ?? 0;

    await Promise.all([
      "accepted-1",
      "accepted-2",
      "accepted-3",
      ...rejectedCleanups.map((_, index) => `rejected-${index}`),
    ].map(async (text, index) => {
      await Promise.resolve();
      const rejected = rejectedCleanups[index - 3];
      queue.enqueue(
        "chat1",
        "main",
        text,
        platform,
        rejected ? () => { rejected.cleanup++; } : undefined,
        rejected ? () => { rejected.drop++; } : undefined,
      );
    }));
    await flushMicrotasks();

    assert.strictEqual(queue.getPendingCount("chat1"), 3, "debounce buffer remains bounded");
    assert.deepStrictEqual(notices, [QUEUE_REJECTION_MESSAGE], "a burst gets one visible rejection");
    for (const counts of rejectedCleanups) {
      assert.deepStrictEqual(counts, { cleanup: 1, drop: 1 }, "rejected media cleanup runs once");
    }

    t.mock.timers.tick(50);
    await flushMicrotasks();
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].text, "accepted-1\n\naccepted-2\n\naccepted-3");
    assert.ok(!calls[0].text.includes("rejected"));
    const saturationAfter = (await messageQueueSaturation.get()).values
      .find(({ labels }) => labels.buffer === "debounce")?.value ?? 0;
    const noticesAfter = (await messageQueueRejectionNotices.get()).values
      .find(({ labels }) => labels.buffer === "debounce" && labels.result === "sent")?.value ?? 0;
    assert.strictEqual(saturationAfter - saturationBefore, 5, "production saturation wiring records each rejection");
    assert.strictEqual(noticesAfter - noticesBefore, 1, "production notice wiring records the visible outcome");

    queue.clearAll();
  });

  it("keeps one collect request in flight, rejects overflow visibly, and does not duplicate accepted media", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000 });
    const calls: string[] = [];
    let releaseInitial!: () => void;
    const initialBlocked = new Promise<void>((resolve) => { releaseInitial = resolve; });
    const processFn = async (
      _chatId: string,
      _agentId: string,
      text: string,
      _platform: PlatformContext,
      onAgentOwnership: () => void,
    ) => {
      calls.push(text);
      onAgentOwnership();
      if (calls.length === 1) await initialBlocked;
    };
    const notices: string[] = [];
    const platform = mockPlatform((message) => { notices.push(message); }, false);
    const queue = new MessageQueue(processFn, { debounceMs: 10, queueCap: 2 });
    const acceptedCleanups = [0, 0];
    const acceptedDrops = [0, 0];
    let rejectedCleanup = 0;
    let rejectedDrop = 0;

    queue.enqueue("chat1", "main", "initial", platform);
    t.mock.timers.tick(10);
    await flushMicrotasks();
    assert.strictEqual(queue.isBusy("chat1"), true);

    queue.enqueue("chat1", "main", "media-1", platform,
      () => { acceptedCleanups[0]++; }, () => { acceptedDrops[0]++; });
    queue.enqueue("chat1", "main", "media-2", platform,
      () => { acceptedCleanups[1]++; }, () => { acceptedDrops[1]++; });
    queue.enqueue("chat1", "main", "rejected-media", platform,
      () => { rejectedCleanup++; }, () => { rejectedDrop++; });
    await flushMicrotasks();

    assert.strictEqual(queue.getCollectCount("chat1"), 2, "collect buffer remains bounded");
    assert.deepStrictEqual(notices, [QUEUE_REJECTION_MESSAGE]);
    assert.strictEqual(rejectedCleanup, 1);
    assert.strictEqual(rejectedDrop, 1);

    releaseInitial();
    await flushMicrotasks();
    assert.strictEqual(calls.length, 2, "initial and one combined followup are processed");
    assert.ok(calls[1].includes("media-1"));
    assert.ok(calls[1].includes("media-2"));
    assert.ok(!calls[1].includes("rejected-media"));
    assert.deepStrictEqual(acceptedCleanups, [1, 1]);
    assert.deepStrictEqual(acceptedDrops, [0, 0], "accepted persistent media transfers ownership");

    queue.clearAll();
  });

  it("preserves the notice cooldown across idle eviction and clears its expiry timer", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000 });
    const { processFn, calls } = createMockProcess();
    const notices: string[] = [];
    const platform = mockPlatform((message) => { notices.push(message); }, false);
    const queue = new MessageQueue(processFn, {
      debounceMs: 10,
      queueCap: 1,
    });

    queue.enqueue("chat1", "main", "accepted", platform);
    queue.enqueue("chat1", "main", "rejected", platform);
    await flushMicrotasks();
    assert.strictEqual(notices.length, 1);

    t.mock.timers.tick(10);
    await flushMicrotasks();
    assert.strictEqual(calls.length, 1, "the first accepted burst becomes idle");

    queue.enqueue("chat1", "main", "accepted-inside-cooldown", platform);
    queue.enqueue("chat1", "main", "rejected-inside-cooldown", platform);
    await flushMicrotasks();
    assert.strictEqual(notices.length, 1, "idle eviction must not reset the cooldown");
    t.mock.timers.tick(10);
    await flushMicrotasks();

    t.mock.timers.tick(DEFAULT_REJECTION_NOTICE_COOLDOWN_MS - 20);
    queue.enqueue("chat1", "main", "accepted-after-cooldown", platform);
    queue.enqueue("chat1", "main", "rejected-after-cooldown", platform);
    await flushMicrotasks();
    assert.strictEqual(notices.length, 2, "one later rejection is visible after the cooldown");

    queue.clear("chat1");
    t.mock.timers.runAll();
    await flushMicrotasks();
    assert.strictEqual(notices.length, 2, "no rejection timer leaks or fires after clear");
  });

  it("clear/reconnect cancels a scheduled rejection notice and cleans accepted and rejected media once", async () => {
    const { processFn, calls } = createMockProcess();
    const notices: string[] = [];
    const platform = mockPlatform((message) => { notices.push(message); });
    let acceptedCleanup = 0;
    let acceptedDrop = 0;
    let rejectedCleanup = 0;
    let rejectedDrop = 0;
    const queue = new MessageQueue(processFn, { debounceMs: 10_000, queueCap: 1 });

    queue.enqueue("chat1", "main", "accepted", platform,
      () => { acceptedCleanup++; }, () => { acceptedDrop++; });
    queue.enqueue("chat1", "main", "rejected", platform,
      () => { rejectedCleanup++; }, () => { rejectedDrop++; });
    queue.clear("chat1");
    await flushMicrotasks();

    assert.deepStrictEqual(notices, [], "clear cancels the not-yet-dispatched notice");
    assert.strictEqual(calls.length, 0);
    assert.deepStrictEqual(
      { acceptedCleanup, acceptedDrop, rejectedCleanup, rejectedDrop },
      { acceptedCleanup: 1, acceptedDrop: 1, rejectedCleanup: 1, rejectedDrop: 1 },
    );
  });

  it("contains rejection-notification failures without retrying or affecting cleanup", async () => {
    const { processFn } = createMockProcess();
    let attempts = 0;
    const platform = mockPlatform(async () => {
      attempts++;
      throw new Error("notification unavailable");
    });
    let cleanup = 0;
    let dropCleanup = 0;
    const queue = new MessageQueue(processFn, { debounceMs: 10_000, queueCap: 1 });

    queue.enqueue("chat1", "main", "accepted", platform);
    queue.enqueue("chat1", "main", "rejected", platform,
      () => { cleanup++; }, () => { dropCleanup++; });
    await flushMicrotasks();

    assert.strictEqual(attempts, 1, "a failed cosmetic notice is not retried");
    assert.strictEqual(cleanup, 1);
    assert.strictEqual(dropCleanup, 1);
    queue.clearAll();
  });
});

// -------------------------------------------------------------------
// MessageQueue — clear
// -------------------------------------------------------------------

describe("MessageQueue clear", () => {
  it("clears pending messages and cancels debounce timer", async () => {
    const { processFn, calls } = createMockProcess();
    const queue = new MessageQueue(processFn, { debounceMs: 100 });
    const platform = mockPlatform();

    queue.enqueue("chat1", "main", "will be cleared", platform);
    assert.strictEqual(queue.getPendingCount("chat1"), 1);

    queue.clear("chat1");

    // Wait past debounce time — should NOT have sent
    await wait(150);
    assert.strictEqual(calls.length, 0);

    queue.clearAll();
  });

  it("clear is safe for unknown chatId", () => {
    const { processFn } = createMockProcess();
    const queue = new MessageQueue(processFn);
    queue.clear("nonexistent");
  });

  it("clearAll clears all chats", async () => {
    const { processFn, calls } = createMockProcess();
    const queue = new MessageQueue(processFn, { debounceMs: 100 });
    const platform = mockPlatform();

    queue.enqueue("chat1", "main", "msg1", platform);
    queue.enqueue("chat2", "agent-b", "msg2", platform);

    queue.clearAll();

    await wait(150);
    assert.strictEqual(calls.length, 0);
  });
});

// -------------------------------------------------------------------
// MessageQueue — status methods
// -------------------------------------------------------------------

describe("MessageQueue status", () => {
  it("reports not busy for unknown chat", () => {
    const { processFn } = createMockProcess();
    const queue = new MessageQueue(processFn);
    assert.strictEqual(queue.isBusy("unknown"), false);
    assert.strictEqual(queue.getPendingCount("unknown"), 0);
    assert.strictEqual(queue.getCollectCount("unknown"), 0);
  });
});

// -------------------------------------------------------------------
// MessageQueue — error handling
// -------------------------------------------------------------------

describe("MessageQueue error handling", () => {
  it("catches processFn errors and sends error reply via platform", async () => {
    let repliedText = "";
    const errorPlatform: PlatformContext = {
      ...mockPlatform(),
      async replyError(text: string) {
        repliedText = text;
      },
    };

    const failProcess = async () => {
      throw new Error("agent exploded");
    };

    const queue = new MessageQueue(failProcess, { debounceMs: 30 });
    queue.enqueue("chat1", "main", "trigger error", errorPlatform);

    await wait(80);

    assert.ok(repliedText.includes("Something went wrong"));
    assert.strictEqual(queue.isBusy("chat1"), false);

    queue.clearAll();
  });

  it("does not send an error reply when the queue is cleared before processFn rejects", async () => {
    let unblock!: () => void;
    let replyCount = 0;
    const errorPlatform: PlatformContext = {
      ...mockPlatform(),
      async replyError() {
        replyCount++;
      },
    };

    const rejectAfterClear = async () => {
      await new Promise<void>((resolve) => { unblock = resolve; });
      throw new Error("Session startup superseded by clean");
    };

    const queue = new MessageQueue(rejectAfterClear, { debounceMs: 20 });
    queue.enqueue("chat1", "main", "trigger clean race", errorPlatform);

    await wait(50);
    assert.ok(queue.isBusy("chat1"), "flush is in progress before clear");

    queue.clear("chat1");
    unblock();
    await wait(50);

    assert.strictEqual(replyCount, 0, "cleared queue must not send a stale error reply");
    assert.strictEqual(queue.isBusy("chat1"), false);

    queue.clearAll();
  });

  it("catches errors during collect buffer drain and sends error reply", async () => {
    let callCount = 0;
    let repliedText = "";
    const errorPlatform: PlatformContext = {
      ...mockPlatform(),
      async replyError(text: string) {
        repliedText = text;
      },
    };

    const failOnDrain = async () => {
      callCount++;
      if (callCount === 2) {
        throw new Error("Drain exploded");
      }
      // First call (flush) succeeds but blocks to allow enqueueing mid-turn
      if (callCount === 1) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 30);
        });
      }
    };

    const queue = new MessageQueue(failOnDrain, { debounceMs: 20 });
    queue.enqueue("chat1", "main", "initial", errorPlatform);

    await wait(40);

    // Now enqueue a mid-turn message while busy
    queue.enqueue("chat1", "main", "queued msg", errorPlatform);

    // Wait for flush + drain to complete
    await wait(100);

    assert.strictEqual(callCount, 2);
    assert.ok(repliedText.includes("Something went wrong:"));
    assert.strictEqual(queue.isBusy("chat1"), false);

    queue.clearAll();
  });
});

// -------------------------------------------------------------------
// MessageQueue — drop cleanups (persistent media reclamation)
// -------------------------------------------------------------------

describe("MessageQueue drop cleanups", () => {
  it("runs pendingDropCleanups when processFn throws", async () => {
    let dropFired = 0;
    let cleanupFired = 0;
    const failProcess = async () => { throw new Error("send failed"); };

    const queue = new MessageQueue(failProcess, { debounceMs: 20 });
    const platform = mockPlatform();

    queue.enqueue(
      "chat1", "main", "hello", platform,
      () => { cleanupFired++; },
      () => { dropFired++; },
    );

    await wait(80);

    assert.strictEqual(cleanupFired, 1, "turn cleanup fires on error");
    assert.strictEqual(dropFired, 1, "drop cleanup MUST fire when delivery fails");

    queue.clearAll();
  });

  it("does NOT run pendingDropCleanups on successful delivery", async () => {
    let dropFired = 0;
    const { processFn } = createMockProcess();
    const queue = new MessageQueue(processFn, { debounceMs: 20 });
    const platform = mockPlatform();

    queue.enqueue(
      "chat1", "main", "hello", platform,
      undefined,
      () => { dropFired++; },
    );

    await wait(80);

    assert.strictEqual(dropFired, 0, "drop cleanup must not fire on success — session owns file");

    queue.clearAll();
  });

  it("runs pendingDropCleanups exactly once when queue is cleared mid-process before ownership transfer", async () => {
    let dropFired = 0;
    let unblock!: () => void;
    // processFn that blocks WITHOUT signaling ownership — mimics a real
    // session that hasn't yet received any stream events from the agent.
    const blockBeforeOwnership = async () => {
      await new Promise<void>((resolve) => { unblock = resolve; });
    };
    const queue = new MessageQueue(blockBeforeOwnership, { debounceMs: 20 });
    const platform = mockPlatform();

    queue.enqueue(
      "chat1", "main", "hello", platform,
      undefined,
      () => { dropFired++; },
    );

    // Wait for flush to start
    await wait(50);
    assert.ok(queue.isBusy("chat1"));

    // Clear while processFn is still blocked (and ownership not yet signaled)
    queue.clear("chat1");

    // Unblock — post-await code notices queue was cleared
    unblock();
    await wait(50);

    assert.strictEqual(dropFired, 1, "drop cleanup must fire exactly once on clear-while-busy when ownership hasn't transferred");

    queue.clearAll();
  });

  it("runs collectDropCleanups when drain processFn throws", async () => {
    let dropFired = 0;
    let callCount = 0;
    const processFn = async () => {
      callCount++;
      if (callCount === 1) {
        // block first call so a mid-turn message lands in collect buffer
        await new Promise<void>((r) => setTimeout(r, 30));
      } else {
        throw new Error("drain exploded");
      }
    };
    const queue = new MessageQueue(processFn, { debounceMs: 20 });
    const platform = mockPlatform();

    queue.enqueue("chat1", "main", "initial", platform);

    // Wait for flush to start processing (callCount goes to 1)
    await wait(40);

    // Enqueue a mid-turn message with a drop cleanup
    queue.enqueue(
      "chat1", "main", "mid-turn", platform,
      undefined,
      () => { dropFired++; },
    );

    // Wait for flush + drain to complete (drain will throw)
    await wait(120);

    assert.strictEqual(callCount, 2, "both flush and drain ran");
    assert.strictEqual(dropFired, 1, "collect drop cleanup fires on drain failure");

    queue.clearAll();
  });

  it("does NOT run collectDropCleanups on successful drain", async () => {
    let dropFired = 0;
    const mock = createMockProcess();
    const queue = new MessageQueue(mock.processFn, { debounceMs: 20 });
    const platform = mockPlatform();

    mock.setBlocking(true);
    queue.enqueue("chat1", "main", "initial", platform);
    await wait(40);

    queue.enqueue(
      "chat1", "main", "mid-turn", platform,
      undefined,
      () => { dropFired++; },
    );

    mock.setBlocking(false);
    mock.unblock();
    await wait(80);

    assert.strictEqual(dropFired, 0, "drop cleanup must not fire on successful drain");

    queue.clearAll();
  });

  it("runs collectDropCleanups when queue is cleared mid-drain before ownership transfer", async () => {
    let dropFired = 0;
    const unblockers: Array<() => void> = [];
    // processFn that blocks WITHOUT signaling ownership on each call.
    const blockBeforeOwnership = async () => {
      await new Promise<void>((resolve) => { unblockers.push(resolve); });
    };
    const queue = new MessageQueue(blockBeforeOwnership, { debounceMs: 20 });
    const platform = mockPlatform();

    queue.enqueue("chat1", "main", "initial", platform);
    await wait(40); // flush is now blocked on initial

    // Mid-turn message with drop cleanup — buffered in collect
    queue.enqueue(
      "chat1", "main", "mid-turn", platform,
      undefined,
      () => { dropFired++; },
    );

    // Unblock the FIRST call; drain begins and blocks on the NEXT call.
    unblockers.shift()?.();
    await wait(40);

    // Clear the queue while drain is blocked on the collect message.
    queue.clear("chat1");

    // Unblock drain so it returns and notices queue was cleared.
    unblockers.shift()?.();
    await wait(40);

    assert.strictEqual(dropFired, 1, "drop cleanup fires exactly once on clear-mid-drain");

    queue.clearAll();
  });

  it("does NOT run pendingDropCleanups when processFn signals ownership then throws (issue #99 regression)", async () => {
    let dropFired = 0;
    let cleanupFired = 0;
    // Simulate: agent accepted prompt (ownership signaled), then response
    // relay failed (e.g. Telegram sendMessage failed for the first chunk).
    const ownThenFail = async (
      _chatId: string, _agentId: string, _text: string,
      _platform: PlatformContext, onAgentOwnership: () => void,
    ) => {
      onAgentOwnership();
      throw new Error("response relay failed after agent committed turn");
    };

    const queue = new MessageQueue(ownThenFail, { debounceMs: 20 });
    const platform = mockPlatform();

    queue.enqueue(
      "chat1", "main", "hello", platform,
      () => { cleanupFired++; },
      () => { dropFired++; },
    );

    await wait(80);

    assert.strictEqual(cleanupFired, 1, "turn cleanup still fires on relay failure");
    assert.strictEqual(dropFired, 0, "drop cleanup MUST NOT fire after ownership transferred — session owns media");

    queue.clearAll();
  });

  it("does NOT run collectDropCleanups when drain processFn signals ownership then throws", async () => {
    let dropFired = 0;
    let callCount = 0;
    const processFn = async (
      _chatId: string, _agentId: string, _text: string,
      _platform: PlatformContext, onAgentOwnership: () => void,
    ) => {
      callCount++;
      if (callCount === 1) {
        await new Promise<void>((r) => setTimeout(r, 30));
      } else {
        onAgentOwnership();
        throw new Error("drain relay failed after agent committed turn");
      }
    };
    const queue = new MessageQueue(processFn, { debounceMs: 20 });
    const platform = mockPlatform();

    queue.enqueue("chat1", "main", "initial", platform);
    await wait(40);

    queue.enqueue(
      "chat1", "main", "mid-turn", platform,
      undefined,
      () => { dropFired++; },
    );

    await wait(120);

    assert.strictEqual(callCount, 2, "both flush and drain ran");
    assert.strictEqual(dropFired, 0, "drop cleanup MUST NOT fire after ownership transferred mid-drain");

    queue.clearAll();
  });

  it("runs drop cleanups when message is rejected by cap", () => {
    let dropFired = 0;
    const { processFn } = createMockProcess();
    const queue = new MessageQueue(processFn, { debounceMs: 1000, queueCap: 1 });
    const platform = mockPlatform();

    queue.enqueue("chat1", "main", "first", platform);
    queue.enqueue(
      "chat1", "main", "second", platform,
      undefined,
      () => { dropFired++; },
    );

    assert.strictEqual(dropFired, 1, "cap-rejected message runs its drop cleanup");

    queue.clearAll();
  });
});

const INJECT_CHAT = "__inject_test__";

// -------------------------------------------------------------------
// MessageQueue — reliable mid-turn buffering
// -------------------------------------------------------------------

describe("MessageQueue mid-turn buffering", () => {
  it("buffers and drains a mid-turn user message as a followup", async () => {
    const mock = createMockProcess();
    const queue = new MessageQueue(mock.processFn, { debounceMs: 30 });
    const platform = mockPlatform();

    mock.setBlocking(true);
    queue.enqueue(INJECT_CHAT, "main", "initial", platform);
    await wait(60);

    queue.enqueue(INJECT_CHAT, "main", "mid-turn msg", platform);
    assert.strictEqual(queue.getCollectCount(INJECT_CHAT), 1);

    mock.setBlocking(false);
    mock.unblock();
    await wait(80);
    assert.strictEqual(mock.calls.length, 2);
    assert.strictEqual(mock.calls[1].text, "mid-turn msg");

    queue.clearAll();
  });

  it("runs cleanup after buffered mid-turn delivery and does not run drop-cleanup", async () => {
    const mock = createMockProcess();
    const queue = new MessageQueue(mock.processFn, { debounceMs: 30 });
    const platform = mockPlatform();

    mock.setBlocking(true);
    queue.enqueue(INJECT_CHAT, "pi-agent", "initial", platform);
    await wait(60);

    let cleaned = false;
    let dropped = false;
    queue.enqueue(
      INJECT_CHAT,
      "pi-agent",
      "buffered",
      platform,
      () => { cleaned = true; },
      () => { dropped = true; },
    );

    assert.strictEqual(cleaned, false, "cleanup waits until the buffered followup is processed");
    assert.strictEqual(dropped, false, "drop-cleanup must not run while buffered");

    mock.setBlocking(false);
    mock.unblock();
    await wait(80);

    assert.strictEqual(cleaned, true, "cleanup runs after buffered delivery");
    assert.strictEqual(dropped, false, "drop-cleanup never runs after agent ownership");

    queue.clearAll();
  });

  it("caps the mid-turn collect buffer, rejects overflow visibly, and runs overflow cleanup", async () => {
    const mock = createMockProcess();
    const queue = new MessageQueue(mock.processFn, { debounceMs: 30, queueCap: 2 });
    const notices: string[] = [];
    const platform = mockPlatform((message) => { notices.push(message); });
    let overflowCleanup = 0;
    let overflowDropCleanup = 0;

    mock.setBlocking(true);
    queue.enqueue(INJECT_CHAT, "pi-agent", "initial", platform);
    await wait(60);

    queue.enqueue(INJECT_CHAT, "pi-agent", "b1", platform);
    queue.enqueue(INJECT_CHAT, "pi-agent", "b2", platform);
    queue.enqueue(
      INJECT_CHAT,
      "pi-agent",
      "drop",
      platform,
      () => { overflowCleanup++; },
      () => { overflowDropCleanup++; },
    );

    assert.strictEqual(queue.getCollectCount(INJECT_CHAT), 2, "collect buffer capped at queueCap");
    assert.strictEqual(overflowCleanup, 1, "overflow cleanup runs immediately for the rejected message");
    assert.strictEqual(overflowDropCleanup, 1, "overflow drop cleanup runs for the rejected message");
    await flushMicrotasks();
    assert.deepStrictEqual(notices, [QUEUE_REJECTION_MESSAGE]);

    mock.setBlocking(false);
    mock.unblock();
    await wait(80);

    assert.strictEqual(mock.calls.length, 2, "buffered messages drain as one followup; rejected input is gone");
    assert.ok(mock.calls[1].text.includes("b1"));
    assert.ok(mock.calls[1].text.includes("b2"));
    assert.ok(!mock.calls[1].text.includes("drop"), "the over-cap message was rejected, not delivered");
    assert.strictEqual(overflowCleanup, 1, "overflow cleanup is not repeated during drain");
    assert.strictEqual(overflowDropCleanup, 1, "overflow drop cleanup is not repeated during drain");

    queue.clearAll();
  });
});

// -------------------------------------------------------------------
// MessageQueue — shutdown barrier
// -------------------------------------------------------------------

describe("MessageQueue shutdown barrier", () => {
  it("flushes accepted debounce work and rejects later messages", async () => {
    const mock = createMockProcess();
    const queue = new MessageQueue(mock.processFn, { debounceMs: 20 });
    let pendingCleanup = 0;
    let rejectedCleanup = 0;

    queue.enqueue("pending", "main", "pending", mockPlatform(), () => { pendingCleanup++; });
    queue.beginShutdown();
    queue.flushPending();
    queue.enqueue(
      "rejected",
      "main",
      "rejected",
      mockPlatform(),
      () => { rejectedCleanup++; },
      () => { rejectedCleanup++; },
    );

    await wait(40);
    assert.equal(mock.calls.length, 1);
    assert.equal(mock.calls[0].text, "pending");
    assert.equal(pendingCleanup, 1, "accepted work is consumed during shutdown");
    assert.equal(rejectedCleanup, 2, "rejected shutdown work is cleaned immediately");

    queue.clearAll();
    assert.equal(pendingCleanup, 1);
  });

  it("waits for a flush that started before shutdown", async () => {
    const mock = createMockProcess();
    mock.setBlocking(true);
    const queue = new MessageQueue(mock.processFn, { debounceMs: 10 });
    queue.enqueue("chat", "main", "active", mockPlatform());
    await wait(30);
    assert.equal(mock.calls.length, 1);

    queue.beginShutdown();
    let idle = false;
    const waiting = queue.waitForIdle().then(() => { idle = true; });
    await flushMicrotasks();
    assert.equal(idle, false);

    mock.setBlocking(false);
    mock.unblock();
    await waiting;
    assert.equal(idle, true);
    queue.clearAll();
  });
});

// -------------------------------------------------------------------
// MessageQueue — pre-stream typing indicator
// -------------------------------------------------------------------

/** Create a mock platform that tracks sendTyping calls. */
function mockTypingPlatform(opts?: { typingIndicator?: boolean }) {
  const typings: number[] = [];
  const platform: PlatformContext = {
    maxMessageLength: 4096,
    typingIntervalMs: 50, // short interval for fast tests
    typingIndicator: opts?.typingIndicator !== false,
    async sendMessage() { return "1"; },
    async deleteMessage() {},
    async sendDraft() { return { status: "unsupported" } as const; },
    async sendTyping() { typings.push(Date.now()); },
    async sendFile() {},
    async replyError() {},
  };
  return { platform, typings };
}

describe("MessageQueue pre-stream typing", () => {
  it("sends typing when flush starts (before processFn)", async () => {
    const { platform, typings } = mockTypingPlatform();
    let typingsAtProcessStart = 0;

    const processFn = async (_chatId: string, _agentId: string, _text: string, _platform: PlatformContext) => {
      typingsAtProcessStart = typings.length;
    };

    const queue = new MessageQueue(processFn, { debounceMs: 30 });
    queue.enqueue("chat1", "main", "hello", platform);

    await wait(80);

    // Typing should have been sent before processFn was called
    assert.ok(typingsAtProcessStart >= 1, `Expected typing before processFn, got ${typingsAtProcessStart}`);

    queue.clearAll();
  });

  it("sets preStreamTypingTimer on platform before processFn", async () => {
    const { platform } = mockTypingPlatform();
    let timerSeenInProcessFn: ReturnType<typeof setInterval> | undefined;

    const processFn = async (_chatId: string, _agentId: string, _text: string, p: PlatformContext) => {
      timerSeenInProcessFn = p.preStreamTypingTimer;
    };

    const queue = new MessageQueue(processFn, { debounceMs: 30 });
    queue.enqueue("chat1", "main", "hello", platform);

    await wait(80);

    assert.ok(timerSeenInProcessFn !== undefined, "preStreamTypingTimer should be set during processFn");
    // After processFn completes, timer should be cleaned up
    assert.strictEqual(platform.preStreamTypingTimer, undefined, "timer should be cleared after processing");

    queue.clearAll();
  });

  it("cleans up pre-stream typing on processFn error", async () => {
    const { platform, typings } = mockTypingPlatform();

    const failProcess = async () => {
      throw new Error("boom");
    };

    const queue = new MessageQueue(failProcess, { debounceMs: 30 });
    queue.enqueue("chat1", "main", "trigger error", platform);

    await wait(80);

    // Typing was sent before the error
    assert.ok(typings.length >= 1, "typing should have been sent before error");
    // Timer should be cleaned up despite error
    assert.strictEqual(platform.preStreamTypingTimer, undefined, "timer should be cleared after error");

    queue.clearAll();
  });

  it("does not send typing when typingIndicator is false", async () => {
    const { platform, typings } = mockTypingPlatform({ typingIndicator: false });
    const { processFn } = createMockProcess();

    const queue = new MessageQueue(processFn, { debounceMs: 30 });
    queue.enqueue("chat1", "main", "hello", platform);

    await wait(80);

    assert.strictEqual(typings.length, 0, "should not send typing when disabled");
    assert.strictEqual(platform.preStreamTypingTimer, undefined, "no timer when typing disabled");

    queue.clearAll();
  });

  it("sends typing during drain of collect buffer", async () => {
    const { platform, typings } = mockTypingPlatform();
    const mock = createMockProcess();

    const queue = new MessageQueue(mock.processFn, { debounceMs: 30 });

    mock.setBlocking(true);
    queue.enqueue("chat1", "main", "initial", platform);
    await wait(60);

    const typingsBeforeCollect = typings.length;

    // Enqueue mid-turn message
    queue.enqueue("chat1", "main", "collected msg", platform);

    mock.setBlocking(false);
    mock.unblock();
    await wait(80);

    // Typing should have been sent during drain as well
    assert.ok(typings.length > typingsBeforeCollect, "typing should fire during collect drain");

    queue.clearAll();
  });
});

it('carries explicit vision paths through debounce, acknowledged steering and fallback custody', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const processed: Array<{ text: string; paths?: string[] }> = [];
  const steered: Array<{ text: string; paths?: string[] }> = [];
  const released: string[] = [], dropped: string[] = [];
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const queue = new MessageQueue(async (_chat, _agent, text, _platform, own, paths) => {
    processed.push({ text, paths }); own();
    if (processed.length === 1) await gate;
  }, {
    acknowledgedSteerFn: async (_chat, _agent, text, enqueued, paths) => {
      steered.push({ text, paths }); enqueued?.(); return text === 'accepted';
    },
  });
  const platform = mockPlatform(undefined, false);
  queue.enqueue('vision', 'test', 'first', platform, undefined, undefined, ['first.png']);
  queue.enqueue('vision', 'test', 'second', platform, undefined, undefined, ['second.png']);
  t.mock.timers.tick(3000); await flushMicrotasks();
  assert.deepEqual(processed, [{ text: 'first\n\nsecond', paths: ['first.png', 'second.png'] }]);
  queue.enqueue('vision', 'test', 'accepted', platform, () => released.push('accepted'), () => dropped.push('accepted'), ['accepted.png']);
  await flushMicrotasks();
  queue.enqueue('vision', 'test', 'fallback', platform, () => released.push('fallback'), () => dropped.push('fallback'), ['fallback.png']);
  await flushMicrotasks();
  assert.deepEqual(steered, [{ text: 'accepted', paths: ['accepted.png'] }, { text: 'fallback', paths: ['fallback.png'] }]);
  finish(); for (let i = 0; i < 5; i++) await flushMicrotasks();
  assert.deepEqual(processed[1], { text: 'fallback', paths: ['fallback.png'] });
  assert.deepEqual(released, ['accepted', 'fallback']); assert.deepEqual(dropped, []);
  queue.clearAll();
});

it('delivers coalesced photo overflow with text and fitting vision inputs, preserving queue custody', async t => {
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { buildPiPromptCommand } = await import('../pi-rpc-protocol.js');
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const dir = mkdtempSync(join(tmpdir(), 'queue-vision-'));
  const paths = Array.from({ length: 60 }, (_, i) => {
    const path = join(dir, `${i}.jpg`); writeFileSync(path, Buffer.from([255, 216, 255, 217])); return path;
  });
  const commands: ReturnType<typeof buildPiPromptCommand>[] = [];
  const released: string[] = [], dropped: string[] = [];
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const queue = new MessageQueue(async (_chat, _agent, text, _platform, own, images) => {
    commands.push(buildPiPromptCommand(text, 'followUp', undefined, images)); own();
    if (commands.length === 1) await gate;
  });
  const platform = mockPlatform(undefined, false);
  const enqueue = (name: string, images: string[]) => queue.enqueue('vision', 'test', name, platform,
    () => released.push(name), () => dropped.push(name), images);
  enqueue('first', paths.slice(0, 30)); enqueue('second', paths.slice(30));
  t.mock.timers.tick(3000); await flushMicrotasks();
  assert.equal(commands[0].images?.length, 50);
  assert.match(commands[0].message, /^first\n\nsecond/); assert.match(commands[0].message, /10 photo\(s\) omitted/);
  enqueue('third', paths.slice(0, 30)); enqueue('fourth', paths.slice(30));
  finish(); for (let i = 0; i < 6; i++) await flushMicrotasks();
  assert.equal(commands[1].images?.length, 50);
  assert.match(commands[1].message, /third/); assert.match(commands[1].message, /fourth/);
  assert.match(commands[1].message, /10 photo\(s\) omitted/);
  assert.deepEqual(released, ['first', 'second', 'third', 'fourth']); assert.deepEqual(dropped, []);
  queue.clearAll();
});
