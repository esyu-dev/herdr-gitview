import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const source = (await readFile(new URL("../mods/gitview/review.js", import.meta.url), "utf8"))
  .replace(/^import .*;\n/gm, "");
let moduleId = 0;
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

async function harness() {
  const world = { panes: [{ tab: "tab1", pane: "loading-1", mod: "gitview-diff" }],
    shared: {}, tasks: [], splits: [], killed: [], runs: [], errors: [], files: new Map(), opens: 0 };
  let nextSplit = deferred();
  const host = {
    appHome: () => "/review-test",
    focused: () => ({ tab: "tab1" }),
    panes: () => world.panes,
    shared: key => world.shared[key],
    setShared: (key, value) => { world.shared[key] = value; },
    terminals: () => world.panes.filter(p => p.terminal).map(p => ({ address: p.terminal, state: "live" })),
    theme: () => ({ background: "black" }),
    message: error => error.message,
    viewIn: () => null, liveView: v => v, notesOf: () => [],
    diffPane: tab => world.panes.find(p => p.tab === tab && (p.mod === "gitview-diff" ||
      p.terminal && p.terminal === world.shared["gitview.reviewSessions"]?.[tab]?.terminal)),
    readTextFile: async path => world.files.get(path) ?? "",
    writeTextFile: async (path, text) => { world.files.set(path, text); },
    fs: { mkdir: async () => {}, unlink: async path => { world.files.delete(path); } },
    exec: async (command, args) => {
      if (command === "node") return { code: 0, stdout: JSON.stringify([{ id: args[2], weight: 1 }]) };
      if (command === "hc") {
        world.killed.push(args[1]);
        world.panes = world.panes.filter(p => p.terminal !== args[1]);
      }
      return { code: 0, stdout: "" };
    },
    run: (command, args) => {
      world.runs.push([command, args]);
      if (command === "pane.close") world.panes = world.panes.filter(p => p.pane !== args.pane);
    },
    appCli: async args => {
      if (args[1] !== "pane.split") throw new Error("Review replacement must not await a CLI close");
      const reply = deferred();
      const split = { reply, target: JSON.parse(args[2]).pane };
      world.splits.push(split);
      nextSplit.resolve(split);
      nextSplit = deferred();
      return reply.promise;
    },
  };
  globalThis.__reviewLifecycleHost = host;
  const { Reviews } = await import(`data:text/javascript,${encodeURIComponent(
    `const { ${Object.keys(host).join(", ")} } = globalThis.__reviewLifecycleHost;\n${source}`
  )}#${++moduleId}`);
  const cx = { sleep: async () => {}, spawn(work) {
    world.tasks.push({ name: "cleanup", promise: work(cx) });
  } };
  const owner = { tab: () => "tab1", place: { shown: () => true }, focusList() {},
    flash: { set: text => world.errors.push(text) },
    openOnShow() { world.opens++; },
    loads: { forget() {}, run(_cx, name, work) {
      const promise = work(cx).catch(error => { world.errors.push(error.message); });
      world.tasks.push({ name, promise });
    } },
  };
  const reviews = new Reviews(owner);
  return { world, reviews, cx,
    splitStarted: () => nextSplit.promise,
    finish(split, terminal) {
      world.panes.push({ tab: "tab1", pane: `pane-${terminal}`, terminal });
      split.reply.resolve({ pane: `pane-${terminal}`, terminal });
    },
  };
}

test("startup replaces the loading slot without awaiting its removal", async () => {
  const h = await harness();
  const started = h.splitStarted();
  h.reviews.look(h.cx);
  const split = await started;
  h.finish(split, "review-1");
  await h.world.tasks[0].promise;
  assert.deepEqual({ terminal: h.world.shared["gitview.reviewSessions"]?.tab1?.terminal,
    panes: h.world.panes.map(p => p.pane), errors: h.world.errors }, {
    terminal: "review-1", panes: ["pane-review-1"], errors: [],
  });
});

