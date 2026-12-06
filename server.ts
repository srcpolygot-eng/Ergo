import crypto from "node:crypto";
import dns from "node:dns/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as cheerio from "cheerio";
import { extractText } from "unpdf";
import express from "express";
import type { Request, Response, NextFunction } from "express";
import {
  aiRateLimiter,
  aiVault,
  discoverModels,
  handleChatStreamRequest,
  MAX_API_KEY_RPM,
  type ApiProvider,
  type ConnectionMode,
} from "./server/aiEngine.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = 3000;
const HOST = "0.0.0.0";
const GITHUB_API_BASE = "https://api.github.com";
const GITHUB_SCOPES = "repo read:user user:email";

type GitHubUser = {
  id: number;
  login: string;
  name: string | null;
  avatar_url: string;
  html_url: string;
};

type SessionRecord = {
  accessToken: string;
  scope: string;
  user: GitHubUser;
  createdAt: number;
};

type PendingStateRecord = {
  redirectUri: string;
  expiresAt: number;
};

type HandoffRecord = {
  sessionToken: string;
  expiresAt: number;
};

const pendingStates = new Map<string, PendingStateRecord>();
const handoffCodes = new Map<string, HandoffRecord>();
const sessions = new Map<string, SessionRecord>();

function pruneExpired() {
  const now = Date.now();
  for (const [k, v] of pendingStates) {
    if (v.expiresAt <= now) pendingStates.delete(k);
  }
  for (const [k, v] of handoffCodes) {
    if (v.expiresAt <= now) handoffCodes.delete(k);
  }
}

function getAppUrl(req?: Request): string {
  const raw = process.env.APP_URL?.trim();
  if (raw) return raw.replace(/\/+$/, "");
  if (req) {
    const xfProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim();
    const xfHost = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim();
    const host = xfHost || req.get("host") || "";
    const proto = xfProto || req.protocol || "http";
    if (host) return `${proto}://${host}`.replace(/\/+$/, "");
  }
  return `http://localhost:${PORT}`;
}

function getCallbackUrl(req?: Request): string {
  return `${getAppUrl(req)}/auth/github/callback`;
}

function isOAuthConfigured(): boolean {
  return aiVault.getGitHubOAuthConfig().configured;
}

function validateSlug(value: unknown): string | null {
  if (typeof value !== "string" || !value || value.length > 100 || value === "." || value === "..") return null;
  return /^[A-Za-z0-9._-]+$/.test(value) ? value : null;
}

function validateBranchName(value: string): string | null {
  if (!value || value.length > 200) return null;
  if (value.startsWith("/") || value.endsWith("/") || value.includes("//") || value.includes("..") || value.includes("@{") || value.endsWith(".lock")) {
    return null;
  }
  return /^[A-Za-z0-9._/-]+$/.test(value) ? value : null;
}

function normalizeRepoPath(rawPath: string): string | null {
  const cleaned = rawPath.replace(/^\/+/, "").replace(/\/+$/, "");
  if (cleaned.includes("\0") || cleaned.includes("\\")) return null;
  if (!cleaned) return "";
  const segments = cleaned.split("/");
  if (segments.some(seg => !seg || seg === "." || seg === "..")) return null;
  return segments.map(seg => encodeURIComponent(seg)).join("/");
}

