import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  loadWatcherConfig,
  registerWatcherTools,
  WatcherLedger,
} from "./watcher-tools.js";
import { unsafeNarrow } from "./unsafe-narrow.js";
import type { JsonObject, WireInput } from "./json-value.js";
import type { LoggingConfig } from "./logger.js";

function silentLogging(): LoggingConfig {
  return {
    level: "silent",
    format: "json",
    requests: false,
    assets: false,
    toolCalls: false,
    shellCommands: false,
    trustProxy: false,
  };
}

function watcherDefaults(stateDir: string) {
  return { stateDir, logging: silentLogging() };
}

test("loadWatcherConfig defaults to disabled with empty gitea base", () => {
  const config = loadWatcherConfig({}, watcherDefaults("/tmp/state"));

  assert.equal(config.enabled, false);
  assert.equal(config.giteaBase, "");
  assert.deepEqual(config.repos, []);
  assert.equal(config.intervalMs, 60_000);
  assert.equal(config.dbPath, path.join("/tmp/state", "watcher.db"));
});

test("loadWatcherConfig parses env overrides", () => {
  const config = loadWatcherConfig({
    DEVSPACE_WATCH_ENABLED: "1",
    DEVSPACE_WATCH_GITEA_BASE: "https://gitea.example.com/",
    DEVSPACE_WATCH_REPOS: " owner/app , other/lib ,, ",
    DEVSPACE_WATCH_INTERVAL_MS: "30000",
    DEVSPACE_WATCH_DB: "/tmp/watch.db",
  }, watcherDefaults("/tmp/state"));

  assert.equal(config.enabled, true);
  assert.equal(config.giteaBase, "https://gitea.example.com");
  assert.deepEqual(config.repos, ["owner/app", "other/lib"]);
  assert.equal(config.intervalMs, 30_000);
  assert.equal(config.dbPath, "/tmp/watch.db");
});

test("loadWatcherConfig accepts truthy flags and clamps short intervals", () => {
  for (const flag of ["true", "YES", "on"]) {
    assert.equal(loadWatcherConfig({ DEVSPACE_WATCH_ENABLED: flag }, watcherDefaults("/s")).enabled, true);
  }

  assert.equal(
    loadWatcherConfig({ DEVSPACE_WATCH_ENABLED: "0" }, watcherDefaults("/s")).enabled,
    false,
  );

  assert.equal(
    loadWatcherConfig({ DEVSPACE_WATCH_INTERVAL_MS: "100" }, watcherDefaults("/s")).intervalMs,
    60_000,
  );

  assert.equal(
    loadWatcherConfig({ DEVSPACE_WATCH_INTERVAL_MS: "not-a-number" }, watcherDefaults("/s")).intervalMs,
    60_000,
  );
});

test("WatcherLedger stores seen state and emits each event once", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "devspace-watcher-test-"));

  const ledger = new WatcherLedger(path.join(dir, "watcher.db"));

  try {
    const pull = {
      number: 7,
      title: "Add feature",
      state: "open",
      head: { sha: "abc123def456" },
    };

    assert.equal(ledger.seenHead("owner/app", 7), null);

    ledger.markSeen("owner/app", pull);

    // node:sqlite rows have a null prototype; spread to compare as plain objects.
    assert.deepEqual({ ...ledger.seenHead("owner/app", 7) }, {
      head_sha: "abc123def456",
      state: "open",
    });

    ledger.recordEvent("owner/app", "pr_opened", pull);

    const first = ledger.listEvents(null, false, 50);

    assert.equal(first.length, 1);
    assert.equal(first[0]?.kind, "pr_opened");
    assert.equal(first[0]?.repo, "owner/app");

    // Unprocessed events are marked processed on read, so the next drain is empty.
    assert.equal(ledger.listEvents(null, false, 50).length, 0);

    // History stays queryable when explicitly requested.
    assert.equal(ledger.listEvents(null, true, 50).length, 1);
    assert.equal(ledger.listEvents("owner/app", true, 50).length, 1);
    assert.equal(ledger.listEvents("other/repo", true, 50).length, 0);

    // markSeen upserts on the same PR.
    ledger.markSeen("owner/app", { ...pull, state: "closed", head: { sha: "def456abc123" } });

    assert.deepEqual({ ...ledger.seenHead("owner/app", 7) }, {
      head_sha: "def456abc123",
      state: "closed",
    });
  } finally {
    ledger.close();
  }
});

type WatcherToolCallback = (input: never) => Promise<WireInput>;