test("late startup after close cannot overwrite or close a reopened review", async () => {
  const h = await harness();
  const firstStarted = h.splitStarted();
  h.reviews.look(h.cx);
  const first = await firstStarted;
  const firstTask = h.world.tasks[0].promise;
  h.reviews.stop("tab1", h.cx);
  h.world.panes = [{ tab: "tab1", pane: "loading-2", mod: "gitview-diff" }];
  const secondStarted = h.splitStarted();
  h.reviews.look(h.cx);
  const second = await secondStarted;
  const secondTask = h.world.tasks.at(-1).promise;
  h.finish(second, "new-review");
  await secondTask;
  h.finish(first, "old-review");
  await firstTask;
  await Promise.all(h.world.tasks.map(t => t.promise));
  assert.deepEqual({ terminal: h.world.shared["gitview.reviewSessions"]?.tab1?.terminal,
    killed: h.world.killed, panes: h.world.panes.map(p => p.pane), errors: h.world.errors }, {
    terminal: "new-review", killed: ["old-review"], panes: ["pane-new-review"], errors: [],
  });
});

test("old startup completion cannot unlock a still-starting replacement", async () => {
  const h = await harness();
  const firstStarted = h.splitStarted();
  h.reviews.look(h.cx);
  const first = await firstStarted;
  const firstTask = h.world.tasks[0].promise;
  h.reviews.stop("tab1", h.cx);
  h.world.panes = [{ tab: "tab1", pane: "loading-2", mod: "gitview-diff" }];
  const secondStarted = h.splitStarted();
  h.reviews.look(h.cx);
  const second = await secondStarted;
  const secondTask = h.world.tasks.at(-1).promise;
  h.finish(first, "old-review");
  await firstTask;
  h.reviews.look(h.cx);
  h.finish(second, "new-review");
  await secondTask;
  assert.equal(h.world.splits.length, 2);
});

test("lost startup recovery releases its lock and ignores the obsolete completion", async () => {
  const h = await harness();
  const firstStarted = h.splitStarted();
  h.reviews.look(h.cx);
  const first = await firstStarted;
  const firstTask = h.world.tasks[0];
  h.reviews.recover(h.cx, [firstTask.name]);
  const secondStarted = h.splitStarted();
  h.reviews.look(h.cx);
  const second = await secondStarted;
  const secondTask = h.world.tasks.at(-1).promise;
  h.finish(second, "recovered-review");
  await secondTask;
  h.finish(first, "lost-review");
  await firstTask.promise;
  assert.deepEqual({ opens: h.world.opens, terminal: h.world.shared["gitview.reviewSessions"]?.tab1?.terminal,
    killed: h.world.killed }, { opens: 1, terminal: "recovered-review", killed: ["lost-review"] });
});

test("a delayed lost-operation report cannot cancel the replacement startup", async () => {
  const h = await harness();
  const firstStarted = h.splitStarted();
  h.reviews.look(h.cx);
  const first = await firstStarted;
  const firstTask = h.world.tasks[0];
  h.reviews.stop("tab1", h.cx);
  h.world.panes = [{ tab: "tab1", pane: "loading-2", mod: "gitview-diff" }];
  const secondStarted = h.splitStarted();
  h.reviews.look(h.cx);
  const second = await secondStarted;
  const secondTask = h.world.tasks.at(-1).promise;
  h.reviews.recover(h.cx, [firstTask.name]);
  h.finish(second, "new-review");
  await secondTask;
  h.finish(first, "old-review");
  await firstTask.promise;
  assert.deepEqual({ opens: h.world.opens, terminal: h.world.shared["gitview.reviewSessions"]?.tab1?.terminal },
    { opens: 0, terminal: "new-review" });
});

test("startup failures can retry instead of retaining a completed-request marker", async () => {
  const h = await harness();
  for (let i = 0; i < 2; i++) {
    const started = h.splitStarted();
    h.reviews.look(h.cx);
    const split = await started;
    split.reply.resolve({ error: "split failed" });
    await h.world.tasks.at(-1).promise;
  }
  const started = h.splitStarted();
  h.reviews.look(h.cx);
  const split = await started;
  h.finish(split, "retried-review");
  await h.world.tasks.at(-1).promise;
  assert.deepEqual({ splits: h.world.splits.length,
    terminal: h.world.shared["gitview.reviewSessions"]?.tab1?.terminal },
    { splits: 3, terminal: "retried-review" });
});
