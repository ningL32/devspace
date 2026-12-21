// Opt-in Gitea pull-request monitoring for MCP hosts: PR lifecycle tools, an
// event ledger backed by node:sqlite, and a background polling loop.
// Enabled via DEVSPACE_WATCH_ENABLED=1 plus:
//   DEVSPACE_WATCH_GITEA_BASE        Gitea instance URL, e.g. https://gitea.example.com
//   DEVSPACE_WATCH_REPOS             comma-separated "owner/name" repos to watch
//   DEVSPACE_WATCH_INTERVAL_MS       poll interval in ms (default 60000, min 10000)
//   DEVSPACE_WATCH_DB                event ledger path (default <stateDir>/watcher.db)
//   DEVSPACE_WATCH_TOKEN_FILE        file containing a Gitea token (developer identity)
//   DEVSPACE_WATCH_REVIEW_TOKEN_FILE file containing a Gitea token (review identity)
// Tokens are read from files instead of env vars so they never show up in
// process listings. The developer identity falls back to `git credential fill`
// for the Gitea host; credentials are held in memory only and never logged.
import * as z from "zod/v4";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { databasePath } from "./db/client.js";
import { openSqlite, type SqliteDatabase } from "./db/sqlite.js";
import { logEvent, type LoggingConfig } from "./logger.js";
import { writeFileTool, editFileTool } from "./pi-tools.js";
import {
  EDIT_TOOL_ANNOTATIONS,
  SHELL_TOOL_ANNOTATIONS,
  type ToolWidgetDescriptorMeta,
} from "./tool-surfaces/types.js";
import { unsafeNarrow } from "./unsafe-narrow.js";
import type { JsonObject } from "./json-value.js";
import type { WorkspaceRegistry } from "./workspaces.js";
import type { ProcessSessionManager } from "./process-sessions.js";

export type WatcherConfig = {
  enabled: boolean;
  giteaBase: string;
  repos: string[];
  intervalMs: number;
  dbPath: string;
  stateDir: string;
  logging: LoggingConfig;
};

