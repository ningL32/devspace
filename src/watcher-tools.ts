// Git watcher: Gitea PR monitoring tools + event ledger (node:sqlite) + polling loop.
// Enabled via env: DEVSPACE_WATCH_ENABLED=1
//   DEVSPACE_WATCH_GITEA_BASE   (default https://gitea.hysum.com.cn)
//   DEVSPACE_WATCH_REPOS        (comma-separated "owner/name", e.g. "ai-team/erp-service")
//   DEVSPACE_WATCH_INTERVAL_MS  (default 60000)
//   DEVSPACE_WATCH_DB           (default ~/.devspace/watcher.db)
//   DEVSPACE_WATCH_TOKEN_FILE   (file containing a Gitea access token; preferred auth)
// Credentials: read on demand from `git credential fill` for the Gitea host; values are
// held in memory only and never logged.
import * as z from "zod/v4";
import { spawnSync } from "node:child_process";
// @ts-ignore node:sqlite ships without bundled types in some toolchains
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { writeFileTool, editFileTool } from "./pi-tools.js";
import type { WorkspaceRegistry } from "./workspaces.js";
import type { ProcessSessionManager } from "./process-sessions.js";
const WATCHER_TOOL_META = {
  _meta: {
    ui: {
      resourceUri: "ui://devspace/workspace-app.html",
      visibility: ["model"],
    },
  },
};

type WatcherTarget = Parameters<typeof registerAppTool>[0];

export type WatcherConfig = {
  enabled: boolean;
  giteaBase: string;
  repos: string[];
  intervalMs: number;
  dbPath: string;
};

export type GiteaPull = {
  number: number;
  title: string;
  state: string;
  head_ref?: string;
  head_sha?: string;
  base_ref?: string;
  user?: string;
  updated_at?: string;
  created_at?: string;
};

