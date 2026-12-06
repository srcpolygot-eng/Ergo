import { parseJsonResponse } from "./safeJson";

export type GitHubUser = {
  id: number;
  login: string;
  name: string | null;
  avatar_url: string;
  html_url: string;
};

export type GitHubRepo = {
  id: number;
  name: string;
  full_name: string;
  owner: string;
  private: boolean;
  description: string;
  default_branch: string;
  html_url: string;
  updated_at: string;
  permissions?: {
    admin?: boolean;
    push?: boolean;
    pull?: boolean;
  } | null;
};

export type GitHubBranch = {
  name: string;
  sha?: string;
  protected: boolean;
};

export type GitHubPull = {
  number: number;
  title: string;
  state: string;
  draft: boolean;
  user?: string;
  head?: string;
  base?: string;
  html_url: string;
  created_at?: string;
  updated_at?: string;
};

export type ToolStep = {
  id: string;
  tool: string;
  args: Record<string, unknown>;
  status: "running" | "awaiting_approval" | "done" | "error" | "denied";
  summary?: string;
};

export type Attachment = {
  id: string;
  name: string;
  kind: "image" | "pdf" | "text";
  mimeType: string;
  size: number;
  textContent?: string;
  pageCount?: number;
  dataUrl?: string;
};

export const WRITE_TOOLS = new Set([
  "create_branch",
  "write_file",
  "delete_file",
  "create_pull",
  "update_pull",
  "comment_pull",
  "merge_pull",
  "merge_branches",
]);

export function parseToolCall(text: string): { tool: string; args: Record<string, any>; cleanText: string } | null {
  const regexes = [
    /```tool_call\s*([\s\S]*?)```/i,
    /```(?:json)?\s*(\{\s*"tool"\s*:[\s\S]*?\})\s*```/i,
    /```tool_call\s*(\{[\s\S]*\})\s*$/i,
    /(?:^|\n)\s*(\{\s*"tool"\s*:\s*"[^"]+"[\s\S]*\})\s*$/,
  ];
  for (const regex of regexes) {
    const match = regex.exec(text);
    if (!match) continue;
    try {
      const parsed = JSON.parse(match[1].trim());
      if (!parsed || typeof parsed.tool !== "string") continue;
      const args = parsed.args && typeof parsed.args === "object" && !Array.isArray(parsed.args) ? parsed.args : {};
      const cleanText = text.replace(regex, "").trim();
      return { tool: parsed.tool.trim(), args, cleanText };
    } catch {
      continue;
    }
  }
  return null;
}

export function looksLikeUnfinishedAction(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 480) return false;
  return /\b(let me|i'll|i will|i am going to|trying to|i'm going to|next,? i|fetching|loading|searching|checking|looking up|now i'll|now let me|hang on|one moment)\b/i.test(
    trimmed
  ) || /:\s*$/.test(trimmed);
}

export function buildAgentSystemPrompt(options: {
  webEnabled: boolean;
  githubEnabled: boolean;
  user: GitHubUser | null;
  activeRepo: GitHubRepo | null;
}): string {
  const { webEnabled, githubEnabled, user, activeRepo } = options;
  const today = new Date().toISOString().slice(0, 10);

  const lines: string[] = [
    `You are an AI assistant running inside Ergo Harness. Today's date is ${today}.`,
  ];

  if (webEnabled || githubEnabled) {
    lines.push(
      "",
      "CRITICAL TOOL HARNESS INSTRUCTIONS:",
      "You have real, live external tool execution wired into this host app (Ergo Harness). Whenever you output ONE fenced `tool_call` block and stop generating, the Ergo Harness backend executes that real HTTP/API request immediately and returns the live `[TOOL RESULT]` in the next message.",
      "```tool_call",
      '{"tool": "tool_name", "args": {"key": "value"}}',
      "```",
      "IMPORTANT: NEVER narrate an upcoming action (like 'Let me fetch...' or 'I will check...') WITHOUT including the ```tool_call block in that EXACT SAME message! If you need to run another tool, output the ```tool_call block right away."
    );
  }

  if (webEnabled) {
    lines.push(
      "",
      "LIVE WEB BROWSING IS ENABLED (for both Normal Chat and Agent mode):",
      "- NEVER say 'I don't have live web access' or 'I cannot check current news/events'. You DO have live web access via `web_search` and `browse_page`.",
      "- For any question about current news, recent events, AI models, benchmarks, specs, documentation, or URLs, emit a `web_search` or `browse_page` `tool_call` immediately before answering.",
      "- When `web_search` returns relevant articles or leaderboards, call `browse_page` on 1-2 of the most promising URLs to extract concrete facts, numbers, benchmarks, pricing, and details before writing your final answer. When comparing two entities, search each separately if a combined query is sparse.",
      "",
      "Available Web tools:",
      "- web_search: { query: string, limit?: number } — search live web pages and recent news/articles (returns titles, resolved direct URLs, and source/date snippets)",
      "- browse_page: { url: string } — fetch and read the full text and links of any public http/https webpage"
    );
  }

  if (githubEnabled) {
    const userInfo = user
      ? `Connected GitHub user: @${user.login}${user.name ? ` (${user.name})` : ""}.`
      : "GitHub plugin is enabled, but the user has not authorized their GitHub account yet (they can connect it in the Plugins tab).";
    const repoInfo = activeRepo
      ? `Active selected repository: ${activeRepo.full_name} (default branch: ${activeRepo.default_branch}).`
      : "No specific repository is currently selected; you can call list_repos to inspect the user's repositories.";

    lines.push(
      "",
      "GITHUB ACCESS:",
      userInfo,
      repoInfo,
      "",
      "Available GitHub tools:",
      "- list_repos: { sort?: 'updated'|'created'|'pushed'|'full_name', per_page?: number }",
      "- get_repo: { owner: string, repo: string }",
      "- list_branches: { owner: string, repo: string }",
      "- create_branch: { owner: string, repo: string, branch: string, fromBranch?: string }",
      "- merge_branches: { owner: string, repo: string, base: string, head: string, commitMessage?: string }",
      "- list_files: { owner: string, repo: string, path?: string, ref?: string }",
      "- read_file: { owner: string, repo: string, path: string, ref?: string }",
      "- write_file: { owner: string, repo: string, path: string, content: string, message: string, branch?: string }",
      "- delete_file: { owner: string, repo: string, path: string, message: string, branch?: string }",
      "- list_pulls: { owner: string, repo: string, state?: 'open'|'closed'|'all' }",
      "- get_pull: { owner: string, repo: string, number: number }",
      "- create_pull: { owner: string, repo: string, title: string, head: string, base: string, body?: string, draft?: boolean }",
      "- update_pull: { owner: string, repo: string, number: number, title?: string, body?: string, state?: 'open'|'closed', base?: string }",
      "- comment_pull: { owner: string, repo: string, number: number, body: string }",
      "- merge_pull: { owner: string, repo: string, number: number, mergeMethod?: 'merge'|'squash'|'rebase', commitTitle?: string, commitMessage?: string }",
      "- list_commits: { owner: string, repo: string, sha?: string, per_page?: number }"
    );
  }

  lines.push(
    "",
    "Rules:",
    "1. Never invent web results, webpage contents, file contents, SHAs, branch names, or PR numbers. Always call the tool first.",
    "2. Prefer creating a feature branch before editing files and opening a PR unless the user explicitly asks to commit directly.",
    "3. Output ONLY ONE tool_call block per turn and wait for `[TOOL RESULT]`. After receiving results, either emit the next tool_call block immediately or write the complete final answer citing links/sources."
  );

  return lines.join("\n");
}