export function loadWatcherConfig(
  env: NodeJS.ProcessEnv = process.env,
  defaults: {
    stateDir: string;
    logging: LoggingConfig;
  },
): WatcherConfig {
  const enabled = ["1", "true", "yes", "on"].includes(
    (env.DEVSPACE_WATCH_ENABLED ?? "").toLowerCase(),
  );

  const repos = (env.DEVSPACE_WATCH_REPOS ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

  const intervalRaw = Number(env.DEVSPACE_WATCH_INTERVAL_MS ?? 60_000);

  const intervalMs = Number.isFinite(intervalRaw) && intervalRaw >= 10_000 ? intervalRaw : 60_000;

  return {
    enabled,
    giteaBase: (env.DEVSPACE_WATCH_GITEA_BASE ?? "").replace(/\/+$/u, ""),
    repos,
    intervalMs,
    dbPath: env.DEVSPACE_WATCH_DB ?? path.join(defaults.stateDir, "watcher.db"),
    stateDir: defaults.stateDir,
    logging: defaults.logging,
  };
}

type GiteaIdentity = "developer" | "review";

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
      let username: string | undefined;

      let password: string | undefined;

      for (const line of result.stdout.split("\n")) {
        const eq = line.indexOf("=");

        if (eq <= 0) continue;

        const key = line.slice(0, eq);

        const value = line.slice(eq + 1);

        if (key === "username") username = value;

        if (key === "password") password = value;
      }

      if (username && password) {
        resolved = { username, password };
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
// (reviews/approvals). The review identity must never fall back to the
// developer token - fail loudly instead.
function authorizationHeader(baseUrl: string, identity: GiteaIdentity = "developer"): string | undefined {
  const token = identity === "review"
    ? tokenFromFile(process.env.DEVSPACE_WATCH_REVIEW_TOKEN_FILE)
    : tokenFromFile(process.env.DEVSPACE_WATCH_TOKEN_FILE);

  if (token) return `token ${token}`;

  if (identity === "review") {
    throw new Error(
      "Review identity is not configured: set DEVSPACE_WATCH_REVIEW_TOKEN_FILE to a file containing a review-scoped Gitea token.",
    );
  }

  const cred = credentialFor(baseUrl);

  if (!cred) return undefined;

  const basic = Buffer.from(`${cred.username}:${cred.password}`).toString("base64");

  return `Basic ${basic}`;
}

// Zod contracts for the Gitea API payloads the watcher consumes. Gitea returns
// more fields than listed here; z.object strips them, and optional/nullable
// fields tolerate older Gitea versions.
const giteaUserSchema = z.object({
  login: z.string().optional(),
});

const giteaBranchSchema = z.object({
  ref: z.string().optional(),
  sha: z.string().optional(),
});

const giteaPullSchema = z.object({
  number: z.number(),
  title: z.string().nullish().transform((value) => value ?? ""),
  state: z.string().nullish().transform((value) => value ?? "unknown"),
  head: giteaBranchSchema.optional(),
  base: giteaBranchSchema.optional(),
  user: giteaUserSchema.optional(),
  updated_at: z.string().optional(),
  created_at: z.string().optional(),
});

const giteaCommentSchema = z.object({
  body: z.string().nullish().transform((value) => value ?? ""),
  user: giteaUserSchema.optional(),
  created_at: z.string().optional(),
});

const giteaReviewSchema = z.object({
  state: z.string().nullish().transform((value) => value ?? ""),
  body: z.string().nullish().transform((value) => value ?? ""),
  user: giteaUserSchema.optional(),
  submitted_at: z.string().optional(),
  created_at: z.string().optional(),
});

export type GiteaPull = z.infer<typeof giteaPullSchema>;

type JsonHeaders = { Accept: string; Authorization?: string };

type MutationHeaders = JsonHeaders & { "Content-Type": string };

type GiteaMergePayload = {
  Do: string;
  delete_branch_after_merge: boolean;
  MergeMessageField?: string;
};

function jsonHeaders(auth: string | undefined): JsonHeaders {
  const headers: JsonHeaders = { Accept: "application/json" };

  if (auth !== undefined) headers.Authorization = auth;

  return headers;
}

async function giteaApi<T>(
  baseUrl: string,
  apiPath: string,
  schema: z.ZodType<T>,
  identity: GiteaIdentity = "developer",
): Promise<T> {
  const response = await fetch(`${baseUrl}/api/v1${apiPath}`, {
    headers: jsonHeaders(authorizationHeader(baseUrl, identity)),
  });

  if (!response.ok) throw new Error(`Gitea API ${apiPath} failed: HTTP ${response.status}`);

  return schema.parse(await response.json());
}

async function giteaMutation<T>(
  baseUrl: string,
  apiPath: string,
  body: JsonObject,
  identity: GiteaIdentity = "developer",
): Promise<T> {
  const headers: MutationHeaders = {
    Accept: "application/json",
    "Content-Type": "application/json",
  };

  const auth = authorizationHeader(baseUrl, identity);

  if (auth !== undefined) headers.Authorization = auth;

  const response = await fetch(`${baseUrl}/api/v1${apiPath}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const detail = (await response.text()).slice(0, 300);

    throw new Error(`Gitea API ${apiPath} failed: HTTP ${response.status}${detail ? ` — ${detail}` : ""}`);
  }

  // SAFETY: Gitea mutation endpoints answer with their resource payload; every
  // caller passes a schema-parsed or display-only use of this value.
  return unsafeNarrow<T>(await response.json());
}

async function giteaDiff(baseUrl: string, apiPath: string): Promise<string> {
  const headers: JsonHeaders = { Accept: "text/plain" };

  const auth = authorizationHeader(baseUrl);

  if (auth !== undefined) headers.Authorization = auth;

  const response = await fetch(`${baseUrl}/api/v1${apiPath}`, { headers });

  if (!response.ok) throw new Error(`Gitea API ${apiPath} failed: HTTP ${response.status}`);

  const text = await response.text();

  const cap = 120_000;

  return text.length > cap ? `${text.slice(0, cap)}\n...[truncated ${text.length - cap} chars]` : text;
}

export class WatcherLedger {
  private readonly db: SqliteDatabase;

  constructor(dbPath: string) {
    mkdirSync(path.dirname(dbPath), { recursive: true });

    this.db = openSqlite(dbPath);

    this.db.exec("pragma busy_timeout = 5000");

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
      pr.head?.sha ?? null,
    );
  }

  markSeen(repo: string, pr: GiteaPull): void {
    this.db.prepare(
      `INSERT INTO pr_seen (repo, pr_index, head_sha, state, last_seen) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (repo, pr_index) DO UPDATE SET head_sha = excluded.head_sha, state = excluded.state, last_seen = excluded.last_seen`,
    ).run(repo, pr.number, pr.head?.sha ?? "", pr.state, new Date().toISOString());
  }

  seenHead(repo: string, prIndex: number): { head_sha: string; state: string } | null {
    const row = this.db.prepare(
      "SELECT head_sha, state FROM pr_seen WHERE repo = ? AND pr_index = ?",
    ).get(repo, prIndex);

    if (row === undefined) return null;

    // SAFETY: The SELECT projects exactly the two columns of this row shape.
    return unsafeNarrow<{ head_sha: string; state: string }>(row);
  }

  listEvents(repo: string | null, includeProcessed: boolean, limit: number): WatcherEventRow[] {
    const where = repo
      ? (includeProcessed ? "WHERE repo = ?" : "WHERE repo = ? AND processed = 0")
      : (includeProcessed ? "" : "WHERE processed = 0");

    const params: string[] = repo ? [repo, String(limit)] : [String(limit)];

    const rows = this.db.prepare(
      `SELECT id, ts, repo, kind, pr_index, title, head_sha FROM pr_events ${where} ORDER BY id DESC LIMIT ?`,
    ).all(...params);

    if (!includeProcessed) {
      // Mark only the rows this call actually returned: a repo-scoped drain
      // must not swallow events of other watched repos.
      if (repo) {
        this.db.prepare("UPDATE pr_events SET processed = 1 WHERE processed = 0 AND repo = ?").run(repo);
      } else {
        this.db.prepare("UPDATE pr_events SET processed = 1 WHERE processed = 0").run();
      }
    }

    // SAFETY: The SELECT projects exactly the columns of WatcherEventRow.
    return unsafeNarrow<WatcherEventRow[]>(rows);
  }

  close(): void {
    this.db.close();
  }
}

type WatcherEventRow = {
  id: number;
  ts: string;
  repo: string;
  kind: string;
  pr_index: number;
  title: string;
  head_sha: string | null;
};

function textResult(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

// Resolves the "owner/name" a Gitea tool should act on, or produces the
// guidance message to surface when the watcher is only half configured.
function resolveGiteaRepo(cfg: WatcherConfig, repo: string | undefined): { repo: string } | { error: string } {
  if (!cfg.giteaBase) {
    return { error: "Git watcher is not fully configured: set DEVSPACE_WATCH_GITEA_BASE to the Gitea instance URL." };
  }

  const repoName = repo ?? cfg.repos[0];

  if (!repoName) {
    return { error: 'No repo given and no default repo configured via DEVSPACE_WATCH_REPOS ("owner/name").' };
  }

  return { repo: repoName };
}

export function registerWatcherTools(
  target: Parameters<typeof registerAppTool>[0],
  cfg: WatcherConfig,
  workspaces: WorkspaceRegistry,
  processSessions: ProcessSessionManager,
  toolMeta: ToolWidgetDescriptorMeta = { _meta: {} },
): void {
  const ledger = new WatcherLedger(cfg.dbPath);

  const repoField = z
    .string()
    .regex(/^[\w.-]+\/[\w.-]+$/u, 'Repo must look like "owner/name".')
    .optional()
    .describe(`Gitea repo as "owner/name". Defaults to ${cfg.repos[0] ?? "(no default configured)"}.`);

  registerAppTool(
    target,
    "list_pull_requests",
    {
      ...toolMeta,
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
      const resolved = resolveGiteaRepo(cfg, repo);

      if ("error" in resolved) return textResult(resolved.error);

      const pulls = await giteaApi(cfg.giteaBase, `/repos/${resolved.repo}/pulls?state=${state ?? "open"}&limit=50`, z.array(giteaPullSchema));

      const summary = pulls
        .map((p) => `#${p.number} [${p.state}] ${p.title}\n    head=${p.head?.sha?.slice(0, 12) ?? "?"} base=${p.base?.ref ?? "?"} by=${p.user?.login ?? "?"} updated=${p.updated_at ?? "?"}`)
        .join("\n");

      return textResult(pulls.length === 0 ? "No pull requests." : `${pulls.length} pull request(s):\n${summary}`);
    },
  );

  registerAppTool(
    target,
    "get_pr_diff",
    {
      ...toolMeta,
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
      const resolved = resolveGiteaRepo(cfg, repo);

      if ("error" in resolved) return textResult(resolved.error);

      const diff = await giteaDiff(cfg.giteaBase, `/repos/${resolved.repo}/pulls/${index}.diff`);

      return textResult(diff || "(empty diff)");
    },
  );

  registerAppTool(
    target,
    "get_events",
    {
      ...toolMeta,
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
      const rows = ledger.listEvents(repo ?? null, include_processed === true, limit ?? 50);

      if (rows.length === 0) return textResult("No watcher events.");

      const lines = rows.map((r) => `#${r.id} ${r.ts} ${r.repo} ${r.kind} PR#${r.pr_index} "${r.title}" head=${(r.head_sha ?? "?").slice(0, 12)}`);

      return textResult(`${rows.length} event(s):\n${lines.join("\n")}`);
    },
  );

  registerAppTool(
    target,
    "get_pr_comments",
    {
      ...toolMeta,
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
    async ({ repo, index, include_reviews, limit }: { repo?: string; index: number; include_reviews?: boolean; limit?: number }) => {
      const resolved = resolveGiteaRepo(cfg, repo);

      if ("error" in resolved) return textResult(resolved.error);

      const lim = limit ?? 50;

      const comments = await giteaApi(cfg.giteaBase, `/repos/${resolved.repo}/issues/${index}/comments?limit=${lim}`, z.array(giteaCommentSchema));

      const reviews = include_reviews === false
        ? []
        : await giteaApi(cfg.giteaBase, `/repos/${resolved.repo}/pulls/${index}/reviews?limit=${lim}`, z.array(giteaReviewSchema));

      type Item = { at: string; kind: string; who: string; state: string; body: string };

      const items: Item[] = [];

      for (const c of comments) {
        items.push({
          at: c.created_at ?? "",
          kind: "comment",
          who: c.user?.login ?? "?",
          state: "",
          body: c.body,
        });
      }

      for (const r of reviews) {
        items.push({
          at: r.submitted_at ?? r.created_at ?? "",
          kind: "review",
          who: r.user?.login ?? "?",
          state: r.state,
          body: r.body,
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
      ...toolMeta,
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
      const resolved = resolveGiteaRepo(cfg, repo);

      if ("error" in resolved) return textResult(resolved.error);

      if (confirm !== true) return textResult("Aborted: pass confirm=true to actually create the pull request.");

      const created = await giteaMutation(cfg.giteaBase, `/repos/${resolved.repo}/pulls`, { title, head, base, body: body ?? "" }, "developer");

      const pr = giteaPullSchema.parse(created);

      return textResult(`Pull request #${pr.number} created: ${pr.title}
url: ${cfg.giteaBase}/${resolved.repo}/pulls/${pr.number}`);
    },
  );

  registerAppTool(
    target,
    "submit_review",
    {
      ...toolMeta,
      title: "Submit pull request review",
      description:
        "Submit a review on a pull request via the Gitea API: a comment, approve, or request changes. Requires the review identity to be configured (DEVSPACE_WATCH_REVIEW_TOKEN_FILE). Pass confirm=true to execute; anything else is a no-op.",
      inputSchema: {
        repo: repoField,
        index: z.number().int().positive().describe("PR number."),
        body: z.string().min(1).describe("Review content in markdown."),
        event: z.enum(["COMMENT", "APPROVED", "REQUEST_CHANGES"]).optional().describe("Review verdict. Defaults to COMMENT."),
        confirm: z.boolean().describe("Must be exactly true to submit the review."),
      },
    },
    async ({ repo, index, body, event, confirm }: { repo?: string; index: number; body: string; event?: "COMMENT" | "APPROVED" | "REQUEST_CHANGES"; confirm?: boolean }) => {
      const resolved = resolveGiteaRepo(cfg, repo);

      if ("error" in resolved) return textResult(resolved.error);

      if (confirm !== true) return textResult("Aborted: pass confirm=true to actually submit the review.");

      await giteaMutation(cfg.giteaBase, `/repos/${resolved.repo}/pulls/${index}/reviews`, { body, event: event ?? "COMMENT" }, "review");

      return textResult(`Review (${event ?? "COMMENT"}) submitted on PR#${index}.`);
    },
  );

  registerAppTool(
    target,
    "merge_pull_request",
    {
      ...toolMeta,
      title: "Merge pull request",
      description:
        "Merge a pull request on the watched Gitea repo. Requires write-scoped credentials and a mergeable PR (no conflicts, required approvals done). Merge blockers are returned in the error detail. Pass confirm=true to execute; anything else is a no-op.",
      inputSchema: {
        repo: repoField,
        index: z.number().int().positive().describe("PR number."),
        do: z.enum(["merge", "rebase", "rebase-merge", "squash"]).optional().describe("Merge method. Defaults to merge (merge commit)."),
        merge_message: z.string().optional().describe("Custom merge commit message."),
        delete_branch: z.boolean().optional().describe("Also delete the head branch after merging. Defaults to false."),
        identity: z.enum(["developer", "review"]).optional().describe("Which Gitea identity performs the merge. Defaults to developer."),
        confirm: z.boolean().describe("Must be exactly true to merge."),
      },
    },
    async ({ repo, index, do: doMethod, merge_message, delete_branch, identity, confirm }: { repo?: string; index: number; do?: "merge" | "rebase" | "rebase-merge" | "squash"; merge_message?: string; delete_branch?: boolean; identity?: GiteaIdentity; confirm?: boolean }) => {
      const resolved = resolveGiteaRepo(cfg, repo);

      if ("error" in resolved) return textResult(resolved.error);

      if (confirm !== true) return textResult("Aborted: pass confirm=true to actually merge.");

      const identityKind = identity ?? "developer";

      const payload: GiteaMergePayload = {
        Do: doMethod ?? "merge",
        delete_branch_after_merge: delete_branch === true,
      };

      if (merge_message !== undefined) payload.MergeMessageField = merge_message;

      await giteaMutation(cfg.giteaBase, `/repos/${resolved.repo}/pulls/${index}/merge`, payload, identityKind);

      return textResult(`PR#${index} merged via ${payload.Do} as ${identityKind}.`);
    },
  );

  // Workspace discovery: aggregates every root ever registered in the shared
  // persistent session store. Opened read-only so the tool never contends with
  // server writes.
  registerAppTool(
    target,
    "list_workspaces",
    {
      ...toolMeta,
      title: "List registered workspaces",
      description:
        "List all project roots that have ever been opened as DevSpace workspaces, from the persistent session store (survives restarts). Each row is one project root with its session count, first-seen date, last-used time, and session statuses. Use this to discover which projects exist on this machine.",
      inputSchema: {
        limit: z.number().int().positive().max(200).optional().describe("Max workspace roots to return. Defaults to 50."),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ limit }: { limit?: number }) => {
      const storePath = databasePath(cfg.stateDir);

      if (!existsSync(storePath)) {
        return textResult("No workspace session store found (devspace.sqlite does not exist yet).");
      }

      let db: SqliteDatabase | undefined;

      try {
        db = openSqlite(storePath, { readOnly: true });

        db.exec("pragma busy_timeout = 5000");

        const rows = db.prepare(
          `SELECT root, COUNT(*) sessions, MIN(created_at) first_seen, MAX(last_used_at) last_used, GROUP_CONCAT(DISTINCT status) statuses
           FROM workspace_sessions GROUP BY root ORDER BY MAX(last_used_at) DESC LIMIT ?`,
        ).all(limit ?? 50);

        // SAFETY: The SELECT projects exactly the columns of WorkspaceRootRow.
        const roots = unsafeNarrow<WorkspaceRootRow[]>(rows);

        if (roots.length === 0) return textResult("No registered workspaces.");

        const lines = roots.map((r) =>
          `${r.root} | sessions=${r.sessions} | first=${r.first_seen === null ? "?" : r.first_seen.slice(0, 10)} | last=${r.last_used ?? "?"} | status=${r.statuses ?? "?"}`);

        return textResult(`${roots.length} workspace root(s):\n${lines.join("\n")}`);
      } catch (error) {
        return textResult(`Failed to read workspace sessions: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        db?.close();
      }
    },
  );

  // Compatibility aliases: some MCP clients/models expect generic "write",
  // "edit", and "bash" tool names. Registered only when the names are free
  // (a conflicting registration is skipped, logged, and otherwise ignored).
  try {
    registerAppTool(
      target,
      "write",
      {
        ...toolMeta,
        title: "Write file",
        description:
          "Create or completely overwrite a file in a workspace. For targeted changes to existing files prefer edit.",
        inputSchema: {
          workspace_id: z.string().describe("Workspace ID from open_workspace."),
          path: z.string().describe("File path relative to the workspace root."),
          content: z.string().describe("Complete new file content."),
        },
        annotations: EDIT_TOOL_ANNOTATIONS,
      },
      async ({ workspace_id, path: filePath, content }: { workspace_id: string; path: string; content: string }) => {
        const workspace = await workspaces.getWorkspace(workspace_id);

        await workspaces.resolvePath(workspace, filePath);

        const response = await writeFileTool(
          { path: filePath, content },
          { cwd: workspace.root },
        );

        if (response.isError) {
          const msg = response.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");

          return { content: [{ type: "text" as const, text: msg }], isError: true };
        }

        return { content: [{ type: "text" as const, text: `Written ${filePath} (${content.length} chars).` }] };
      },
    );

    registerAppTool(
      target,
      "edit",
      {
        ...toolMeta,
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
        annotations: EDIT_TOOL_ANNOTATIONS,
      },
      async ({ workspace_id, path: filePath, edits }: { workspace_id: string; path: string; edits: Array<{ oldText: string; newText: string }> }) => {
        const workspace = await workspaces.getWorkspace(workspace_id);

        await workspaces.resolvePath(workspace, filePath);

        const response = await editFileTool(
          { path: filePath, edits },
          { cwd: workspace.root },
        );

        if (response.isError) {
          const msg = response.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");

          return { content: [{ type: "text" as const, text: msg }], isError: true };
        }

        return { content: [{ type: "text" as const, text: `Edited ${filePath} (${edits.length} edit(s)).` }] };
      },
    );
  } catch (error) {
    logEvent(cfg.logging, "warn", "watcher_compat_tools_skipped", {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  registerAppTool(
    target,
    "bash",
    {
      ...toolMeta,
      title: "Run bash command (alias of exec_command)",
      description:
        "Alias of exec_command. Run a shell command in a workspace. Input identical to exec_command (workspace_id + cmd); prefer exec_command in tool listings.",
      inputSchema: {
        workspace_id: z.string().describe("Workspace ID from open_workspace."),
        cmd: z.string().min(1).describe("Shell command to execute."),
        working_directory: z.string().optional().describe("Working directory relative to the workspace root."),
      },
      annotations: SHELL_TOOL_ANNOTATIONS,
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
        content: [{ type: "text" as const, text: JSON.stringify(structured) }],
        structuredContent: structured,
      };
    },
  );
}

let pollerStarted = false;

export function startWatcherPolling(cfg: WatcherConfig): void {
  // The serve path compiles one registration surface per tool surface mode, and
  // tests may create several servers per process. This module-level guard keeps
  // exactly one polling timer regardless of how often servers are created.
  if (pollerStarted) return;

  if (!cfg.enabled || cfg.repos.length === 0 || !cfg.giteaBase) return;

  pollerStarted = true;

  const ledger = new WatcherLedger(cfg.dbPath);

  let busy = false;

  const pollOnce = async (): Promise<void> => {
    if (busy) return;

    busy = true;

    try {
      for (const repo of cfg.repos) {
        const pulls = await giteaApi(cfg.giteaBase, `/repos/${repo}/pulls?state=all&limit=50`, z.array(giteaPullSchema));

        for (const pr of pulls) {
          const headSha = pr.head?.sha;

          if (!pr.number || !headSha) continue;

          const prior = ledger.seenHead(repo, pr.number);

          if (!prior) {
            // First sighting only creates a baseline; an already-closed/merged PR is
            // history, not news. Only open PRs surface as pr_opened events.
            ledger.markSeen(repo, pr);

            if (pr.state === "open") ledger.recordEvent(repo, "pr_opened", pr);
          } else if (prior.state !== pr.state) {
            ledger.recordEvent(repo, `pr_${pr.state}`, pr);

            ledger.markSeen(repo, pr);
          } else if (prior.head_sha !== headSha) {
            ledger.recordEvent(repo, "pr_updated", pr);

            ledger.markSeen(repo, pr);
          } else {
            ledger.markSeen(repo, pr);
          }
        }
      }
    } catch (error) {
      logEvent(cfg.logging, "warn", "watcher_poll_error", {
        error: error instanceof Error ? error.message : String(error),
      });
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

  logEvent(cfg.logging, "info", "watcher_poller_started", {
    repos: cfg.repos,
    intervalMs: cfg.intervalMs,
    dbPath: cfg.dbPath,
  });
}

type WorkspaceRootRow = {
  root: string;
  sessions: number;
  first_seen: string | null;
  last_used: string | null;
  statuses: string | null;
};