function registerOntoStub(config: Parameters<typeof registerWatcherTools>[1], toolMeta: JsonObject = { _meta: {} }) {
  const registered = new Map<string, { descriptor: JsonObject; callback: WatcherToolCallback }>();

  const server = {
    registerTool(
      name: string,
      descriptor: JsonObject,
      callback: WatcherToolCallback,
    ) {
      registered.set(name, { descriptor, callback });

      return {};
    },
  };

  // SAFETY: The stub only captures registrations; the watcher never needs the
  // full McpServer surface for that.
  registerWatcherTools(server as never, config, unsafeStub(), unsafeStub(), toolMeta as never);

  return registered;
}

function unsafeStub(): never {
  // SAFETY: watcher tool handlers are not invoked by the registration stub.
  return unsafeNarrow<never>({});
}

function expectedToolNames(): string[] {
  return [
    "list_pull_requests",
    "get_pr_diff",
    "get_events",
    "get_pr_comments",
    "create_pr",
    "submit_review",
    "merge_pull_request",
    "list_workspaces",
    "write",
    "edit",
    "bash",
  ];
}

test("registerWatcherTools registers PR lifecycle tools with snake_case schemas", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "devspace-watcher-test-"));

  const config = loadWatcherConfig({
    DEVSPACE_WATCH_ENABLED: "1",
    DEVSPACE_WATCH_GITEA_BASE: "https://gitea.example.com",
    DEVSPACE_WATCH_REPOS: "owner/app",
  }, watcherDefaults(dir));

  const toolMeta = { _meta: { ui: { resourceUri: "ui://devspace/workspace-app.html", visibility: ["model"] } } };

  const registered = registerOntoStub(config, toolMeta);

  assert.deepEqual([...registered.keys()], expectedToolNames());

  const listPr = registered.get("list_pull_requests")?.descriptor;

  assert.ok(listPr);

  // registerAppTool adds the spec's flattened "ui/resourceUri" key next to ui.
  assert.deepEqual(listPr._meta, {
    ui: { resourceUri: "ui://devspace/workspace-app.html", visibility: ["model"] },
    "ui/resourceUri": "ui://devspace/workspace-app.html",
  });

  // SAFETY: The descriptor input schema is the zod shape built in
  // registerWatcherTools for this tool.
  assert.deepEqual(Object.keys(unsafeNarrow<object>(listPr.inputSchema)), ["repo", "state"]);

  // SAFETY: The readOnly annotation is set by the watcher registration.
  assert.equal(unsafeNarrow<{ readOnlyHint?: boolean }>(listPr.annotations).readOnlyHint, true);

  const write = registered.get("write")?.descriptor;

  assert.ok(write);

  // SAFETY: Same zod-shape contract as above, for the write alias.
  assert.deepEqual(Object.keys(unsafeNarrow<object>(write.inputSchema)), ["workspace_id", "path", "content"]);

  // SAFETY: The write alias reuses the edit annotations.
  assert.equal(unsafeNarrow<{ readOnlyHint?: boolean }>(write.annotations).readOnlyHint, false);

  const merge = registered.get("merge_pull_request")?.descriptor;

  assert.ok(merge);

  // SAFETY: Same zod-shape contract as above, for the merge tool.
  assert.deepEqual(
    Object.keys(unsafeNarrow<object>(merge.inputSchema)),
    ["repo", "index", "do", "merge_message", "delete_branch", "identity", "confirm"],
  );

  const createPr = registered.get("create_pr")?.descriptor;

  assert.ok(createPr);

  // SAFETY: Same zod-shape contract as above, for the create tool.
  assert.deepEqual(
    Object.keys(unsafeNarrow<object>(createPr.inputSchema)),
    ["repo", "title", "head", "base", "body", "confirm"],
  );
});

test("watcher tools explain missing configuration instead of calling Gitea", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "devspace-watcher-test-"));

  const config = loadWatcherConfig({
    DEVSPACE_WATCH_ENABLED: "1",
    DEVSPACE_WATCH_REPOS: "owner/app",
  }, watcherDefaults(dir));

  const registered = registerOntoStub(config);

  const invocation = registered.get("list_pull_requests")?.callback;

  assert.ok(invocation);

  // SAFETY: list_pull_requests returns a single text block; the handler's
  // guidance branch fires because DEVSPACE_WATCH_GITEA_BASE is unset.
  const result = unsafeNarrow<{ content: Array<{ type: string; text: string }> }>(
    await invocation({ repo: "owner/app" } as never),
  );

  assert.equal(result.content[0]?.type, "text");
  assert.match(result.content[0]?.text ?? "", /DEVSPACE_WATCH_GITEA_BASE/);
});