function validatePositiveInt(value: unknown): number | null {
  if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function safeJsonForInlineScript(payload: unknown): string {
  return JSON.stringify(payload).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
}

function renderPopupResultPage(messagePayload: Record<string, unknown>, heading: string, detail: string): string {
  const serialized = safeJsonForInlineScript(messagePayload);
  const safeHeading = heading.replace(/[<>&"]/g, "");
  const safeDetail = detail.replace(/[<>&"]/g, "");
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>GitHub Authorization</title>
    <style>
      body { font-family: system-ui, -apple-system, sans-serif; background: #f8f9fc; color: #202124; display: grid; place-items: center; min-height: 100vh; margin: 0; padding: 24px; text-align: center; }
      .card { background: #fff; border: 1px solid #e7e9f0; border-radius: 16px; padding: 24px 28px; max-width: 380px; box-shadow: 0 8px 28px rgba(53, 68, 107, 0.08); }
      h1 { font-size: 18px; margin: 0 0 8px; }
      p { font-size: 14px; color: #5e6370; margin: 0; line-height: 1.5; }
    </style>
  </head>
  <body>
    <div class="card">
      <h1>${safeHeading}</h1>
      <p>${safeDetail}</p>
    </div>
    <script>
      (function () {
        var payload = ${serialized};
        if (window.opener) {
          window.opener.postMessage(payload, "*");
          window.close();
        }
      })();
    </script>
  </body>
</html>`;
}

async function githubFetch(accessToken: string, apiPath: string, init: RequestInit = {}) {
  const url = `${GITHUB_API_BASE}${apiPath}`;
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${accessToken}`);
  headers.set("Accept", "application/vnd.github+json");
  headers.set("X-GitHub-Api-Version", "2022-11-28");
  headers.set("User-Agent", "Ergo-Harness");
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const response = await fetch(url, { ...init, headers });
  const text = await response.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { message: text };
  }
  return { ok: response.ok, status: response.status, data, headers: response.headers };
}

type AuthenticatedRequest = Request & { githubSession?: SessionRecord; sessionToken?: string };

function requireGitHubSession(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith("Bearer ")) {
    res.status(401).json({ error: "GitHub authorization required." });
    return;
  }
  const token = auth.slice("Bearer ".length).trim();
  const session = sessions.get(token);
  if (!session) {
    res.status(401).json({ error: "GitHub session expired or not found. Please reconnect GitHub." });
    return;
  }
  req.githubSession = session;
  req.sessionToken = token;
  next();
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: "25mb" }));

  // --- GitHub OAuth Endpoints ---
  app.get("/api/github/auth/status", (req: AuthenticatedRequest, res: Response) => {
    const auth = req.headers.authorization;
    const token = auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length).trim() : "";
    const session = token ? sessions.get(token) : undefined;
    const oauthCfg = aiVault.getGitHubOAuthConfig();
    res.json({
      configured: oauthCfg.configured,
      oauthSource: oauthCfg.source,
      clientIdMasked: oauthCfg.clientIdMasked,
      callbackUrl: getCallbackUrl(req),
      connected: Boolean(session),
      user: session ? session.user : null,
      scope: session ? session.scope : null,
    });
  });

  app.post("/api/github/auth/oauth-config", (req: Request, res: Response) => {
    const clientId = typeof req.body?.clientId === "string" ? req.body.clientId.trim() : "";
    const clientSecret = typeof req.body?.clientSecret === "string" ? req.body.clientSecret.trim() : "";
    if (!clientId || !clientSecret || clientId.length > 200 || clientSecret.length > 400) {
      res.status(400).json({ error: "Enter both your GitHub OAuth Client ID and Client Secret." });
      return;
    }
    const updated = aiVault.setGitHubOAuthConfig(clientId, clientSecret);
    res.json({
      configured: updated.configured,
      oauthSource: updated.source,
      clientIdMasked: updated.clientIdMasked,
      callbackUrl: getCallbackUrl(req),
    });
  });

  app.delete("/api/github/auth/oauth-config", (req: Request, res: Response) => {
    const updated = aiVault.clearGitHubOAuthConfig();
    res.json({
      configured: updated.configured,
      oauthSource: updated.source,
      clientIdMasked: updated.clientIdMasked,
      callbackUrl: getCallbackUrl(req),
    });
  });

  app.post("/api/github/auth/token", async (req: Request, res: Response) => {
    const token = typeof req.body?.token === "string" ? req.body.token.trim() : "";
    if (!token || token.length > 500) {
      res.status(400).json({ error: "Paste a valid GitHub Personal Access Token." });
      return;
    }
    try {
      const userResult = await githubFetch(token, "/user");
      if (!userResult.ok || !userResult.data?.login) {
        res.status(401).json({
          error: userResult.data?.message || "GitHub rejected that Personal Access Token.",
        });
        return;
      }
      const sessionToken = crypto.randomBytes(32).toString("hex");
      const rawScopes = userResult.headers.get("x-oauth-scopes") || "";
      const scope = rawScopes.trim() || "token (fine-grained or repo)";
      const user: GitHubUser = {
        id: userResult.data.id,
        login: userResult.data.login,
        name: userResult.data.name ?? null,
        avatar_url: userResult.data.avatar_url,
        html_url: userResult.data.html_url,
      };
      sessions.set(sessionToken, {
        accessToken: token,
        scope,
        user,
        createdAt: Date.now(),
      });
      res.json({ sessionToken, user, scope });
    } catch (e: any) {
      res.status(502).json({ error: e?.message || "Failed to verify GitHub token." });
    }
  });

  app.get("/api/github/auth/url", (req: Request, res: Response) => {
    pruneExpired();
    const oauthCfg = aiVault.getGitHubOAuthConfig();
    const callbackUrl = getCallbackUrl(req);
    if (!oauthCfg.configured) {
      res.status(503).json({
        configured: false,
        callbackUrl,
        error: "GitHub OAuth is not configured yet. Enter your Client ID & Client Secret below, or connect with a Personal Access Token.",
      });
      return;
    }

    const state = crypto.randomBytes(24).toString("hex");
    pendingStates.set(state, {
      redirectUri: callbackUrl,
      expiresAt: Date.now() + 10 * 60 * 1000,
    });

    const params = new URLSearchParams({
      client_id: oauthCfg.clientId,
      redirect_uri: callbackUrl,
      scope: GITHUB_SCOPES,
      state,
    });

    res.json({
      url: `https://github.com/login/oauth/authorize?${params.toString()}`,
    });
  });

  const handleOAuthCallback = async (req: Request, res: Response) => {
    pruneExpired();
    const errorParam = typeof req.query.error === "string" ? req.query.error : "";
    const errorDesc = typeof req.query.error_description === "string" ? req.query.error_description : "";
    if (errorParam) {
      res.status(400).send(
        renderPopupResultPage(
          { type: "GITHUB_OAUTH_ERROR", error: errorDesc || errorParam || "GitHub authorization was cancelled." },
          "Authorization Cancelled",
          "You can close this window and return to Ergo Harness."
        )
      );
      return;
    }

    const code = typeof req.query.code === "string" ? req.query.code : "";
    const state = typeof req.query.state === "string" ? req.query.state : "";
    const pending = state ? pendingStates.get(state) : undefined;
    if (state) pendingStates.delete(state);

    if (!code || !pending || pending.expiresAt <= Date.now()) {
      res.status(400).send(
        renderPopupResultPage(
          { type: "GITHUB_OAUTH_ERROR", error: "Invalid or expired OAuth state. Please try connecting again." },
          "Authorization Failed",
          "The authorization request expired or was invalid. Close this window and retry."
        )
      );
      return;
    }

    const oauthCfg = aiVault.getGitHubOAuthConfig();
    if (!oauthCfg.configured) {
      res.status(503).send(
        renderPopupResultPage(
          { type: "GITHUB_OAUTH_ERROR", error: "GitHub OAuth credentials are not configured on the server." },
          "Server Not Configured",
          "Please save your GitHub OAuth Client ID and Client Secret in the GitHub panel."
        )
      );
      return;
    }

    try {
      const tokenResponse = await fetch("https://github.com/login/oauth/access_token", {
        method: "POST",
        headers: {
          "Accept": "application/json",
          "Content-Type": "application/json",
          "User-Agent": "Ergo-Harness",
        },
        body: JSON.stringify({
          client_id: oauthCfg.clientId,
          client_secret: oauthCfg.clientSecret,
          code,
          redirect_uri: pending.redirectUri,
        }),
      });

      const tokenRawText = await tokenResponse.text();
      let tokenData: any = null;
      try {
        tokenData = tokenRawText ? JSON.parse(tokenRawText) : null;
      } catch {
        tokenData = null;
      }
      if (!tokenResponse.ok || !tokenData?.access_token) {
        const message =
          tokenData?.error_description ||
          tokenData?.error ||
          `Failed to obtain GitHub access token (HTTP ${tokenResponse.status}).`;
        res.status(400).send(
          renderPopupResultPage(
            { type: "GITHUB_OAUTH_ERROR", error: message },
            "Authorization Failed",
            "Could not complete GitHub sign-in. Close this window and try again."
          )
        );
        return;
      }

      const userResult = await githubFetch(tokenData.access_token, "/user");
      if (!userResult.ok || !userResult.data?.login) {
        res.status(502).send(
          renderPopupResultPage(
            { type: "GITHUB_OAUTH_ERROR", error: "Connected to GitHub, but failed to load your GitHub profile." },
            "Profile Lookup Failed",
            "Close this window and try connecting again."
          )
        );
        return;
      }

      const sessionToken = crypto.randomBytes(32).toString("hex");
      const handoffCode = crypto.randomBytes(24).toString("hex");
      const user: GitHubUser = {
        id: userResult.data.id,
        login: userResult.data.login,
        name: userResult.data.name ?? null,
        avatar_url: userResult.data.avatar_url,
        html_url: userResult.data.html_url,
      };

      sessions.set(sessionToken, {
        accessToken: tokenData.access_token,
        scope: typeof tokenData.scope === "string" ? tokenData.scope : GITHUB_SCOPES,
        user,
        createdAt: Date.now(),
      });

      handoffCodes.set(handoffCode, {
        sessionToken,
        expiresAt: Date.now() + 60 * 1000,
      });

      res.send(
        renderPopupResultPage(
          { type: "GITHUB_OAUTH_SUCCESS", handoffCode },
          "GitHub Connected",
          "Authorization succeeded. You can close this window if it does not close automatically."
        )
      );
    } catch {
      res.status(500).send(
        renderPopupResultPage(
          { type: "GITHUB_OAUTH_ERROR", error: "Unexpected error while completing GitHub authorization." },
          "Authorization Error",
          "Close this window and try again."
        )
      );
    }
  };

  app.get(["/auth/github/callback", "/auth/github/callback/"], handleOAuthCallback);

  app.post("/api/github/auth/exchange", (req: Request, res: Response) => {
    pruneExpired();
    const handoffCode = typeof req.body?.handoffCode === "string" ? req.body.handoffCode.trim() : "";
    if (!handoffCode) {
      res.status(400).json({ error: "Missing authorization handoff code." });
      return;
    }
    const record = handoffCodes.get(handoffCode);
    handoffCodes.delete(handoffCode);
    if (!record || record.expiresAt <= Date.now()) {
      res.status(400).json({ error: "Authorization code expired. Please reconnect GitHub." });
      return;
    }
    const session = sessions.get(record.sessionToken);
    if (!session) {
      res.status(401).json({ error: "Session no longer valid." });
      return;
    }
    res.json({
      sessionToken: record.sessionToken,
      user: session.user,
      scope: session.scope,
    });
  });

  app.post("/api/github/auth/logout", requireGitHubSession, (req: AuthenticatedRequest, res: Response) => {
    if (req.sessionToken) sessions.delete(req.sessionToken);
    res.json({ ok: true });
  });

  // --- Authenticated GitHub Repository, File, Branch & PR Routes ---
  app.get("/api/github/repos", requireGitHubSession, async (req: AuthenticatedRequest, res: Response) => {
    const perPage = Math.min(100, Math.max(1, Number(req.query.per_page) || 30));
    const page = Math.max(1, Number(req.query.page) || 1);
    const sort = ["created", "updated", "pushed", "full_name"].includes(String(req.query.sort))
      ? String(req.query.sort)
      : "updated";
    const result = await githubFetch(
      req.githubSession!.accessToken,
      `/user/repos?sort=${encodeURIComponent(sort)}&per_page=${perPage}&page=${page}&affiliation=owner,collaborator,organization_member`
    );
    if (!result.ok) {
      res.status(result.status).json({ error: result.data?.message || "Failed to list repositories." });
      return;
    }
    const repos = Array.isArray(result.data)
      ? result.data.map((r: any) => ({
          id: r.id,
          name: r.name,
          full_name: r.full_name,
          owner: r.owner?.login,
          private: Boolean(r.private),
          description: r.description ?? "",
          default_branch: r.default_branch,
          html_url: r.html_url,
          updated_at: r.updated_at,
          permissions: r.permissions ?? null,
        }))
      : [];
    res.json({ repos });
  });

  app.get("/api/github/repos/:owner/:repo", requireGitHubSession, async (req: AuthenticatedRequest, res: Response) => {
    const owner = validateSlug(req.params.owner);
    const repo = validateSlug(req.params.repo);
    if (!owner || !repo) {
      res.status(400).json({ error: "Invalid repository owner or name." });
      return;
    }
    const result = await githubFetch(
      req.githubSession!.accessToken,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`
    );
    if (!result.ok) {
      res.status(result.status).json({ error: result.data?.message || "Failed to fetch repository." });
      return;
    }
    const r = result.data;
    res.json({
      id: r.id,
      name: r.name,
      full_name: r.full_name,
      owner: r.owner?.login,
      private: Boolean(r.private),
      description: r.description ?? "",
      default_branch: r.default_branch,
      html_url: r.html_url,
      open_issues_count: r.open_issues_count,
      permissions: r.permissions ?? null,
    });
  });

  app.get("/api/github/repos/:owner/:repo/branches", requireGitHubSession, async (req: AuthenticatedRequest, res: Response) => {
    const owner = validateSlug(req.params.owner);
    const repo = validateSlug(req.params.repo);
    if (!owner || !repo) {
      res.status(400).json({ error: "Invalid repository owner or name." });
      return;
    }
    const result = await githubFetch(
      req.githubSession!.accessToken,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches?per_page=100`
    );
    if (!result.ok) {
      res.status(result.status).json({ error: result.data?.message || "Failed to list branches." });
      return;
    }
    const branches = Array.isArray(result.data)
      ? result.data.map((b: any) => ({ name: b.name, sha: b.commit?.sha, protected: Boolean(b.protected) }))
      : [];
    res.json({ branches });
  });

  app.post("/api/github/repos/:owner/:repo/branches", requireGitHubSession, async (req: AuthenticatedRequest, res: Response) => {
    const owner = validateSlug(req.params.owner);
    const repo = validateSlug(req.params.repo);
    const branch = validateBranchName(typeof req.body?.branch === "string" ? req.body.branch.trim() : "");
    const fromBranchInput = typeof req.body?.fromBranch === "string" ? req.body.fromBranch.trim() : "";
    if (!owner || !repo || !branch) {
      res.status(400).json({ error: "Invalid repository or branch name." });
      return;
    }

    const token = req.githubSession!.accessToken;
    let sourceBranch = fromBranchInput ? validateBranchName(fromBranchInput) : null;
    if (fromBranchInput && !sourceBranch) {
      res.status(400).json({ error: "Invalid source branch name." });
      return;
    }

    if (!sourceBranch) {
      const repoRes = await githubFetch(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`);
      if (!repoRes.ok) {
        res.status(repoRes.status).json({ error: repoRes.data?.message || "Could not look up default branch." });
        return;
      }
      sourceBranch = repoRes.data.default_branch;
    }

    const refRes = await githubFetch(
      token,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/ref/heads/${sourceBranch!.split("/").map(encodeURIComponent).join("/")}`
    );
    if (!refRes.ok || !refRes.data?.object?.sha) {
      res.status(refRes.status).json({ error: refRes.data?.message || `Source branch '${sourceBranch}' not found.` });
      return;
    }

    const createRes = await githubFetch(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/refs`, {
      method: "POST",
      body: JSON.stringify({
        ref: `refs/heads/${branch}`,
        sha: refRes.data.object.sha,
      }),
    });
    if (!createRes.ok) {
      res.status(createRes.status).json({ error: createRes.data?.message || "Failed to create branch." });
      return;
    }
    res.status(201).json({
      ref: createRes.data.ref,
      branch,
      fromBranch: sourceBranch,
      sha: createRes.data.object?.sha,
    });
  });

  app.post("/api/github/repos/:owner/:repo/merges", requireGitHubSession, async (req: AuthenticatedRequest, res: Response) => {
    const owner = validateSlug(req.params.owner);
    const repo = validateSlug(req.params.repo);
    const base = validateBranchName(typeof req.body?.base === "string" ? req.body.base.trim() : "");
    const head = validateBranchName(typeof req.body?.head === "string" ? req.body.head.trim() : "");
    const commitMessage = typeof req.body?.commitMessage === "string" ? req.body.commitMessage.trim() : undefined;
    if (!owner || !repo || !base || !head) {
      res.status(400).json({ error: "Invalid repository, base branch, or head branch." });
      return;
    }

    const mergeRes = await githubFetch(
      req.githubSession!.accessToken,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/merges`,
      {
        method: "POST",
        body: JSON.stringify({
          base,
          head,
          ...(commitMessage ? { commit_message: commitMessage } : {}),
        }),
      }
    );
    if (mergeRes.status === 204) {
      res.json({ merged: false, alreadyUpToDate: true, message: "Base already contains head (nothing to merge)." });
      return;
    }
    if (!mergeRes.ok) {
      res.status(mergeRes.status).json({ error: mergeRes.data?.message || "Branch merge failed." });
      return;
    }
    res.json({
      merged: true,
      sha: mergeRes.data?.sha,
      html_url: mergeRes.data?.html_url,
      message: mergeRes.data?.commit?.message || `Merged ${head} into ${base}`,
    });
  });

  app.get("/api/github/repos/:owner/:repo/contents", requireGitHubSession, async (req: AuthenticatedRequest, res: Response) => {
    const owner = validateSlug(req.params.owner);
    const repo = validateSlug(req.params.repo);
    const rawPath = typeof req.query.path === "string" ? req.query.path : "";
    const encodedPath = normalizeRepoPath(rawPath);
    const refInput = typeof req.query.ref === "string" ? req.query.ref.trim() : "";
    const ref = refInput ? validateBranchName(refInput) : null;

    if (!owner || !repo || encodedPath === null || (refInput && !ref)) {
      res.status(400).json({ error: "Invalid repository, path, or ref." });
      return;
    }

    const pathSuffix = encodedPath ? `/${encodedPath}` : "";
    const refQuery = ref ? `?ref=${encodeURIComponent(ref)}` : "";
    const result = await githubFetch(
      req.githubSession!.accessToken,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents${pathSuffix}${refQuery}`
    );
    if (!result.ok) {
      res.status(result.status).json({ error: result.data?.message || "Failed to read repository contents." });
      return;
    }

    if (Array.isArray(result.data)) {
      res.json({
        type: "dir",
        path: rawPath.replace(/^\/+/, ""),
        entries: result.data.map((entry: any) => ({
          name: entry.name,
          path: entry.path,
          type: entry.type,
          size: entry.size,
          sha: entry.sha,
        })),
      });
      return;
    }

    let decodedContent = "";
    if (result.data.encoding === "base64" && typeof result.data.content === "string") {
      decodedContent = Buffer.from(result.data.content.replace(/\n/g, ""), "base64").toString("utf8");
    } else if (typeof result.data.content === "string") {
      decodedContent = result.data.content;
    }

    res.json({
      type: "file",
      name: result.data.name,
      path: result.data.path,
      sha: result.data.sha,
      size: result.data.size,
      content: decodedContent,
      html_url: result.data.html_url,
    });
  });

  app.put("/api/github/repos/:owner/:repo/contents", requireGitHubSession, async (req: AuthenticatedRequest, res: Response) => {
    const owner = validateSlug(req.params.owner);
    const repo = validateSlug(req.params.repo);
    const rawPath = typeof req.body?.path === "string" ? req.body.path : "";
    const encodedPath = normalizeRepoPath(rawPath);
    const content = typeof req.body?.content === "string" ? req.body.content : null;
    const message = typeof req.body?.message === "string" ? req.body.message.trim() : "";
    const branchInput = typeof req.body?.branch === "string" ? req.body.branch.trim() : "";
    const branch = branchInput ? validateBranchName(branchInput) : null;
    let sha = typeof req.body?.sha === "string" ? req.body.sha.trim() : undefined;

    if (!owner || !repo || !encodedPath || content === null || !message || (branchInput && !branch)) {
      res.status(400).json({ error: "Missing or invalid repository, path, content, or commit message." });
      return;
    }

    const token = req.githubSession!.accessToken;
    if (!sha) {
      const refQuery = branch ? `?ref=${encodeURIComponent(branch)}` : "";
      const existing = await githubFetch(
        token,
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}${refQuery}`
      );
      if (existing.ok && existing.data && !Array.isArray(existing.data) && existing.data.sha) {
        sha = existing.data.sha;
      }
    }

    const writeRes = await githubFetch(
      token,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}`,
      {
        method: "PUT",
        body: JSON.stringify({
          message,
          content: Buffer.from(content, "utf8").toString("base64"),
          ...(branch ? { branch } : {}),
          ...(sha ? { sha } : {}),
        }),
      }
    );
    if (!writeRes.ok) {
      res.status(writeRes.status).json({ error: writeRes.data?.message || "Failed to write file." });
      return;
    }
    res.json({
      path: writeRes.data?.content?.path,
      sha: writeRes.data?.content?.sha,
      commitSha: writeRes.data?.commit?.sha,
      html_url: writeRes.data?.content?.html_url,
    });
  });

  app.delete("/api/github/repos/:owner/:repo/contents", requireGitHubSession, async (req: AuthenticatedRequest, res: Response) => {
    const owner = validateSlug(req.params.owner);
    const repo = validateSlug(req.params.repo);
    const rawPath = typeof req.body?.path === "string" ? req.body.path : "";
    const encodedPath = normalizeRepoPath(rawPath);
    const message = typeof req.body?.message === "string" ? req.body.message.trim() : "";
    const branchInput = typeof req.body?.branch === "string" ? req.body.branch.trim() : "";
    const branch = branchInput ? validateBranchName(branchInput) : null;
    let sha = typeof req.body?.sha === "string" ? req.body.sha.trim() : "";

    if (!owner || !repo || !encodedPath || !message || (branchInput && !branch)) {
      res.status(400).json({ error: "Missing or invalid repository, path, or commit message." });
      return;
    }

    const token = req.githubSession!.accessToken;
    if (!sha) {
      const refQuery = branch ? `?ref=${encodeURIComponent(branch)}` : "";
      const existing = await githubFetch(
        token,
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}${refQuery}`
      );
      if (!existing.ok || !existing.data || Array.isArray(existing.data) || !existing.data.sha) {
        res.status(existing.status === 200 ? 400 : existing.status).json({ error: "Target file not found for deletion." });
        return;
      }
      sha = existing.data.sha;
    }

    const delRes = await githubFetch(
      token,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}`,
      {
        method: "DELETE",
        body: JSON.stringify({
          message,
          sha,
          ...(branch ? { branch } : {}),
        }),
      }
    );
    if (!delRes.ok) {
      res.status(delRes.status).json({ error: delRes.data?.message || "Failed to delete file." });
      return;
    }
    res.json({ deleted: true, commitSha: delRes.data?.commit?.sha });
  });

  app.get("/api/github/repos/:owner/:repo/pulls", requireGitHubSession, async (req: AuthenticatedRequest, res: Response) => {
    const owner = validateSlug(req.params.owner);
    const repo = validateSlug(req.params.repo);
    if (!owner || !repo) {
      res.status(400).json({ error: "Invalid repository owner or name." });
      return;
    }
    const state = ["open", "closed", "all"].includes(String(req.query.state)) ? String(req.query.state) : "open";
    const result = await githubFetch(
      req.githubSession!.accessToken,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?state=${state}&per_page=30`
    );
    if (!result.ok) {
      res.status(result.status).json({ error: result.data?.message || "Failed to list pull requests." });
      return;
    }
    const pulls = Array.isArray(result.data)
      ? result.data.map((pr: any) => ({
          number: pr.number,
          title: pr.title,
          state: pr.state,
          draft: Boolean(pr.draft),
          user: pr.user?.login,
          head: pr.head?.ref,
          base: pr.base?.ref,
          html_url: pr.html_url,
          created_at: pr.created_at,
          updated_at: pr.updated_at,
        }))
      : [];
    res.json({ pulls });
  });

  app.get("/api/github/repos/:owner/:repo/pulls/:number", requireGitHubSession, async (req: AuthenticatedRequest, res: Response) => {
    const owner = validateSlug(req.params.owner);
    const repo = validateSlug(req.params.repo);
    const prNumber = validatePositiveInt(req.params.number);
    if (!owner || !repo || !prNumber) {
      res.status(400).json({ error: "Invalid repository or pull request number." });
      return;
    }
    const token = req.githubSession!.accessToken;
    const [prRes, filesRes] = await Promise.all([
      githubFetch(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${prNumber}`),
      githubFetch(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${prNumber}/files?per_page=50`),
    ]);
    if (!prRes.ok) {
      res.status(prRes.status).json({ error: prRes.data?.message || "Failed to fetch pull request." });
      return;
    }
    const pr = prRes.data;
    const files = filesRes.ok && Array.isArray(filesRes.data)
      ? filesRes.data.map((f: any) => ({
          filename: f.filename,
          status: f.status,
          additions: f.additions,
          deletions: f.deletions,
          patch: typeof f.patch === "string" ? f.patch.slice(0, 3000) : undefined,
        }))
      : [];
    res.json({
      number: pr.number,
      title: pr.title,
      body: pr.body ?? "",
      state: pr.state,
      draft: Boolean(pr.draft),
      mergeable: pr.mergeable,
      merged: Boolean(pr.merged),
      user: pr.user?.login,
      head: pr.head?.ref,
      base: pr.base?.ref,
      html_url: pr.html_url,
      files,
    });
  });

  app.post("/api/github/repos/:owner/:repo/pulls", requireGitHubSession, async (req: AuthenticatedRequest, res: Response) => {
    const owner = validateSlug(req.params.owner);
    const repo = validateSlug(req.params.repo);
    const title = typeof req.body?.title === "string" ? req.body.title.trim() : "";
    const head = validateBranchName(typeof req.body?.head === "string" ? req.body.head.trim() : "");
    const base = validateBranchName(typeof req.body?.base === "string" ? req.body.base.trim() : "");
    const body = typeof req.body?.body === "string" ? req.body.body : "";
    const draft = Boolean(req.body?.draft);
    if (!owner || !repo || !title || !head || !base) {
      res.status(400).json({ error: "Missing or invalid repository, title, head branch, or base branch." });
      return;
    }
    const prRes = await githubFetch(
      req.githubSession!.accessToken,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`,
      {
        method: "POST",
        body: JSON.stringify({ title, head, base, body, draft }),
      }
    );
    if (!prRes.ok) {
      res.status(prRes.status).json({ error: prRes.data?.message || "Failed to create pull request." });
      return;
    }
    res.status(201).json({
      number: prRes.data.number,
      title: prRes.data.title,
      state: prRes.data.state,
      head: prRes.data.head?.ref,
      base: prRes.data.base?.ref,
      html_url: prRes.data.html_url,
    });
  });

  app.patch("/api/github/repos/:owner/:repo/pulls/:number", requireGitHubSession, async (req: AuthenticatedRequest, res: Response) => {
    const owner = validateSlug(req.params.owner);
    const repo = validateSlug(req.params.repo);
    const prNumber = validatePositiveInt(req.params.number);
    if (!owner || !repo || !prNumber) {
      res.status(400).json({ error: "Invalid repository or pull request number." });
      return;
    }
    const payload: Record<string, string> = {};
    if (typeof req.body?.title === "string" && req.body.title.trim()) payload.title = req.body.title.trim();
    if (typeof req.body?.body === "string") payload.body = req.body.body;
    if (req.body?.state === "open" || req.body?.state === "closed") payload.state = req.body.state;
    if (typeof req.body?.base === "string") {
      const base = validateBranchName(req.body.base.trim());
      if (!base) {
        res.status(400).json({ error: "Invalid base branch name." });
        return;
      }
      payload.base = base;
    }
    const updateRes = await githubFetch(
      req.githubSession!.accessToken,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${prNumber}`,
      {
        method: "PATCH",
        body: JSON.stringify(payload),
      }
    );
    if (!updateRes.ok) {
      res.status(updateRes.status).json({ error: updateRes.data?.message || "Failed to update pull request." });
      return;
    }
    res.json({
      number: updateRes.data.number,
      title: updateRes.data.title,
      state: updateRes.data.state,
      html_url: updateRes.data.html_url,
    });
  });

  app.put("/api/github/repos/:owner/:repo/pulls/:number/merge", requireGitHubSession, async (req: AuthenticatedRequest, res: Response) => {
    const owner = validateSlug(req.params.owner);
    const repo = validateSlug(req.params.repo);
    const prNumber = validatePositiveInt(req.params.number);
    if (!owner || !repo || !prNumber) {
      res.status(400).json({ error: "Invalid repository or pull request number." });
      return;
    }
    const mergeMethod = ["merge", "squash", "rebase"].includes(req.body?.mergeMethod)
      ? req.body.mergeMethod
      : "merge";
    const commitTitle = typeof req.body?.commitTitle === "string" ? req.body.commitTitle.trim() : undefined;
    const commitMessage = typeof req.body?.commitMessage === "string" ? req.body.commitMessage.trim() : undefined;

    const mergeRes = await githubFetch(
      req.githubSession!.accessToken,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${prNumber}/merge`,
      {
        method: "PUT",
        body: JSON.stringify({
          merge_method: mergeMethod,
          ...(commitTitle ? { commit_title: commitTitle } : {}),
          ...(commitMessage ? { commit_message: commitMessage } : {}),
        }),
      }
    );
    if (!mergeRes.ok) {
      res.status(mergeRes.status).json({ error: mergeRes.data?.message || "Failed to merge pull request." });
      return;
    }
    res.json({
      merged: Boolean(mergeRes.data?.merged),
      sha: mergeRes.data?.sha,
      message: mergeRes.data?.message,
    });
  });

  app.post("/api/github/repos/:owner/:repo/pulls/:number/comments", requireGitHubSession, async (req: AuthenticatedRequest, res: Response) => {
    const owner = validateSlug(req.params.owner);
    const repo = validateSlug(req.params.repo);
    const prNumber = validatePositiveInt(req.params.number);
    const body = typeof req.body?.body === "string" ? req.body.body.trim() : "";
    if (!owner || !repo || !prNumber || !body) {
      res.status(400).json({ error: "Invalid repository, pull request number, or comment body." });
      return;
    }
    const commentRes = await githubFetch(
      req.githubSession!.accessToken,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${prNumber}/comments`,
      {
        method: "POST",
        body: JSON.stringify({ body }),
      }
    );
    if (!commentRes.ok) {
      res.status(commentRes.status).json({ error: commentRes.data?.message || "Failed to post PR comment." });
      return;
    }
    res.status(201).json({
      id: commentRes.data.id,
      html_url: commentRes.data.html_url,
    });
  });

  app.get("/api/github/repos/:owner/:repo/commits", requireGitHubSession, async (req: AuthenticatedRequest, res: Response) => {
    const owner = validateSlug(req.params.owner);
    const repo = validateSlug(req.params.repo);
    const shaInput = typeof req.query.sha === "string" ? req.query.sha.trim() : "";
    const sha = shaInput ? validateBranchName(shaInput) : null;
    if (!owner || !repo || (shaInput && !sha)) {
      res.status(400).json({ error: "Invalid repository or branch ref." });
      return;
    }
    const perPage = Math.min(30, Math.max(1, Number(req.query.per_page) || 10));
    const shaQuery = sha ? `&sha=${encodeURIComponent(sha)}` : "";
    const result = await githubFetch(
      req.githubSession!.accessToken,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits?per_page=${perPage}${shaQuery}`
    );
    if (!result.ok) {
      res.status(result.status).json({ error: result.data?.message || "Failed to list commits." });
      return;
    }
    const commits = Array.isArray(result.data)
      ? result.data.map((c: any) => ({
          sha: c.sha,
          message: c.commit?.message,
          author: c.commit?.author?.name || c.author?.login,
          date: c.commit?.author?.date,
          html_url: c.html_url,
        }))
      : [];
    res.json({ commits });
  });

  // --- Web Search & Webpage Browsing Routes (SSRF-protected) ---
  function isPrivateIp(ip: string): boolean {
    const normalized = ip.toLowerCase();
    if (normalized.startsWith("::ffff:")) {
      return isPrivateIp(normalized.slice("::ffff:".length));
    }
    if (net.isIPv4(normalized)) {
      const parts = normalized.split(".").map(Number);
      if (parts.length !== 4 || parts.some(n => Number.isNaN(n))) return true;
      const [a, b] = parts;
      if (a === 0 || a === 10 || a === 127) return true;
      if (a === 169 && b === 254) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 192 && b === 168) return true;
      if (a === 100 && b >= 64 && b <= 127) return true;
      return false;
    }
    if (net.isIPv6(normalized)) {
      if (normalized === "::1" || normalized === "::") return true;
      if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true;
      if (/^fe[89ab]/.test(normalized)) return true;
      return false;
    }
    return true;
  }

  async function validatePublicHttpUrl(rawUrl: string): Promise<URL> {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error("Invalid URL.");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("Only http and https URLs are allowed.");
    }
    if (parsed.username || parsed.password) {
      throw new Error("URLs with embedded credentials are not allowed.");
    }
    const host = parsed.hostname.toLowerCase();
    if (
      !host ||
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host.endsWith(".internal")
    ) {
      throw new Error("Private or local network hostnames are blocked.");
    }
    if (net.isIP(host)) {
      if (isPrivateIp(host)) throw new Error("Private IP addresses are blocked.");
      return parsed;
    }
    const records = await dns.lookup(host, { all: true });
    if (!records.length || records.some(r => isPrivateIp(r.address))) {
      throw new Error("Target host resolves to a restricted network address.");
    }
    return parsed;
  }

  async function resolveGoogleNewsUrl(rawUrl: string): Promise<string> {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.hostname !== "news.google.com" || !parsed.pathname.includes("/articles/")) {
        return rawUrl;
      }
      await validatePublicHttpUrl(rawUrl);
      const res = await fetch(rawUrl, {
        signal: AbortSignal.timeout(4500),
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
          "Accept-Language": "en-US,en;q=0.9",
        },
      });
      if (!res.ok) return rawUrl;
      const html = await res.text();
      const $ = cheerio.load(html);
      const datap = $("c-wiz[data-p]").first().attr("data-p");
      if (!datap) return rawUrl;
      const obj = JSON.parse(datap.replace("%.@.", '["garturlreq",'));
      const payload = [[["Fbv4je", JSON.stringify([...obj.slice(0, -6), ...obj.slice(-2)]), null, "generic"]]];
      const postRes = await fetch("https://news.google.com/_/DotsSplashUi/data/batchexecute", {
        method: "POST",
        signal: AbortSignal.timeout(4500),
        headers: {
          "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        },
        body: "f.req=" + encodeURIComponent(JSON.stringify(payload)),
      });
      if (!postRes.ok) return rawUrl;
      const text = await postRes.text();
      const line = text.split("\n\n")[1];
      if (!line) return rawUrl;
      const parsedBatch = JSON.parse(line);
      const inner = JSON.parse(parsedBatch?.[0]?.[2] ?? "[]");
      const targetUrl = typeof inner?.[1] === "string" ? inner[1] : "";
      if (targetUrl.startsWith("http://") || targetUrl.startsWith("https://")) {
        await validatePublicHttpUrl(targetUrl);
        return targetUrl;
      }
    } catch {
      // Keep original URL if resolution fails
    }
    return rawUrl;
  }

  async function safePublicFetch(rawUrl: string, maxRedirects = 4): Promise<{ response: globalThis.Response; finalUrl: string }> {
    let currentUrl = await resolveGoogleNewsUrl(rawUrl);
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const validated = await validatePublicHttpUrl(currentUrl);
      const response = await fetch(validated.toString(), {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(12000),
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
          "Accept": "text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
        },
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (!location) throw new Error("Redirect without location header.");
        currentUrl = new URL(location, validated).toString();
        continue;
      }
      return { response, finalUrl: validated.toString() };
    }
    throw new Error("Too many redirects.");
  }

  function decodeBingHref(href: string): string {
    try {
      const u = new URL(href, "https://www.bing.com");
      if (u.hostname.endsWith("bing.com") && u.pathname.startsWith("/ck/a")) {
        const encoded = u.searchParams.get("u");
        if (encoded && encoded.startsWith("a1")) {
          const b64 = encoded.slice(2).replace(/-/g, "+").replace(/_/g, "/");
          const decoded = Buffer.from(b64, "base64").toString("utf8");
          if (decoded.startsWith("http://") || decoded.startsWith("https://")) return decoded;
        }
      }
    } catch {
      // ignore decode failures
    }
    return href;
  }

  function extractQueryTerms(query: string): { phrases: string[]; tokens: string[] } {
    const phrases: string[] = [];
    const quoteRegex = /"([^"]{2,})"/g;
    let m: RegExpExecArray | null;
    while ((m = quoteRegex.exec(query)) !== null) {
      phrases.push(m[1].toLowerCase().trim());
    }
    const stopWords = new Set([
      "the", "and", "for", "with", "that", "this", "from", "are", "was", "were", "what", "when", "where", "who",
      "how", "why", "which", "about", "into", "over", "after", "before", "between", "under", "news", "latest",
      "today", "todays", "today's", "current", "headlines", "headline", "top", "stories", "breaking", "events",
      "benchmarks", "benchmark", "model", "models", "compare", "comparison", "info", "information"
    ]);
    const cleaned = query.replace(/"/g, " ").toLowerCase();
    const rawTokens = cleaned.split(/[^a-z0-9.+-]+/).filter(Boolean);
    const tokens = Array.from(
      new Set(rawTokens.filter(t => (t.length >= 2 || /^\d+$/.test(t)) && !stopWords.has(t)))
    );
    return { phrases, tokens };
  }

  function scoreSearchResult(
    item: { title: string; url: string; snippet: string; source: "gnews" | "bing" | "wiki" | "github" },
    terms: { phrases: string[]; tokens: string[] }
  ): number {
    const titleLower = item.title.toLowerCase();
    const bodyLower = `${item.title} ${item.snippet} ${item.url}`.toLowerCase();
    let score = 0;

    for (const phrase of terms.phrases) {
      if (bodyLower.includes(phrase)) score += 10;
    }

    let matchedTokens = 0;
    for (const tok of terms.tokens) {
      if (titleLower.includes(tok)) {
        score += 4;
        matchedTokens++;
      } else if (bodyLower.includes(tok)) {
        score += 2;
        matchedTokens++;
      }
    }

    if (terms.tokens.length > 0 && matchedTokens === 0 && terms.phrases.length === 0) {
      return -100;
    }
    if (terms.tokens.length > 1 && matchedTokens === 0) {
      return -100;
    }

    if (item.source === "bing") {
      try {
        const u = new URL(item.url);
        if ((u.pathname === "/" || u.pathname === "") && matchedTokens <= 1) {
          score -= 3;
        }
      } catch {
        // ignore
      }
    }

    return score + (item.source === "gnews" ? 1 : 0);
  }

  app.post("/api/web/search", async (req: Request, res: Response) => {
    const query = typeof req.body?.query === "string" ? req.body.query.trim() : "";
    if (!query || query.length > 400) {
      res.status(400).json({ error: "Please provide a valid search query (1-400 characters)." });
      return;
    }
    const maxResults = Math.min(10, Math.max(1, Number(req.body?.limit) || 6));

    const genericTopic = query
      .replace(/\b(latest|today|today's|todays|current|news|headlines|headline|top|stories|breaking|events|202\d|january|february|march|april|may|june|july|august|september|october|november|december|\d{1,2})\b/gi, " ")
      .replace(/\s+/g, " ")
      .trim();
    const isGenericHeadlineRequest =
      /\b(news|headline|headlines|breaking|current events|top stories)\b/i.test(query) && !genericTopic;

    const terms = extractQueryTerms(query);
    type Candidate = { title: string; url: string; snippet: string; source: "gnews" | "bing" | "wiki" | "github" };
    const candidates: Candidate[] = [];

    const fetchGoogleNewsRss = async (rssQuery: string) => {
      const rssUrl = rssQuery
        ? `https://news.google.com/rss/search?q=${encodeURIComponent(rssQuery)}&hl=en-US&gl=US&ceid=US:en`
        : "https://news.google.com/rss?hl=en-US&gl=US&ceid=US:en";
      const rssRes = await fetch(rssUrl, {
        signal: AbortSignal.timeout(8000),
        headers: { "User-Agent": "Mozilla/5.0" },
      });
      if (!rssRes.ok) return [] as Candidate[];
      const xml = await rssRes.text();
      const $ = cheerio.load(xml, { xmlMode: true });
      const list: Candidate[] = [];
      $("item").each((_idx, el) => {
        if (list.length >= 16) return;
        const title = $(el).find("title").first().text().trim();
        const url = $(el).find("link").first().text().trim();
        const source = $(el).find("source").first().text().trim();
        const pubDate = $(el).find("pubDate").first().text().trim();
        if (title && url.startsWith("http")) {
          list.push({
            title,
            url,
            snippet: [source, pubDate].filter(Boolean).join(" · "),
            source: "gnews",
          });
        }
      });
      return list;
    };

    const fetchBingSearch = async (bingQuery: string) => {
      const bingUrl = `https://www.bing.com/search?q=${encodeURIComponent(bingQuery)}&setlang=en-US&cc=US&mkt=en-US&count=10`;
      const bingRes = await fetch(bingUrl, {
        signal: AbortSignal.timeout(8000),
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
          "Accept-Language": "en-US,en;q=0.9",
          "Cookie": "SRCHHPGUSR=SRCHLANG=en; _EDGE_S=mkt=en-us&ui=en-us",
        },
      });
      if (!bingRes.ok) return [] as Candidate[];
      const html = await bingRes.text();
      const $ = cheerio.load(html);
      const list: Candidate[] = [];
      $("li.b_algo").each((_idx, el) => {
        if (list.length >= 10) return;
        const anchor = $(el).find("h2 a").first();
        const title = anchor.text().trim();
        const rawHref = anchor.attr("href") || "";
        const url = decodeBingHref(rawHref);
        const snippet = $(el).find(".b_caption p, .b_snippet").first().text().trim();
        if (title && (url.startsWith("http://") || url.startsWith("https://"))) {
          list.push({ title, url, snippet, source: "bing" });
        }
      });
      return list;
    };

    if (isGenericHeadlineRequest) {
      try {
        const gnews = await fetchGoogleNewsRss("");
        candidates.push(...gnews);
      } catch {
        // ignore
      }
    } else {
      const [gnewsRes, bingRes] = await Promise.allSettled([
        fetchGoogleNewsRss(query),
        fetchBingSearch(query),
      ]);
      if (gnewsRes.status === "fulfilled") candidates.push(...gnewsRes.value);
      if (bingRes.status === "fulfilled") candidates.push(...bingRes.value);

      // If quoted query yielded nothing in Google News RSS, retry unquoted
      if ((gnewsRes.status !== "fulfilled" || gnewsRes.value.length === 0) && query.includes('"')) {
        try {
          const unquoted = query.replace(/"/g, " ").replace(/\s+/g, " ").trim();
          if (unquoted) {
            candidates.push(...(await fetchGoogleNewsRss(unquoted)));
          }
        } catch {
          // ignore
        }
      }
    }

    // Score, filter unrelated spam/junk, and deduplicate
    const scored = candidates
      .map(c => ({ item: c, score: isGenericHeadlineRequest ? 1 : scoreSearchResult(c, terms) }))
      .filter(entry => entry.score >= 0)
      .sort((a, b) => b.score - a.score);

    const picked: Candidate[] = [];
    const seenTitles = new Set<string>();
    const seenUrls = new Set<string>();
    for (const { item } of scored) {
      if (picked.length >= maxResults) break;
      const normTitle = item.title.toLowerCase().replace(/\s+/g, " ").trim();
      if (seenUrls.has(item.url) || seenTitles.has(normTitle)) continue;
      seenUrls.add(item.url);
      seenTitles.add(normTitle);
      picked.push(item);
    }

    // Fallbacks if still empty (Wikipedia API + GitHub Repositories)
    if (picked.length === 0) {
      const unquoted = query.replace(/"/g, " ").replace(/\s+/g, " ").trim();
      const [wpRes, ghRes] = await Promise.allSettled([
        fetch(
          `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(unquoted)}&srlimit=${maxResults}&format=json`,
          { signal: AbortSignal.timeout(6000), headers: { "User-Agent": "ErgoHarness/1.0 (+https://github.com/srcpolygot-eng/Ergo)" } }
        ).then(r => (r.ok ? r.json() : null)),
        fetch(
          `https://api.github.com/search/repositories?q=${encodeURIComponent(unquoted)}&per_page=${Math.min(5, maxResults)}`,
          { signal: AbortSignal.timeout(6000), headers: { "User-Agent": "ErgoHarness/1.0" } }
        ).then(r => (r.ok ? r.json() : null)),
      ]);

      if (wpRes.status === "fulfilled" && Array.isArray(wpRes.value?.query?.search)) {
        for (const item of wpRes.value.query.search) {
          if (picked.length >= maxResults) break;
          const title = String(item.title || "").trim();
          if (!title) continue;
          const snippet = cheerio.load(`<div>${String(item.snippet || "")}</div>`).text().trim();
          picked.push({
            title,
            url: `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, "_"))}`,
            snippet,
            source: "wiki",
          });
        }
      }

      if (ghRes.status === "fulfilled" && Array.isArray(ghRes.value?.items)) {
        for (const repo of ghRes.value.items) {
          if (picked.length >= maxResults) break;
          if (!repo?.full_name || !repo?.html_url) continue;
          picked.push({
            title: String(repo.full_name),
            url: String(repo.html_url),
            snippet: String(repo.description || "").trim(),
            source: "github",
          });
        }
      }
    }

    // Resolve Google News wrapper links to real publisher URLs in parallel
    const resolvedResults = await Promise.all(
      picked.map(async (item) => {
        const finalUrl = item.url.includes("news.google.com/rss/articles/")
          ? await resolveGoogleNewsUrl(item.url)
          : item.url;
        return {
          title: item.title,
          url: finalUrl,
          snippet: item.snippet,
        };
      })
    );

    res.json({ query, results: resolvedResults });
  });

  app.post("/api/web/browse", async (req: Request, res: Response) => {
    const rawUrl = typeof req.body?.url === "string" ? req.body.url.trim() : "";
    if (!rawUrl) {
      res.status(400).json({ error: "Please provide a URL to browse." });
      return;
    }

    try {
      const { response, finalUrl } = await safePublicFetch(rawUrl);
      if (!response.ok) {
        res.status(502).json({ error: `Page returned HTTP ${response.status}.` });
        return;
      }

      const contentType = (response.headers.get("content-type") || "").toLowerCase();
      const rawText = (await response.text()).slice(0, 1_500_000);

      if (contentType.includes("application/json")) {
        res.json({
          url: finalUrl,
          title: finalUrl,
          description: "",
          content: rawText.slice(0, 10000),
          links: [],
        });
        return;
      }

      if (!contentType.includes("text/html") && !contentType.includes("application/xhtml")) {
        res.json({
          url: finalUrl,
          title: finalUrl,
          description: "",
          content: rawText.slice(0, 10000),
          links: [],
        });
        return;
      }

      const $ = cheerio.load(rawText);
      const title = $("title").first().text().trim() || $("h1").first().text().trim() || finalUrl;
      const description =
        $('meta[name="description"]').attr("content")?.trim() ||
        $('meta[property="og:description"]').attr("content")?.trim() ||
        "";

      $("script, style, noscript, svg, iframe, template, nav, footer, aside").remove();
      const mainContainer = $("main, article, [role='main']").first();
      const targetRoot = mainContainer.length ? mainContainer : $("body");

      const content = targetRoot
        .text()
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .replace(/[ \t]{2,}/g, " ")
        .trim()
        .slice(0, 10000);

      const links: Array<{ text: string; url: string }> = [];
      const seen = new Set<string>();
      targetRoot.find("a[href]").each((_idx, el) => {
        if (links.length >= 12) return;
        const href = $(el).attr("href")?.trim() || "";
        const text = $(el).text().replace(/\s+/g, " ").trim();
        if (!href || !text || href.startsWith("#") || href.startsWith("javascript:")) return;
        try {
          const resolved = new URL(href, finalUrl).toString();
          if ((resolved.startsWith("http://") || resolved.startsWith("https://")) && !seen.has(resolved)) {
            seen.add(resolved);
            links.push({ text: text.slice(0, 80), url: resolved });
          }
        } catch {
          // ignore malformed links
        }
      });

      res.json({ url: finalUrl, title, description, content, links });
    } catch (e: any) {
      res.status(400).json({ error: e?.message || "Could not fetch that webpage." });
    }
  });

  // --- PDF Text Extraction Route ---
  app.post(
    "/api/files/extract-pdf",
    express.raw({ type: ["application/pdf", "application/octet-stream"], limit: "15mb" }),
    async (req: Request, res: Response) => {
      const buf = req.body;
      if (!Buffer.isBuffer(buf) || buf.length < 5) {
        res.status(400).json({ error: "Please upload a valid PDF file." });
        return;
      }
      if (buf.subarray(0, 5).toString("ascii") !== "%PDF-") {
        res.status(400).json({ error: "File does not appear to be a valid PDF document." });
        return;
      }
      try {
        const result = await extractText(new Uint8Array(buf), { mergePages: true });
        const text = typeof result.text === "string" ? result.text.trim() : "";
        res.json({
          totalPages: result.totalPages ?? 1,
          text: text.slice(0, 100000),
          truncated: text.length > 100000,
        });
      } catch (e: any) {
        res.status(422).json({ error: e?.message || "Could not extract text from PDF." });
      }
    }
  );

  // --- AI Connection, Encrypted Secrets Vault, Model Discovery & 30 RPM Rate Limiter ---
  app.get("/api/ai/config", (_req: Request, res: Response) => {
    const config = aiVault.getPublic();
    res.json({
      config,
      usage: aiRateLimiter.snapshot(config.modelSettings, config.connectionMode),
      maxApiKeyRpm: MAX_API_KEY_RPM,
    });
  });

  app.post("/api/ai/config", async (req: Request, res: Response) => {
    try {
      const body = req.body ?? {};
      if (typeof body.customBaseUrl === "string" && body.customBaseUrl.trim()) {
        await validatePublicHttpUrl(body.customBaseUrl.trim());
      }
      if (typeof body.acpSettings?.endpointUrl === "string" && body.acpSettings.endpointUrl.trim()) {
        await validatePublicHttpUrl(body.acpSettings.endpointUrl.trim());
      }
      const config = aiVault.updateConfig({
        connectionMode: body.connectionMode,
        apiProvider: body.apiProvider,
        customBaseUrl: body.customBaseUrl,
        modelSettings: body.modelSettings,
        acpSettings: body.acpSettings,
      });
      res.json({
        config,
        usage: aiRateLimiter.snapshot(config.modelSettings, config.connectionMode),
        maxApiKeyRpm: MAX_API_KEY_RPM,
      });
    } catch (e: any) {
      res.status(400).json({ error: e?.message || "Invalid AI configuration." });
    }
  });

  app.post("/api/ai/secrets", (req: Request, res: Response) => {
    const target = String(req.body?.target || "").trim();
    const secret = typeof req.body?.secret === "string" ? req.body.secret.trim() : "";
    if (!["google", "nvidia", "openai_compatible", "acp"].includes(target)) {
      res.status(400).json({ error: "Invalid secret target." });
      return;
    }
    if (!secret || secret.length > 1000) {
      res.status(400).json({ error: "Please provide a valid API key or token secret." });
      return;
    }
    const config = aiVault.setSecret(target as "google" | "nvidia" | "openai_compatible" | "acp", secret);
    res.json({
      config,
      usage: aiRateLimiter.snapshot(config.modelSettings, config.connectionMode),
      maxApiKeyRpm: MAX_API_KEY_RPM,
    });
  });

  app.delete("/api/ai/secrets/:target", (req: Request, res: Response) => {
    const target = String(req.params.target || "").trim();
    if (!["google", "nvidia", "openai_compatible", "acp"].includes(target)) {
      res.status(400).json({ error: "Invalid secret target." });
      return;
    }
    const config = aiVault.clearSecret(target as "google" | "nvidia" | "openai_compatible" | "acp");
    res.json({
      config,
      usage: aiRateLimiter.snapshot(config.modelSettings, config.connectionMode),
      maxApiKeyRpm: MAX_API_KEY_RPM,
    });
  });

  app.get("/api/ai/models", async (req: Request, res: Response) => {
    try {
      const modeParam = typeof req.query.mode === "string" ? req.query.mode : undefined;
      const providerParam = typeof req.query.provider === "string" ? req.query.provider : undefined;
      const mode = modeParam === "api_key" || modeParam === "acp" ? (modeParam as ConnectionMode) : undefined;
      const provider =
        providerParam === "google" || providerParam === "nvidia" || providerParam === "openai_compatible"
          ? (providerParam as ApiProvider)
          : undefined;
      const models = await discoverModels(validatePublicHttpUrl, mode, provider);
      res.json({ models });
    } catch (e: any) {
      res.status(400).json({ error: e?.message || "Could not load available models." });
    }
  });

  app.get("/api/ai/usage", (_req: Request, res: Response) => {
    const config = aiVault.getPublic();
    res.json({
      usage: aiRateLimiter.snapshot(config.modelSettings, config.connectionMode),
      maxApiKeyRpm: MAX_API_KEY_RPM,
    });
  });

  app.post("/api/ai/usage/reset", (_req: Request, res: Response) => {
    aiRateLimiter.resetDaily();
    const config = aiVault.getPublic();
    res.json({
      usage: aiRateLimiter.snapshot(config.modelSettings, config.connectionMode),
    });
  });

  app.post("/api/ai/chat", async (req: Request, res: Response) => {
    await handleChatStreamRequest(req, res, validatePublicHttpUrl);
  });

  app.use("/api", (_req: Request, res: Response) => {
    res.status(404).json({ error: "API route not found." });
  });

  // --- Vite Dev Middleware / Static Production Assets ---
  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.join(__dirname, "dist");
    app.use(express.static(distDir));
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (req.method !== "GET" || req.path.startsWith("/api/") || req.path.startsWith("/auth/")) {
        next();
        return;
      }
      res.sendFile(path.join(distDir, "index.html"));
    });
  }

  app.listen(PORT, HOST, () => {
    console.log(`Ergo Harness listening on http://${HOST}:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
