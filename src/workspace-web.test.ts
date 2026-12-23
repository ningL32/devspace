import { isJsonString } from "./json-value.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import { request, type IncomingMessage } from "node:http";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { loadConfig } from "./config.js";
import { createServer } from "./server.js";
import { writeTestDevspaceConfig } from "./test-support/config.js";
import { WorkspaceActivityStore } from "./workspace-activity-store.js";
import { SqliteWorkspaceStore } from "./workspace-store.js";

const OWNER_TOKEN = "test-owner-token-that-is-long-enough";

interface RecentToolCallSummary {
  toolName: string;
  arguments: unknown;
  isError: boolean;
  startedAt: string;
  durationMs: number;
}

interface WorkspaceListResponse {
  workspaces: Array<{ turns: number; lastToolCall?: RecentToolCallSummary }>;
}

interface RecentWorkspaceToolCall {
  toolName: string;
  turnSequence: number;
  isError: boolean;
  result?: unknown;
  error?: unknown;
}

/** Body the panel sends to open a workspace; fields arrive as strings. */
interface CreateWorkspaceBody {
  path?: string;
  mode?: string;
}

test("workspace pages require an owner session", async (t) => {
  const { baseUrl, root } = await startServer(t);
  const sameOrigin = { Origin: baseUrl, "Sec-Fetch-Site": "same-origin" };

  const api = await fetch(`${baseUrl}/web/api/workspaces`);
  assert.equal(api.status, 401);
  assert.equal(api.headers.get("access-control-allow-origin"), null);
  const page = await fetch(`${baseUrl}/web/w/ws_web`, { redirect: "manual" });
  assert.equal(page.status, 303);
  assert.equal(page.headers.get("location"), "/web/login?next=%2Fweb%2Fw%2Fws_web");

  const wrong = await login(baseUrl, "not-the-owner-token", sameOrigin);
  assert.equal(wrong.status, 401);
  assert.equal(wrong.headers.get("set-cookie"), null);

  const crossSite = await login(baseUrl, OWNER_TOKEN, { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" });
  assert.equal(crossSite.status, 403);
  assert.equal(crossSite.headers.get("set-cookie"), null);

  const legacyCrossSite = await login(baseUrl, OWNER_TOKEN, { Origin: "https://evil.example" });
  assert.equal(legacyCrossSite.status, 403);

  const accepted = await login(baseUrl, OWNER_TOKEN, sameOrigin, "/web/w/ws_web");
  assert.equal(accepted.status, 303);
  assert.equal(accepted.headers.get("location"), "/web/w/ws_web");
  const cookie = accepted.headers.get("set-cookie") ?? "";
  assert.match(cookie, /^devspace_web_session=[\w-]+;/);
  assert.match(cookie, /Path=\/web/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  const session = cookie.split(";")[0]!;

  const listed = await fetch(`${baseUrl}/web/api/workspaces`, { headers: { Cookie: session } });
  assert.equal(listed.status, 200);
  assert.equal(listed.headers.get("cache-control"), "no-store");
  // SAFETY: The surrounding checks or construction already match this type.
  const body = await listed.json() as { workspaces: Array<{ workspaceId: string; root: string }> };
  assert.deepEqual(body.workspaces.map((workspace) => workspace.workspaceId), ["ws_web"]);
  assert.equal(body.workspaces[0]?.root, root);

  const forged = await fetch(`${baseUrl}/web/api/workspaces`, { headers: { Cookie: "devspace_web_session=forged" } });
  assert.equal(forged.status, 401);

  const logout = await fetch(`${baseUrl}/web/logout`, {
    method: "POST",
    headers: { ...sameOrigin, Cookie: session },
    redirect: "manual",
  });

  assert.equal(logout.status, 303);
  const afterLogout = await fetch(`${baseUrl}/web/api/workspaces`, { headers: { Cookie: session } });
  assert.equal(afterLogout.status, 401);
});

test("workspace pages reject hosts outside the allowed hosts", async (t) => {
  const { baseUrl } = await startServer(t);

  // fetch cannot override Host, so use a raw request like a DNS-rebinding page would send.
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    request(`${baseUrl}/web/login`, { headers: { Host: "attacker.example" } }, resolve).on("error", reject).end();
  });

  response.resume();
  assert.equal(response.statusCode, 403);
});

test("workspace pages expose recent tool activity", async (t) => {
  const { baseUrl } = await startServer(t, (stateDir) => {
    const activity = new WorkspaceActivityStore(stateDir);
    const first = activity.openTurn("ws_web", new Date("2026-01-01T00:00:00Z"));
    activity.recordToolCall({
      turnId: first.id,
      origin: "model",
      toolName: "exec_command",
      argumentsJson: JSON.stringify({ workspace_id: "ws_web", cmd: "pnpm test" }),
      resultJson: JSON.stringify({ text: "all green" }),
      isError: false,
      startedAt: "2026-01-01T00:01:00Z",
      completedAt: "2026-01-01T00:01:02Z",
      durationMs: 2000,
    });
    activity.closeTurn("ws_web", "review/one", new Date("2026-01-01T00:05:00Z"));
    const second = activity.openTurn("ws_web", new Date("2026-01-01T00:06:00Z"));
    activity.recordToolCall({
      turnId: second.id,
      origin: "model",
      toolName: "read",
      argumentsJson: JSON.stringify({ workspace_id: "ws_web", path: "README.md" }),
      resultJson: JSON.stringify({ text: "hello" }),
      isError: false,
      startedAt: "2026-01-01T00:07:00Z",
      completedAt: "2026-01-01T00:07:00Z",
      durationMs: 10,
    });
    activity.recordToolCall({
      turnId: second.id,
      origin: "model",
      toolName: "exec_command",
      argumentsJson: JSON.stringify({ workspace_id: "ws_web", cmd: "pnpm lint" }),
      errorJson: JSON.stringify({ name: "Error", message: "2 problems" }),
      isError: true,
      startedAt: "2026-01-01T00:08:00Z",
      completedAt: "2026-01-01T00:08:01Z",
      durationMs: 1000,
    });
    activity.close();
  });

  const session = await loginSession(baseUrl);

  const listed = await fetch(`${baseUrl}/web/api/workspaces`, { headers: { Cookie: session } });
  assert.equal(listed.status, 200);
  // SAFETY: The surrounding checks or construction already match this type.
  const list = await listed.json() as WorkspaceListResponse;
  assert.equal(list.workspaces.length, 1);
  assert.equal(list.workspaces[0]?.turns, 2);
  assert.deepEqual(list.workspaces[0]?.lastToolCall, {
    toolName: "exec_command",
    arguments: { workspace_id: "ws_web", cmd: "pnpm lint" },
    isError: true,
    startedAt: "2026-01-01T00:08:00Z",
    durationMs: 1000,
  });

  const detailed = await fetch(`${baseUrl}/web/api/workspaces/ws_web`, { headers: { Cookie: session } });
  assert.equal(detailed.status, 200);
  // SAFETY: The surrounding checks or construction already match this type.
  const detail = await detailed.json() as { recentToolCalls: RecentWorkspaceToolCall[] };
  assert.deepEqual(detail.recentToolCalls.map((call) => [call.toolName, call.turnSequence]), [
    ["exec_command", 2],
    ["read", 2],
    ["exec_command", 1],
  ]);
  assert.equal(detail.recentToolCalls[0]?.isError, true);
  assert.deepEqual(detail.recentToolCalls[0]?.error, { name: "Error", message: "2 problems" });
  assert.deepEqual(detail.recentToolCalls[1]?.result, { text: "hello" });
  assert.deepEqual(detail.recentToolCalls[2]?.result, { text: "all green" });
  assert.equal(detail.recentToolCalls[2]?.error, undefined);
  // List summaries stay compact even when the recorded call has payloads.
  const lastToolCall = list.workspaces[0]?.lastToolCall;
  assert.ok(lastToolCall);
  assert.ok(!("result" in lastToolCall));
  assert.ok(!("error" in lastToolCall));
});

test("the panel can open a workspace and reports disallowed paths", async (t) => {
  const { baseUrl, root } = await startServer(t);
  const outside = await mkdtemp(join(tmpdir(), "devspace-web-outside-"));
  t.after(async () => {
    await rm(outside, { recursive: true, force: true });
  });
  const target = join(root, "fresh-project");
  await mkdir(target);

  const post = (body: CreateWorkspaceBody, headers: Record<string, string>) => fetch(`${baseUrl}/web/api/workspaces`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

  const unauthenticated = await post({ path: target }, { Origin: baseUrl, "Sec-Fetch-Site": "same-origin" });
  assert.equal(unauthenticated.status, 401);

  const session = await loginSession(baseUrl);
  const sameOrigin = { Cookie: session, Origin: baseUrl, "Sec-Fetch-Site": "same-origin" };

  const crossSite = await post(
    { path: target },
    { Cookie: session, Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" },
  );

  assert.equal(crossSite.status, 403);

  const missingPath = await post({ mode: "checkout" }, sameOrigin);
  assert.equal(missingPath.status, 400);
  const blankPath = await post({ path: "   " }, sameOrigin);
  assert.equal(blankPath.status, 400);
  const unknownMode = await post({ path: target, mode: "clone" }, sameOrigin);
  assert.equal(unknownMode.status, 400);
  // SAFETY: The surrounding checks or construction already match this type.
  assert.equal(((await unknownMode.json()) as { error: string }).error, "Mode must be checkout or worktree.");

  const outsideRoot = await post({ path: outside }, sameOrigin);
  assert.equal(outsideRoot.status, 403);
  // SAFETY: The surrounding checks or construction already match this type.
  const denied = await outsideRoot.json() as { error: string };
  assert.match(denied.error, /^Path is outside allowed roots: /);

  const opened = await post({ path: target }, sameOrigin);
  assert.equal(opened.status, 201);

  // SAFETY: The surrounding checks or construction already match this type.
  const created = await opened.json() as {
    workspace: { workspaceId: string; root: string; mode: string };
    agentsFiles: string[];
    workspaceReused: boolean;
  };

  assert.match(created.workspace.workspaceId, /^ws_/);
  assert.equal(created.workspace.root, target);
  assert.equal(created.workspace.mode, "checkout");
  assert.equal(created.workspaceReused, false);
  // The fresh directory has no instruction file of its own; the list may name
  // the user's global agents file but never carries file contents.
  assert.ok(created.agentsFiles.every((file) => !file.startsWith(target)));

  const listed = await fetch(`${baseUrl}/web/api/workspaces`, { headers: { Cookie: session } });
  // SAFETY: The surrounding checks or construction already match this type.
  const list = await listed.json() as { workspaces: Array<{ workspaceId: string; root: string }> };
  assert.deepEqual(
    list.workspaces.map((workspace) => [workspace.workspaceId, workspace.root]).sort(),
    [["ws_web", root], [created.workspace.workspaceId, target]].sort(),
  );
});

async function startServer(
  t: TestContext,
  seedActivity?: (stateDir: string) => void,
): Promise<{ baseUrl: string; root: string }> {
  const root = await mkdtemp(join(tmpdir(), "devspace-web-test-"));
  const stateDir = join(root, "state");

  const config = loadConfig(writeTestDevspaceConfig(join(root, "config"), {
    storage: { stateDir },
    workspaces: { allowedRoots: [root] },
    logging: { level: "silent" },
  }));

  const workspaces = new SqliteWorkspaceStore(stateDir);
  workspaces.createSession({ id: "ws_web", root });
  workspaces.close();
  seedActivity?.(stateDir);

  const running = createServer(config);
  const listener = running.app.listen(0, "127.0.0.1");
  t.after(async () => {
    await running.close();
    listener.closeAllConnections();
    await new Promise<void>((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
    await rm(root, { recursive: true, force: true });
  });
  await once(listener, "listening");
  const address = listener.address();
  assert.ok(address && !isJsonString(address));

  return { baseUrl: `http://127.0.0.1:${address.port}`, root };
}

function login(
  baseUrl: string,
  ownerToken: string,
  headers: Record<string, string>,
  next = "/web/",
): Promise<Response> {
  return fetch(`${baseUrl}/web/login`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ owner_token: ownerToken, next }),
    redirect: "manual",
  });
}

async function loginSession(baseUrl: string): Promise<string> {
  const accepted = await login(baseUrl, OWNER_TOKEN, { Origin: baseUrl, "Sec-Fetch-Site": "same-origin" });

  assert.equal(accepted.status, 303);

  return (accepted.headers.get("set-cookie") ?? "").split(";")[0]!;
}