export function loadWatcherConfig(env: NodeJS.ProcessEnv = process.env): WatcherConfig {
  const flag = (env.DEVSPACE_WATCH_ENABLED ?? "").toLowerCase();
  const enabled = flag === "1" || flag === "true" || flag === "yes" || flag === "on";
  const repos = (env.DEVSPACE_WATCH_REPOS ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const intervalRaw = Number(env.DEVSPACE_WATCH_INTERVAL_MS ?? 60_000);
  const intervalMs = Number.isFinite(intervalRaw) && intervalRaw >= 10_000 ? intervalRaw : 60_000;
  return {
    enabled,
    giteaBase: (env.DEVSPACE_WATCH_GITEA_BASE ?? "https://gitea.hysum.com.cn").replace(/\/+$/u, ""),
    repos,
    intervalMs,
    dbPath: env.DEVSPACE_WATCH_DB ?? path.join(os.homedir(), ".devspace", "watcher.db"),
  };
}

type Credential = { username: string; password: string };
const credentialCache = new Map<string, Credential | null>();

function credentialFor(baseUrl: string): Credential | null {
  const cached = credentialCache.get(baseUrl);
  if (cached !== undefined) return cached;
  let resolved: Credential | null = null;
  try {
    const host = new URL(baseUrl).host;
    const result = spawnSync(
      "git",
      ["credential", "fill"],
      { input: `protocol=https\nhost=${host}\n\n`, encoding: "utf8", timeout: 15_000, windowsHide: true },
    );
    if (result.status === 0 && result.stdout) {
      const fields: Record<string, string> = {};
      for (const line of result.stdout.split("\n")) {
        const eq = line.indexOf("=");
        if (eq > 0) fields[line.slice(0, eq)] = line.slice(eq + 1);
      }
      if (fields.username && fields.password) {
        resolved = { username: fields.username, password: fields.password };
      }
    }
  } catch {
    resolved = null;
  }
  credentialCache.set(baseUrl, resolved);
  return resolved;
}

function tokenFromFile(envValue: string | undefined): string | undefined {
  if (!envValue) return undefined;
  try {
    const token = readFileSync(envValue, "utf8").trim();
    return token || undefined;
  } catch {
    return undefined;
  }
}

// Two Gitea identities: "developer" (queries + PR creation) and "review"
// (Kaelo, architecture reviews/approvals). Review identity must never fall
// back to the developer token - fail loudly instead.
function authHeaders(baseUrl: string, kind: "developer" | "review" = "developer"): Record<string, string> {
  const token =
    kind === "review"
      ? tokenFromFile(process.env.DEVSPACE_WATCH_REVIEW_TOKEN_FILE)
      : tokenFromFile(process.env.DEVSPACE_WATCH_TOKEN_FILE);
  if (token) return { Authorization: `token ${token}` };
  if (kind === "review") {
    throw new Error(
      "Review identity is not configured: set DEVSPACE_WATCH_REVIEW_TOKEN_FILE to a Kaelo-scoped Gitea token file.",
    );
  }
  const cred = credentialFor(baseUrl);
  if (!cred) return {};
  const basic = Buffer.from(`${cred.username}:${cred.password}`).toString("base64");
  return { Authorization: `Basic ${basic}` };
}

async function giteaJson<T>(baseUrl: string, apiPath: string, kind: "developer" | "review" = "developer"): Promise<T> {
  const response = await fetch(`${baseUrl}/api/v1${apiPath}`, {
    headers: { Accept: "application/json", ...authHeaders(baseUrl, kind) },
  });
  if (!response.ok) throw new Error(`Gitea API ${apiPath} failed: HTTP ${response.status}`);
  return (await response.json()) as T;
}

async function giteaWrite<T>(baseUrl: string, apiPath: string, payload: unknown, kind: "developer" | "review" = "developer"): Promise<T> {
  const response = await fetch(`${baseUrl}/api/v1${apiPath}`, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json", ...authHeaders(baseUrl, kind) },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 300);
    throw new Error(`Gitea API ${apiPath} failed: HTTP ${response.status}${detail ? ` — ${detail}` : ""}`);
  }
  return (await response.json()) as T;
}

async function giteaDiff(baseUrl: string, apiPath: string, kind: "developer" | "review" = "developer"): Promise<string> {
  const response = await fetch(`${baseUrl}/api/v1${apiPath}`, {
    headers: { Accept: "text/plain", ...authHeaders(baseUrl, kind) },
  });
  if (!response.ok) throw new Error(`Gitea API ${apiPath} failed: HTTP ${response.status}`);
  const text = await response.text();
  const cap = 120_000;
  return text.length > cap ? `${text.slice(0, cap)}\n...[truncated ${text.length - cap} chars]` : text;
}

function parsePull(raw: unknown): GiteaPull {
  const p = (raw ?? {}) as Record<string, unknown>;
  const head = (p.head ?? {}) as Record<string, unknown>;
  const base = (p.base ?? {}) as Record<string, unknown>;
  const user = (p.user ?? {}) as Record<string, unknown>;
  return {
    number: Number(p.number ?? 0),
    title: String(p.title ?? ""),
    state: String(p.state ?? "unknown"),
    head_ref: head.ref === undefined ? undefined : String(head.ref),
    head_sha: head.sha === undefined ? undefined : String(head.sha),
    base_ref: base.ref === undefined ? undefined : String(base.ref),
    user: user.login === undefined ? undefined : String(user.login),
    updated_at: p.updated_at === undefined ? undefined : String(p.updated_at),
    created_at: p.created_at === undefined ? undefined : String(p.created_at),
  };
}

export class WatcherLedger {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS pr_seen (
        repo TEXT NOT NULL,
        pr_index INTEGER NOT NULL,
        head_sha TEXT NOT NULL,
        state TEXT NOT NULL,
        last_seen TEXT NOT NULL,
        PRIMARY KEY (repo, pr_index)
      );
      CREATE TABLE IF NOT EXISTS pr_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        repo TEXT NOT NULL,
        kind TEXT NOT NULL,
        pr_index INTEGER NOT NULL,
        title TEXT NOT NULL,
        head_sha TEXT,
        processed INTEGER NOT NULL DEFAULT 0
      );
    `);
  }

  recordEvent(repo: string, kind: string, pr: GiteaPull): void {
    this.db.prepare(
      "INSERT INTO pr_events (ts, repo, kind, pr_index, title, head_sha) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(
      new Date().toISOString(),
      repo,
      kind,
      pr.number,
      pr.title,
      pr.head_sha ?? null,
    );
  }

  markSeen(repo: string, pr: GiteaPull): void {
    this.db.prepare(
      `INSERT INTO pr_seen (repo, pr_index, head_sha, state, last_seen) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (repo, pr_index) DO UPDATE SET head_sha = excluded.head_sha, state = excluded.state, last_seen = excluded.last_seen`,
    ).run(repo, pr.number, pr.head_sha ?? "", pr.state, new Date().toISOString());
  }

  seenHead(repo: string, prIndex: number): { head_sha: string; state: string } | null {
    const row = this.db.prepare(
      "SELECT head_sha, state FROM pr_seen WHERE repo = ? AND pr_index = ?",
    ).get(repo, prIndex) as { head_sha: string; state: string } | undefined;
    return row ?? null;
  }

  listEvents(repo: string | null, includeProcessed: boolean, limit: number): Array<Record<string, unknown>> {
    const where = repo
      ? (includeProcessed ? "WHERE repo = ?" : "WHERE repo = ? AND processed = 0")
      : (includeProcessed ? "" : "WHERE processed = 0");
    const params: Array<string | number> = repo ? [repo, limit] : [limit];
    const rows = this.db.prepare(
      `SELECT id, ts, repo, kind, pr_index, title, head_sha FROM pr_events ${where} ORDER BY id DESC LIMIT ?`,
    ).all(...params) as Array<Record<string, unknown>>;
    if (!includeProcessed) {
      this.db.prepare("UPDATE pr_events SET processed = 1 WHERE processed = 0").run();
    }
    return rows;
  }
}

function textResult(text: string): { content: Array<{ type: "text"; text: string }> } {
  return { content: [{ type: "text", text }] };
}

export function registerWatcherTools(
  target: WatcherTarget,
  cfg: WatcherConfig,
  workspaces: WorkspaceRegistry,
  processSessions: ProcessSessionManager,
): void {
  const ledger = new WatcherLedger(cfg.dbPath);
  const defaultRepo = cfg.repos[0];
  const repoField = z
    .string()
    .optional()
    .describe(`Gitea repo as "owner/name". Defaults to ${defaultRepo ?? "(no default configured)"}.`);

  registerAppTool(
    target,
    "list_pull_requests",
    {
      ...WATCHER_TOOL_META,
      title: "List pull requests",
      description:
        "List pull requests on the watched Gitea repo, live from the Gitea API. Use this to check which PRs are open and their current head SHAs.",
      inputSchema: {
        repo: repoField,
        state: z.enum(["open", "closed", "all"]).optional().describe("PR state filter. Defaults to open."),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ repo, state }: { repo?: string; state?: "open" | "closed" | "all" }) => {
      const repoName = repo ?? defaultRepo;
      if (!repoName) return textResult("No repo given and no DEVSPACE_WATCH_REPOS default configured.");
      const pulls = await giteaJson<unknown[]>(cfg.giteaBase, `/repos/${repoName}/pulls?state=${state ?? "open"}&limit=50`);
      const rows = pulls.map((p) => parsePull(p));
      const summary = rows
        .map((p) => `#${p.number} [${p.state}] ${p.title}\n    head=${p.head_sha?.slice(0, 12) ?? "?"} base=${p.base_ref ?? "?"} by=${p.user ?? "?"} updated=${p.updated_at ?? "?"}`)
        .join("\n");
      return textResult(rows.length === 0 ? "No pull requests." : `${rows.length} pull request(s):\n${summary}`);
    },
  );

  registerAppTool(
    target,
    "get_pr_diff",
    {
      ...WATCHER_TOOL_META,
      title: "Get pull request diff",
      description:
        "Fetch the full code diff of a pull request from the Gitea API. Use list_pull_requests first to find PR numbers.",
      inputSchema: {
        repo: repoField,
        index: z.number().int().positive().describe("PR number (the pull request index on Gitea)."),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ repo, index }: { repo?: string; index: number }) => {
      const repoName = repo ?? defaultRepo;
      if (!repoName) return textResult("No repo given and no DEVSPACE_WATCH_REPOS default configured.");
      const diff = await giteaDiff(cfg.giteaBase, `/repos/${repoName}/pulls/${index}.diff`);
      return textResult(diff || "(empty diff)");
    },
  );

  registerAppTool(
    target,
    "get_events",
    {
      ...WATCHER_TOOL_META,
      title: "Get watcher events",
      description:
        "Read PR events recorded by the Git watcher poller (new PRs, PR updates, state changes). Returned unprocessed events are marked processed, so the next call only returns newer events. Pass include_processed=true to re-read history.",
      inputSchema: {
        repo: repoField,
        include_processed: z.boolean().optional().describe("Include already-processed events. Defaults to false."),
        limit: z.number().int().positive().max(200).optional().describe("Max events to return. Defaults to 50."),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ repo, include_processed, limit }: { repo?: string; include_processed?: boolean; limit?: number }) => {
      const repoName = repo ?? null;
      const rows = ledger.listEvents(repoName, include_processed === true, limit ?? 50);
      if (rows.length === 0) return textResult("No watcher events.");
      const lines = rows.map((r) => `#${String(r.id)} ${String(r.ts)} ${String(r.repo)} ${String(r.kind)} PR#${String(r.pr_index)} "${String(r.title)}" head=${String(r.head_sha ?? "?").slice(0, 12)}`);
      return textResult(`${rows.length} event(s):\n${lines.join("\n")}`);
    },
  );

  registerAppTool(
    target,
    "get_pr_comments",
    {
      ...WATCHER_TOOL_META,
      title: "Get pull request comments",
      description:
        "Read the discussion thread of a pull request from the Gitea API: regular comments (the PR conversation) and formal reviews (approve/request-changes verdicts). Use list_pull_requests first to find PR numbers.",
      inputSchema: {
        repo: repoField,
        index: z.number().int().positive().describe("PR number."),
        include_reviews: z.boolean().optional().describe("Include formal reviews alongside comments. Defaults to true."),
        limit: z.number().int().positive().max(200).optional().describe("Max items per source. Defaults to 50."),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ repo, index, include_reviews, limit }: { repo?: string; index: number; include_processed?: boolean; include_reviews?: boolean; limit?: number }) => {
      const repoName = repo ?? defaultRepo;
      if (!repoName) return textResult("No repo given and no DEVSPACE_WATCH_REPOS default configured.");
      const lim = limit ?? 50;
      const comments = await giteaJson<unknown[]>(cfg.giteaBase, `/repos/${repoName}/issues/${index}/comments?limit=${lim}`);
      let reviews: unknown[] = [];
      if (include_reviews !== false) {
        reviews = await giteaJson<unknown[]>(cfg.giteaBase, `/repos/${repoName}/pulls/${index}/reviews?limit=${lim}`);
      }
      type Item = { at: string; kind: string; who: string; state: string; body: string };
      const items: Item[] = [];
      for (const raw of comments ?? []) {
        const c = (raw ?? {}) as Record<string, unknown>;
        const u = (c.user ?? {}) as Record<string, unknown>;
        items.push({
          at: String(c.created_at ?? ""),
          kind: "comment",
          who: String(u.login ?? "?"),
          state: "",
          body: String(c.body ?? ""),
        });
      }
      for (const raw of reviews ?? []) {
        const r = (raw ?? {}) as Record<string, unknown>;
        const u = (r.user ?? {}) as Record<string, unknown>;
        items.push({
          at: String(r.submitted_at ?? r.created_at ?? ""),
          kind: "review",
          who: String(u.login ?? "?"),
          state: String(r.state ?? ""),
          body: String(r.body ?? ""),
        });
      }
      items.sort((a, b) => a.at.localeCompare(b.at));
      if (items.length === 0) return textResult(`PR#${index} has no comments or reviews.`);
      const cap = 600;
      const lines = items.map((it) => {
        const body = it.body.length > cap ? `${it.body.slice(0, cap)}...[truncated]` : it.body;
        const stateTag = it.state ? ` [${it.state}]` : "";
        return `[${it.at}] ${it.kind}${stateTag} @${it.who}:
${body}`;
      });
      return textResult(`${items.length} item(s):\n\n${lines.join("\n\n")}`);
    },
  );

  registerAppTool(
    target,
    "create_pr",
    {
      ...WATCHER_TOOL_META,
      title: "Create pull request",
      description:
        "Create a pull request on the watched Gitea repo. Requires the Gitea token to have write scope. Pass confirm=true to execute; anything else is a no-op.",
      inputSchema: {
        repo: repoField,
        title: z.string().min(1).describe("PR title."),
        head: z.string().min(1).describe("Source branch name (already pushed to the remote)."),
        base: z.string().min(1).describe("Target branch name."),
        body: z.string().optional().describe("PR description in markdown."),
        confirm: z.boolean().describe("Must be exactly true to create the pull request."),
      },
    },
    async ({ repo, title, head, base, body, confirm }: { repo?: string; title: string; head: string; base: string; body?: string; confirm?: boolean }) => {
      const repoName = repo ?? defaultRepo;
      if (!repoName) return textResult("No repo given and no DEVSPACE_WATCH_REPOS default configured.");
      if (confirm !== true) return textResult("Aborted: pass confirm=true to actually create the pull request.");
      const created = await giteaWrite<unknown>(cfg.giteaBase, `/repos/${repoName}/pulls`, { title, head, base, body: body ?? "" }, "developer");
      const pr = parsePull(created);
      return textResult(`Pull request #${pr.number} created: ${pr.title}
url: ${cfg.giteaBase}/${repoName}/pulls/${pr.number}`);
    },
  );

  registerAppTool(
    target,
    "submit_review",
    {
      ...WATCHER_TOOL_META,
      title: "Submit pull request review",
      description:
        "Submit a review on a pull request via the Gitea API: a comment, approve, or request changes. Requires the Gitea token to have write scope. Pass confirm=true to execute; anything else is a no-op.",
      inputSchema: {
        repo: repoField,
        index: z.number().int().positive().describe("PR number."),
        body: z.string().min(1).describe("Review content in markdown."),
        event: z.enum(["COMMENT", "APPROVED", "REQUEST_CHANGES"]).optional().describe("Review verdict. Defaults to COMMENT."),
        confirm: z.boolean().describe("Must be exactly true to submit the review."),
      },
    },
    async ({ repo, index, body, event, confirm }: { repo?: string; index: number; body: string; event?: "COMMENT" | "APPROVED" | "REQUEST_CHANGES"; confirm?: boolean }) => {
      const repoName = repo ?? defaultRepo;
      if (!repoName) return textResult("No repo given and no DEVSPACE_WATCH_REPOS default configured.");
      if (confirm !== true) return textResult("Aborted: pass confirm=true to actually submit the review.");
      await giteaWrite<unknown>(cfg.giteaBase, `/repos/${repoName}/pulls/${index}/reviews`, { body, event: event ?? "COMMENT" }, "review");
      return textResult(`Review (${event ?? "COMMENT"}) submitted on PR#${index}.`);
    },
  );

  registerAppTool(
    target,
    "merge_pull_request",
    {
      ...WATCHER_TOOL_META,
      title: "Merge pull request",
      description:
        "Merge a pull request on the watched Gitea repo. Requires write-scoped token and a mergeable PR (no conflicts, required approvals done). Merge blockers are returned in the error detail. Pass confirm=true to execute; anything else is a no-op.",
      inputSchema: {
        repo: repoField,
        index: z.number().int().positive().describe("PR number."),
        do: z.enum(["merge", "rebase", "rebase-merge", "squash"]).optional().describe("Merge method. Defaults to merge (merge commit)."),
        merge_message: z.string().optional().describe("Custom merge commit message."),
        delete_branch: z.boolean().optional().describe("Also delete the head branch after merging. Defaults to false."),
        identity: z.enum(["developer", "review"]).optional().describe("Which Gitea identity performs the merge. Defaults to developer (use review to merge as Kaelo)."),
        confirm: z.boolean().describe("Must be exactly true to merge."),
      },
    },
    async ({ repo, index, do: doMethod, merge_message, delete_branch, identity, confirm }: { repo?: string; index: number; do?: "merge" | "rebase" | "rebase-merge" | "squash"; merge_message?: string; delete_branch?: boolean; identity?: "developer" | "review"; confirm?: boolean }) => {
      const repoName = repo ?? defaultRepo;
      if (!repoName) return textResult("No repo given and no DEVSPACE_WATCH_REPOS default configured.");
      if (confirm !== true) return textResult("Aborted: pass confirm=true to actually merge.");
      const kind = identity ?? "developer";
      const payload: Record<string, unknown> = { Do: doMethod ?? "merge", delete_branch_after_merge: delete_branch === true };
      if (merge_message) payload.MergeMessageField = merge_message;
      await giteaWrite<unknown>(cfg.giteaBase, `/repos/${repoName}/pulls/${index}/merge`, payload, kind);
      return textResult(`PR#${index} merged via ${String(payload.Do)} as ${kind}.`);
    },
  );

  // Workspace discovery: aggregates every root ever registered in the persistent
  // session store (~/.local/share/devspace/devspace.sqlite, shared with the serve
  // process). Read-only connection so the tool never contends with server writes.
  registerAppTool(
    target,
    "list_workspaces",
    {
      ...WATCHER_TOOL_META,
      title: "List registered workspaces",
      description:
        "List all project roots that have ever been opened as DevSpace workspaces, from the persistent session store (survives restarts). Each row is one project root with its session count, first-seen date, last-used time, and session statuses. Use this to discover which projects exist on this machine.",
      inputSchema: {
        limit: z.number().int().positive().max(200).optional().describe("Max workspace roots to return. Defaults to 50."),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ limit }: { limit?: number }) => {
      const dbPath = path.join(os.homedir(), ".local", "share", "devspace", "devspace.sqlite");
      if (!existsSync(dbPath)) {
        return textResult("No workspace session store found (devspace.sqlite does not exist yet).");
      }
      let db: DatabaseSync | undefined;
      try {
        db = new DatabaseSync(dbPath, { readOnly: true });
        const rows = db.prepare(
          `SELECT root, COUNT(*) sessions, MIN(created_at) first_seen, MAX(last_used_at) last_used, GROUP_CONCAT(DISTINCT status) statuses
           FROM workspace_sessions GROUP BY root ORDER BY MAX(last_used_at) DESC LIMIT ?`,
        ).all(limit ?? 50) as Array<{ root: string; sessions: number; first_seen: string | null; last_used: string | null; statuses: string | null }>;
        if (rows.length === 0) return textResult("No registered workspaces.");
        const lines = rows.map((r) =>
          `${r.root} | sessions=${r.sessions} | first=${r.first_seen === null ? "?" : String(r.first_seen).slice(0, 10)} | last=${r.last_used ?? "?"} | status=${r.statuses ?? "?"}`);
        return textResult(`${rows.length} workspace root(s):\n${lines.join("\n")}`);
      } catch (error) {
        return textResult(`Failed to read workspace sessions: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        db?.close();
      }
    },
  );

  // Compatibility aliases: some MCP clients/models expect generic "write"/"edit"
  // tools. Registered only when the names are free (codex tool mode leaves them
  // unregistered); a mode switch to "full" would make upstream register the real
  // ones first, so failures here are swallowed to keep startup safe.
  try {
    registerAppTool(
      target,
      "write",
      {
        ...WATCHER_TOOL_META,
      title: "Write file",
        description:
          "Create or completely overwrite a file in a workspace. For targeted changes to existing files prefer edit.",
        inputSchema: {
          workspace_id: z.string().describe("Workspace ID from open_workspace."),
          path: z.string().describe("File path relative to the workspace root."),
          content: z.string().describe("Complete new file content."),
        },
        annotations: { readOnlyHint: false },
      },
      async ({ workspace_id, path, content }: { workspace_id: string; path: string; content: string }) => {
        const workspace = await workspaces.getWorkspace(workspace_id);
        await workspaces.resolvePath(workspace, path);
        const response = await writeFileTool(
          { path, content },
          { cwd: workspace.root },
        );
        if (response.isError) {
          const msg = response.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
          return { content: [{ type: "text", text: msg }], isError: true };
        }
        return { content: [{ type: "text", text: `Written ${path} (${content.length} chars).` }] };
      },
    );

    registerAppTool(
      target,
      "edit",
      {
        ...WATCHER_TOOL_META,
      title: "Edit file",
        description:
          "Targeted edits in a workspace file: exact-text replacements. Each edit replaces oldText (must match uniquely) with newText.",
        inputSchema: {
          workspace_id: z.string().describe("Workspace ID from open_workspace."),
          path: z.string().describe("File path relative to the workspace root."),
          edits: z
            .array(
              z.object({
                oldText: z.string().min(1).describe("Exact text to replace. Must match uniquely in the original file."),
                newText: z.string().describe("Replacement text."),
              }),
            )
            .min(1),
        },
        annotations: { readOnlyHint: false },
      },
      async ({ workspace_id, path, edits }: { workspace_id: string; path: string; edits: Array<{ oldText: string; newText: string }> }) => {
        const workspace = await workspaces.getWorkspace(workspace_id);
        await workspaces.resolvePath(workspace, path);
        const response = await editFileTool(
          { path, edits },
          { cwd: workspace.root },
        );
        if (response.isError) {
          const msg = response.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
          return { content: [{ type: "text", text: msg }], isError: true };
        }
        return { content: [{ type: "text", text: `Edited ${path} (${edits.length} edit(s)).` }] };
      },
    );
  } catch (error) {
    console.log(`[watcher] compat write/edit registration skipped: ${error instanceof Error ? error.message : String(error)}`);
  }

  // Compatibility alias: some MCP clients/models call the shell tool "bash".
  registerAppTool(
    target,
    "bash",
    {
      ...WATCHER_TOOL_META,
      title: "Run bash command (alias of exec_command)",
      description:
        "Alias of exec_command. Run a shell command in a workspace. Input identical to exec_command (workspace_id + cmd); prefer exec_command in tool listings.",
      inputSchema: {
        workspace_id: z.string().describe("Workspace ID from open_workspace."),
        cmd: z.string().min(1).describe("Shell command to execute."),
        working_directory: z.string().optional().describe("Working directory relative to the workspace root."),
      },
      annotations: { readOnlyHint: false },
    },
    async ({ workspace_id, cmd, working_directory }: { workspace_id: string; cmd: string; working_directory?: string }) => {
      const workspace = await workspaces.getWorkspace(workspace_id);
      const cwd = await workspaces.resolveWorkingDirectory(workspace, working_directory);
      const snapshot = await processSessions.start({
        workspaceId: workspace_id,
        command: cmd,
        cwd,
        workspaceRoot: workspace.root,
        yieldTimeMs: 10_000,
      });
      const structured = { ...snapshot };
      return {
        content: [{ type: "text", text: JSON.stringify(structured) }],
        structuredContent: structured,
      };
    },
  );
}

let pollerStarted = false;

export function startWatcherPolling(cfg: WatcherConfig): void {
  // v1.0.7 runs createMcpServer once per MCP session; without this guard one
  // polling timer would be spawned per session (64x observed in one day).
  if (pollerStarted) return;
  if (!cfg.enabled || cfg.repos.length === 0) return;
  pollerStarted = true;
  const ledger = new WatcherLedger(cfg.dbPath);
  let busy = false;

  const pollOnce = async (): Promise<void> => {
    if (busy) return;
    busy = true;
    try {
      for (const repo of cfg.repos) {
        const pulls = await giteaJson<unknown[]>(cfg.giteaBase, `/repos/${repo}/pulls?state=all&limit=50`);
        for (const raw of pulls) {
          const pr = parsePull(raw);
          if (!pr.number || !pr.head_sha) continue;
          const prior = ledger.seenHead(repo, pr.number);
          if (!prior) {
            // First sighting only creates a baseline; an already-closed/merged PR is
            // history, not news. Only open PRs surface as pr_opened events.
            ledger.markSeen(repo, pr);
            if (pr.state === "open") ledger.recordEvent(repo, "pr_opened", pr);
          } else if (prior.state !== pr.state) {
            ledger.recordEvent(repo, `pr_${pr.state}`, pr);
            ledger.markSeen(repo, pr);
          } else if (prior.head_sha !== pr.head_sha) {
            ledger.recordEvent(repo, "pr_updated", pr);
            ledger.markSeen(repo, pr);
          } else {
            ledger.markSeen(repo, pr);
          }
        }
      }
    } catch (error) {
      console.log(`[watcher] poll failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      busy = false;
    }
  };

  const timer = setInterval(() => {
    void pollOnce();
  }, cfg.intervalMs);
  timer.unref();
  const first = setTimeout(() => {
    void pollOnce();
  }, 5_000);
  first.unref();
  console.log(`[watcher] polling ${cfg.repos.join(", ")} every ${cfg.intervalMs}ms (db: ${cfg.dbPath})`);
}
