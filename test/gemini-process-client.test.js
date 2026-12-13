const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const childProcess = require("node:child_process");

const spawnQueue = [];
const originalSpawn = childProcess.spawn;
childProcess.spawn = (...args) => {
  if (spawnQueue.length > 0) {
    return spawnQueue.shift()(...args);
  }
  return originalSpawn(...args);
};

const {
  GeminiProcessClient,
  GEMINI_FALLBACK_CHAIN,
  resolveGeminiModelAndEffort,
} = require("../src/adapters/runtime/gemini/process-client");

function createFakeChild() {
  const child = new EventEmitter();
  child.stdin = {
    writes: [],
    write(chunk) {
      this.writes.push(String(chunk));
      return true;
    },
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
  };
  return child;
}

test("GEMINI_FALLBACK_CHAIN prioritizes hydrogen models and excludes argon", () => {
  assert.deepEqual(
    GEMINI_FALLBACK_CHAIN.map((item) => item.model),
    [
      "gemini-4-hydrogen-medium",
      "gemini-4-hydrogen-low",
      "gemini-4-neon-low",
      "claude-sonnet-5-5-medium",
      "claude-sonnet-5-5-low",
      "gemini-4-carbon-low",
    ],
  );
  assert.deepEqual(resolveGeminiModelAndEffort("gemini-4-argon-low", "low"), {
    model: "gemini-4-hydrogen-low",
    effort: "low",
  });
});

test("GeminiProcessClient recovers automatically when child exits with code 3 during a user turn", async () => {
  const firstChild = createFakeChild();
  const secondChild = createFakeChild();
  const spawnedArgs = [];
  spawnQueue.push(
    (_cmd, args) => {
      spawnedArgs.push(args);
      return firstChild;
    },
    (_cmd, args) => {
      spawnedArgs.push(args);
      return secondChild;
    },
  );

  const client = new GeminiProcessClient({
    command: "agy",
    cwd: process.cwd(),
    env: process.env,
    model: "gemini-4-hydrogen-medium",
    effort: "medium",
  });

  const events = [];
  client.onMessage((evt) => events.push(evt));

  await client.connect("");
  client.pendingTurnId = "turn-code3";
  client.lastUserText = "hello";
  client.isSystemTurn = false;

  firstChild.stderr.emit("data", "AGY_ERROR: transient crash\n");
  firstChild.emit("close", 3);

  await new Promise((resolve) => setTimeout(resolve, 20));

  secondChild.stdout.emit("data", JSON.stringify({
    event: "init",
    conversation_id: "11111111-1111-4111-8111-111111111111",
  }) + "\n");
  secondChild.stdout.emit("data", JSON.stringify({
    event: "result",
    result: {
      conversation_id: "11111111-1111-4111-8111-111111111111",
      status: "SUCCESS",
      response: "recovered on gemini-4-hydrogen-low",
    },
  }) + "\n");

  const completed = events.find((e) => e.type === "turn.completed");
  const failed = events.find((e) => e.type === "turn.failed");
  assert.equal(failed, undefined);
  assert.ok(completed);
  assert.equal(completed.turnId, "turn-code3");
  assert.equal(completed.text, "recovered on gemini-4-hydrogen-low");
  assert.equal(spawnedArgs.length, 2);
  assert.ok(spawnedArgs[1].includes("gemini-4-hydrogen-low"));

  client.terminateHungChild();
});