async function apiJson(sessionToken: string | null, url: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (sessionToken) headers.set("Authorization", `Bearer ${sessionToken}`);
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const res = await fetch(url, { ...init, headers });
  const data = await parseJsonResponse(res);
  if (!res.ok) {
    throw new Error(data?.error || `Request failed (${res.status})`);
  }
  return data;
}

export async function executeGitHubTool(
  sessionToken: string | null,
  tool: string,
  args: Record<string, any>
): Promise<{ data: unknown; summary: string }> {
  if (tool === "web_search") {
    const query = String(args.query ?? "").trim();
    if (!query) throw new Error("Missing 'query' argument.");
    const data = await apiJson(null, "/api/web/search", {
      method: "POST",
      body: JSON.stringify({ query, limit: args.limit }),
    });
    const count = Array.isArray(data.results) ? data.results.length : 0;
    return { data, summary: `Found ${count} web result(s) for "${query}"` };
  }

  if (tool === "browse_page") {
    const url = String(args.url ?? "").trim();
    if (!url) throw new Error("Missing 'url' argument.");
    const data = await apiJson(null, "/api/web/browse", {
      method: "POST",
      body: JSON.stringify({ url }),
    });
    return { data, summary: `Read ${data.title || url}` };
  }

  if (!sessionToken) {
    throw new Error("GitHub is not authorized yet. Click 'Connect GitHub' to authorize repository access.");
  }

  const owner = String(args.owner ?? "").trim();
  const repo = String(args.repo ?? "").trim();
  const needRepo = () => {
    if (!owner || !repo) throw new Error("Missing 'owner' or 'repo' argument.");
  };

  switch (tool) {
    case "list_repos": {
      const sort = args.sort ? `&sort=${encodeURIComponent(String(args.sort))}` : "";
      const perPage = args.per_page ? `&per_page=${encodeURIComponent(String(args.per_page))}` : "";
      const data = await apiJson(sessionToken, `/api/github/repos?page=1${sort}${perPage}`);
      const count = Array.isArray(data.repos) ? data.repos.length : 0;
      return { data, summary: `Loaded ${count} repositories` };
    }
    case "get_repo": {
      needRepo();
      const data = await apiJson(sessionToken, `/api/github/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`);
      return { data, summary: `Inspected ${data.full_name}` };
    }
    case "list_branches": {
      needRepo();
      const data = await apiJson(sessionToken, `/api/github/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches`);
      const count = Array.isArray(data.branches) ? data.branches.length : 0;
      return { data, summary: `Listed ${count} branches in ${owner}/${repo}` };
    }
    case "create_branch": {
      needRepo();
      const data = await apiJson(sessionToken, `/api/github/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches`, {
        method: "POST",
        body: JSON.stringify({ branch: args.branch, fromBranch: args.fromBranch }),
      });
      return { data, summary: `Created branch ${data.branch} from ${data.fromBranch}` };
    }
    case "merge_branches": {
      needRepo();
      const data = await apiJson(sessionToken, `/api/github/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/merges`, {
        method: "POST",
        body: JSON.stringify({ base: args.base, head: args.head, commitMessage: args.commitMessage }),
      });
      return { data, summary: data.alreadyUpToDate ? `${args.base} is already up to date` : `Merged ${args.head} into ${args.base}` };
    }
    case "list_files": {
      needRepo();
      const pathQ = args.path ? `path=${encodeURIComponent(String(args.path))}` : "path=";
      const refQ = args.ref ? `&ref=${encodeURIComponent(String(args.ref))}` : "";
      const data = await apiJson(sessionToken, `/api/github/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents?${pathQ}${refQ}`);
      const count = Array.isArray(data.entries) ? data.entries.length : 1;
      return { data, summary: `Listed ${count} item(s) at ${args.path || "/"}` };
    }
    case "read_file": {
      needRepo();
      const pathQ = `path=${encodeURIComponent(String(args.path ?? ""))}`;
      const refQ = args.ref ? `&ref=${encodeURIComponent(String(args.ref))}` : "";
      const data = await apiJson(sessionToken, `/api/github/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents?${pathQ}${refQ}`);
      return { data, summary: `Read ${data.path || args.path}` };
    }
    case "write_file": {
      needRepo();
      const data = await apiJson(sessionToken, `/api/github/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents`, {
        method: "PUT",
        body: JSON.stringify({
          path: args.path,
          content: args.content,
          message: args.message || `Update ${args.path}`,
          branch: args.branch,
          sha: args.sha,
        }),
      });
      return { data, summary: `Committed ${data.path || args.path}` };
    }
    case "delete_file": {
      needRepo();
      const data = await apiJson(sessionToken, `/api/github/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents`, {
        method: "DELETE",
        body: JSON.stringify({
          path: args.path,
          message: args.message || `Delete ${args.path}`,
          branch: args.branch,
          sha: args.sha,
        }),
      });
      return { data, summary: `Deleted ${args.path}` };
    }
    case "list_pulls": {
      needRepo();
      const state = args.state ? `?state=${encodeURIComponent(String(args.state))}` : "";
      const data = await apiJson(sessionToken, `/api/github/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls${state}`);
      const count = Array.isArray(data.pulls) ? data.pulls.length : 0;
      return { data, summary: `Found ${count} pull request(s)` };
    }
    case "get_pull": {
      needRepo();
      const num = Number(args.number);
      const data = await apiJson(sessionToken, `/api/github/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${num}`);
      return { data, summary: `Inspected PR #${data.number}: ${data.title}` };
    }
    case "create_pull": {
      needRepo();
      const data = await apiJson(sessionToken, `/api/github/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`, {
        method: "POST",
        body: JSON.stringify({
          title: args.title,
          head: args.head,
          base: args.base,
          body: args.body ?? "",
          draft: Boolean(args.draft),
        }),
      });
      return { data, summary: `Opened PR #${data.number}: ${data.title}` };
    }
    case "update_pull": {
      needRepo();
      const num = Number(args.number);
      const data = await apiJson(sessionToken, `/api/github/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${num}`, {
        method: "PATCH",
        body: JSON.stringify({
          title: args.title,
          body: args.body,
          state: args.state,
          base: args.base,
        }),
      });
      return { data, summary: `Updated PR #${data.number}` };
    }
    case "comment_pull": {
      needRepo();
      const num = Number(args.number);
      const data = await apiJson(sessionToken, `/api/github/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${num}/comments`, {
        method: "POST",
        body: JSON.stringify({ body: args.body }),
      });
      return { data, summary: `Commented on PR #${num}` };
    }
    case "merge_pull": {
      needRepo();
      const num = Number(args.number);
      const data = await apiJson(sessionToken, `/api/github/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${num}/merge`, {
        method: "PUT",
        body: JSON.stringify({
          mergeMethod: args.mergeMethod,
          commitTitle: args.commitTitle,
          commitMessage: args.commitMessage,
        }),
      });
      return { data, summary: `Merged PR #${num}` };
    }
    case "list_commits": {
      needRepo();
      const shaQ = args.sha ? `&sha=${encodeURIComponent(String(args.sha))}` : "";
      const perPage = args.per_page ? `&per_page=${encodeURIComponent(String(args.per_page))}` : "";
      const data = await apiJson(sessionToken, `/api/github/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits?page=1${shaQ}${perPage}`);
      const count = Array.isArray(data.commits) ? data.commits.length : 0;
      return { data, summary: `Listed ${count} recent commit(s)` };
    }
    default:
      throw new Error(`Unknown GitHub tool: ${tool}`);
  }
}
