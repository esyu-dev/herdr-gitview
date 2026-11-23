import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

// Exercise the real view's loading path without the native diff's host APIs.
const source = (await readFile(new URL("../mods/gitview-diff/main.js", import.meta.url), "utf8"))
  .replace(/^import .*;\n/gm, "");
const elements = [];
const element = new Proxy({}, { get: (_, key) => (...args) => {
  elements.push([key, ...args]);
  return element;
} });
globalThis.__reviewLoadingHost = {
  View: class {}, props: () => ({ reviewLoading: true }),
  theme: () => ({ background: "black", muted: "gray" }),
  v_flex: () => element,
};
const { default: Diff } = await import(`data:text/javascript,${encodeURIComponent(
  'const { View, props, theme, v_flex } = globalThis.__reviewLoadingHost;\n' + source
)}`);

test("review loading renders no native diff or keyboard controls", () => {
  elements.length = 0;
  const view = new Diff();
  view.init({}, {});
  view.render({});
  assert.deepEqual(elements, [
    ["id", "gitview-review-loading"], ["size_full"],
    ["items_center"], ["justify_center"], ["bg", "black"], ["text_color", "gray"],
    ["child", "Starting Neovim review…"],
  ]);
});

const reviewSource = (await readFile(new URL("../mods/gitview/review.js", import.meta.url), "utf8"))
  .replace(/^import .*;\n/gm, "");
const world = { panes: [], runs: [] };
globalThis.__reviewFocusHost = {
  panes: () => world.panes,
  shared: () => ({ tab1: { terminal: "review-terminal" } }),
  run: (...args) => world.runs.push(args),
};
const { Reviews } = await import(`data:text/javascript,${encodeURIComponent(
  'const { panes, shared, run } = globalThis.__reviewFocusHost;\n' + reviewSource
)}`);

for (const [name, panes, expected] of [
  ["live pane", [{ tab: "tab1", terminal: "review-terminal" }], [["pane.focus", { terminal: "review-terminal" }]]],
  ["missing pane", [], []],
  ["pane in another tab", [{ tab: "tab2", terminal: "review-terminal" }], []],
]) {
  test(`review focus request respects ${name}`, () => {
    world.panes = panes;
    world.runs = [];
    const reviews = new Reviews({ tab: () => "tab1" });
    reviews.look = () => {};
    reviews.request("tab1", {}, true);
    assert.deepEqual(world.runs, expected);
  });
}
