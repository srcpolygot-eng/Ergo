import { useEffect, useState } from "react";
import { Check, Copy, ExternalLink, GitBranch, GitMerge, GitPullRequest, Github, KeyRound, Lock, LogOut, RefreshCw, Search, ShieldCheck, Trash2, X } from "lucide-react";
import type { GitHubBranch, GitHubPull, GitHubRepo, GitHubUser } from "./githubAgent";
import { parseJsonResponse } from "./safeJson";

type Props = {
  open: boolean;
  onClose: () => void;
  configured: boolean;
  oauthSource: "env" | "vault" | "none";
  clientIdMasked: string;
  callbackUrl: string;
  githubUser: GitHubUser | null;
  githubScope: string | null;
  sessionToken: string | null;
  activeRepo: GitHubRepo | null;
  onSelectRepo: (repo: GitHubRepo | null) => void;
  onConnect: () => void;
  onConnectWithToken: (token: string) => Promise<void>;
  onSaveOAuthConfig: (clientId: string, clientSecret: string) => Promise<void>;
  onClearOAuthConfig: () => Promise<void>;
  onDisconnect: () => void;
  connecting: boolean;
  authError: string;
};

export default function GitHubModal({
  open,
  onClose,
  configured,
  oauthSource,
  clientIdMasked,
  callbackUrl,
  githubUser,
  githubScope,
  sessionToken,
  activeRepo,
  onSelectRepo,
  onConnect,
  onConnectWithToken,
  onSaveOAuthConfig,
  onClearOAuthConfig,
  onDisconnect,
  connecting,
  authError,
}: Props) {
  const [repos, setRepos] = useState<GitHubRepo[]>([]);
  const [branches, setBranches] = useState<GitHubBranch[]>([]);
  const [pulls, setPulls] = useState<GitHubPull[]>([]);
  const [search, setSearch] = useState("");
  const [loadingRepos, setLoadingRepos] = useState(false);
  const [loadingDetails, setLoadingDetails] = useState(false);
  const [copiedCallback, setCopiedCallback] = useState(false);
  const [tab, setTab] = useState<"repos" | "branches" | "pulls">("repos");
  const [panelError, setPanelError] = useState("");
  const [panelSuccess, setPanelSuccess] = useState("");
  const [mergingPr, setMergingPr] = useState<number | null>(null);
  const [connectMethod, setConnectMethod] = useState<"oauth" | "token">("oauth");
  const [clientIdInput, setClientIdInput] = useState("");
  const [clientSecretInput, setClientSecretInput] = useState("");
  const [patInput, setPatInput] = useState("");
  const [savingConfig, setSavingConfig] = useState(false);

  useEffect(() => {
    if (!open || !sessionToken) return;
    loadRepos();
  }, [open, sessionToken]);

  useEffect(() => {
    if (!open || !sessionToken || !activeRepo) {
      setBranches([]);
      setPulls([]);
      return;
    }
    loadRepoDetails(activeRepo);
  }, [open, sessionToken, activeRepo?.full_name]);

  async function loadRepos() {
    if (!sessionToken) return;
    setLoadingRepos(true);
    setPanelError("");
    try {
      const res = await fetch("/api/github/repos?per_page=50&sort=updated", {
        headers: { Authorization: `Bearer ${sessionToken}` },
      });
      const data = await parseJsonResponse(res);
      if (!res.ok) throw new Error(data?.error || "Failed to load repositories.");
      setRepos(Array.isArray(data.repos) ? data.repos : []);
    } catch (e: any) {
      setPanelError(e?.message || "Could not load GitHub repositories.");
    } finally {
      setLoadingRepos(false);
    }
  }

  async function loadRepoDetails(repo: GitHubRepo) {
    if (!sessionToken) return;
    setLoadingDetails(true);
    setPanelError("");
    try {
      const [bRes, pRes] = await Promise.all([
        fetch(`/api/github/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/branches`, {
          headers: { Authorization: `Bearer ${sessionToken}` },
        }),
        fetch(`/api/github/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/pulls?state=open`, {
          headers: { Authorization: `Bearer ${sessionToken}` },
        }),
      ]);
      const bData = await parseJsonResponse(bRes);
      const pData = await parseJsonResponse(pRes);
      if (bRes.ok) setBranches(Array.isArray(bData.branches) ? bData.branches : []);
      if (pRes.ok) setPulls(Array.isArray(pData.pulls) ? pData.pulls : []);
    } catch (e: any) {
      setPanelError(e?.message || "Could not load branches and pull requests.");
    } finally {
      setLoadingDetails(false);
    }
  }

  async function quickMergePr(prNumber: number) {
    if (!sessionToken || !activeRepo) return;
    setMergingPr(prNumber);
    setPanelError("");
    try {
      const res = await fetch(
        `/api/github/repos/${encodeURIComponent(activeRepo.owner)}/${encodeURIComponent(activeRepo.name)}/pulls/${prNumber}/merge`,
        {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${sessionToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ mergeMethod: "merge" }),
        }
      );
      const data = await parseJsonResponse(res);
      if (!res.ok) throw new Error(data?.error || "Failed to merge pull request.");
      await loadRepoDetails(activeRepo);
    } catch (e: any) {
      setPanelError(e?.message || "Could not merge pull request.");
    } finally {
      setMergingPr(null);
    }
  }

  async function copyCallback() {
    await navigator.clipboard?.writeText(callbackUrl);
    setCopiedCallback(true);
    window.setTimeout(() => setCopiedCallback(false), 1500);
  }

  if (!open) return null;

  const filteredRepos = repos.filter(r =>
    r.full_name.toLowerCase().includes(search.trim().toLowerCase()) ||
    r.description.toLowerCase().includes(search.trim().toLowerCase())
  );

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="GitHub Authorization">
      <div className="modal-card">
        <div className="modal-header">
          <div className="modal-title-row">
            <span className="github-badge"><Github size={18} /></span>
            <div>
              <h2>GitHub Authorization</h2>
              <p>Connect repositories, branches, files, and pull requests for Agent mode</p>
            </div>
          </div>
          <button className="icon-btn" onClick={onClose} aria-label="Close GitHub panel">
            <X size={19} />
          </button>
        </div>

        <div className="modal-body">
          {(authError || panelError) && (
            <div className="error-banner">
              <span>{authError || panelError}</span>
              <button onClick={() => setPanelError("")} aria-label="Dismiss error"><X size={14} /></button>
            </div>
          )}
          {panelSuccess && (
            <div className="settings-success-banner">
              <Check size={14} />
              <span>{panelSuccess}</span>
            </div>
          )}

          {!githubUser ? (
            <div className="gh-connect-box">
              <div className="gh-connect-info">
                <strong>Authorize Ergo Agent</strong>
                <p>
                  Grant <code>repo</code> and <code>read:user</code> scopes so the Agent can inspect repositories,
                  edit files, create branches, open PRs, and merge branches on your behalf.
                </p>
              </div>

              <div className="gh-tabs">
                <button
                  type="button"
                  className={connectMethod === "oauth" ? "active" : ""}
                  onClick={() => { setConnectMethod("oauth"); setPanelError(""); }}
                >
                  <Github size={14} /> GitHub OAuth App
                </button>
                <button
                  type="button"
                  className={connectMethod === "token" ? "active" : ""}
                  onClick={() => { setConnectMethod("token"); setPanelError(""); }}
                >
                  <KeyRound size={14} /> Personal Access Token
                </button>
              </div>

              {connectMethod === "oauth" ? (
                <>
                  <div className="gh-setup-note">
                    <div className="secret-vault-head" style={{ marginBottom: 6 }}>
                      <div>
                        <strong>
                          {configured
                            ? `OAuth Ready (${oauthSource === "env" ? "env" : `Client ID ${clientIdMasked}`})`
                            : "OAuth App Setup"}
                        </strong>
                        <span>
                          Register this Authorization Callback URL in your GitHub OAuth App settings:
                        </span>
                      </div>
                      {configured && oauthSource === "vault" && (
                        <button
                          type="button"
                          className="gh-disconnect-btn"
                          onClick={async () => {
                            setSavingConfig(true);
                            setPanelError("");
                            setPanelSuccess("");
                            try {
                              await onClearOAuthConfig();
                              setPanelSuccess("Saved GitHub OAuth credentials cleared.");
                            } catch (e: any) {
                              setPanelError(e?.message || "Failed to clear credentials.");
                            } finally {
                              setSavingConfig(false);
                            }
                          }}
                          disabled={savingConfig}
                        >
                          <Trash2 size={13} /> Clear
                        </button>
                      )}
                    </div>
                    <div className="callback-copy-row">
                      <code>{callbackUrl}</code>
                      <button type="button" className="mini-btn" onClick={copyCallback}>
                        {copiedCallback ? <Check size={13} /> : <Copy size={13} />}
                        {copiedCallback ? "Copied" : "Copy"}
                      </button>
                    </div>

                    {!configured && (
                      <div className="acp-form" style={{ marginTop: 10 }}>
                        <div className="field-grid-2">
                          <div className="field-block">
                            <label htmlFor="gh-client-id">Client ID</label>
                            <input
                              id="gh-client-id"
                              type="text"
                              value={clientIdInput}
                              onChange={e => setClientIdInput(e.target.value)}
                              placeholder="Ov23li..."
                              autoComplete="off"
                            />
                          </div>
                          <div className="field-block">
                            <label htmlFor="gh-client-secret">Client Secret</label>
                            <input
                              id="gh-client-secret"
                              type="password"
                              value={clientSecretInput}
                              onChange={e => setClientSecretInput(e.target.value)}
                              placeholder="GitHub OAuth Client Secret"
                              autoComplete="off"
                            />
                          </div>
                        </div>
                        <button
                          type="button"
                          className="mini-btn"
                          style={{ alignSelf: "flex-start" }}
                          disabled={savingConfig || !clientIdInput.trim() || !clientSecretInput.trim()}
                          onClick={async () => {
                            setSavingConfig(true);
                            setPanelError("");
                            setPanelSuccess("");
                            try {
                              await onSaveOAuthConfig(clientIdInput.trim(), clientSecretInput.trim());
                              setClientIdInput("");
                              setClientSecretInput("");
                              setPanelSuccess("OAuth Client ID & Secret saved encrypted on server. Click Connect GitHub Account below.");
                            } catch (e: any) {
                              setPanelError(e?.message || "Could not save GitHub OAuth credentials.");
                            } finally {
                              setSavingConfig(false);
                            }
                          }}
                        >
                          <ShieldCheck size={13} /> Save OAuth App Credentials
                        </button>
                      </div>
                    )}
                  </div>

                  <button
                    type="button"
                    className="gh-primary-btn"
                    onClick={onConnect}
                    disabled={connecting || !configured}
                  >
                    <Github size={17} />
                    {connecting ? "Waiting for GitHub..." : "Connect GitHub Account"}
                  </button>
                </>
              ) : (
                <div className="secret-vault-box">
                  <div className="secret-vault-head">
                    <div>
                      <strong>Connect with GitHub Personal Access Token</strong>
                      <span>
                        Use a classic or fine-grained token with <code>repo</code> / <code>read:user</code> access. Held in memory for this session only.
                      </span>
                    </div>
                  </div>
                  <div className="field-inline">
                    <input
                      type="password"
                      value={patInput}
                      onChange={e => setPatInput(e.target.value)}
                      placeholder="ghp_... or github_pat_..."
                      autoComplete="off"
                    />
                    <button
                      type="button"
                      className="gh-primary-btn compact"
                      disabled={connecting || !patInput.trim()}
                      onClick={async () => {
                        setPanelError("");
                        setPanelSuccess("");
                        try {
                          await onConnectWithToken(patInput.trim());
                          setPatInput("");
                        } catch (e: any) {
                          setPanelError(e?.message || "Could not verify token.");
                        }
                      }}
                    >
                      <KeyRound size={14} />
                      {connecting ? "Verifying..." : "Connect Token"}
                    </button>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <>
              <div className="gh-profile-bar">
                <div className="gh-user-meta">
                  <img src={githubUser.avatar_url} alt={githubUser.login} className="gh-avatar" />
                  <div>
                    <div className="gh-user-name">
                      <strong>{githubUser.name || githubUser.login}</strong>
                      <a href={githubUser.html_url} target="_blank" rel="noopener noreferrer">
                        @{githubUser.login} <ExternalLink size={12} />
                      </a>
                    </div>
                    <span className="gh-scope-label">Scopes: {githubScope || "repo, read:user"}</span>
                  </div>
                </div>
                <button type="button" className="gh-disconnect-btn" onClick={onDisconnect}>
                  <LogOut size={14} /> Disconnect
                </button>
              </div>

              <div className="gh-tabs">
                <button
                  type="button"
                  className={tab === "repos" ? "active" : ""}
                  onClick={() => setTab("repos")}
                >
                  Repositories ({repos.length})
                </button>
                <button
                  type="button"
                  className={tab === "branches" ? "active" : ""}
                  onClick={() => setTab("branches")}
                  disabled={!activeRepo}
                >
                  <GitBranch size={14} /> Branches ({branches.length})
                </button>
                <button
                  type="button"
                  className={tab === "pulls" ? "active" : ""}
                  onClick={() => setTab("pulls")}
                  disabled={!activeRepo}
                >
                  <GitPullRequest size={14} /> Open PRs ({pulls.length})
                </button>
              </div>

              {tab === "repos" && (
                <div className="gh-tab-panel">
                  <div className="gh-search-row">
                    <div className="gh-search-input">
                      <Search size={15} />
                      <input
                        type="text"
                        value={search}
                        onChange={e => setSearch(e.target.value)}
                        placeholder="Filter repositories..."
                      />
                    </div>
                    <button type="button" className="mini-btn" onClick={loadRepos} disabled={loadingRepos}>
                      <RefreshCw size={13} className={loadingRepos ? "spin" : ""} /> Refresh
                    </button>
                  </div>

                  <div className="gh-list">
                    {loadingRepos && repos.length === 0 ? (
                      <div className="gh-empty">Loading repositories...</div>
                    ) : filteredRepos.length === 0 ? (
                      <div className="gh-empty">No matching repositories found.</div>
                    ) : (
                      filteredRepos.map(r => {
                        const selected = activeRepo?.full_name === r.full_name;
                        return (
                          <div key={r.id} className={`gh-item ${selected ? "selected" : ""}`}>
                            <button
                              type="button"
                              className="gh-item-main"
                              onClick={() => onSelectRepo(selected ? null : r)}
                            >
                              <div className="gh-item-title">
                                <span>{r.full_name}</span>
                                {r.private && <span className="gh-tag"><Lock size={11} /> Private</span>}
                                <span className="gh-tag">{r.default_branch}</span>
                              </div>
                              {r.description && <p>{r.description}</p>}
                            </button>
                            <a
                              href={r.html_url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="icon-btn"
                              aria-label={`Open ${r.full_name} on GitHub`}
                            >
                              <ExternalLink size={15} />
                            </a>
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              )}

              {tab === "branches" && activeRepo && (
                <div className="gh-tab-panel">
                  <div className="gh-panel-subhead">
                    <span>Branches in <strong>{activeRepo.full_name}</strong></span>
                    <button type="button" className="mini-btn" onClick={() => loadRepoDetails(activeRepo)} disabled={loadingDetails}>
                      <RefreshCw size={13} className={loadingDetails ? "spin" : ""} /> Refresh
                    </button>
                  </div>
                  <div className="gh-list">
                    {branches.length === 0 ? (
                      <div className="gh-empty">No branches loaded.</div>
                    ) : (
                      branches.map(b => (
                        <div key={b.name} className="gh-item">
                          <div className="gh-item-main">
                            <div className="gh-item-title">
                              <GitBranch size={14} />
                              <span>{b.name}</span>
                              {b.name === activeRepo.default_branch && <span className="gh-tag">default</span>}
                              {b.protected && <span className="gh-tag">protected</span>}
                            </div>
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}

              {tab === "pulls" && activeRepo && (
                <div className="gh-tab-panel">
                  <div className="gh-panel-subhead">
                    <span>Open Pull Requests in <strong>{activeRepo.full_name}</strong></span>
                    <button type="button" className="mini-btn" onClick={() => loadRepoDetails(activeRepo)} disabled={loadingDetails}>
                      <RefreshCw size={13} className={loadingDetails ? "spin" : ""} /> Refresh
                    </button>
                  </div>
                  <div className="gh-list">
                    {pulls.length === 0 ? (
                      <div className="gh-empty">No open pull requests.</div>
                    ) : (
                      pulls.map(pr => (
                        <div key={pr.number} className="gh-item">
                          <div className="gh-item-main">
                            <div className="gh-item-title">
                              <GitPullRequest size={14} />
                              <span>#{pr.number} {pr.title}</span>
                            </div>
                            <p>{pr.head} → {pr.base} · by @{pr.user}</p>
                          </div>
                          <button
                            type="button"
                            className="mini-btn"
                            onClick={() => quickMergePr(pr.number)}
                            disabled={mergingPr === pr.number}
                          >
                            <GitMerge size={13} />
                            {mergingPr === pr.number ? "Merging..." : "Merge"}
                          </button>
                          <a
                            href={pr.html_url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="icon-btn"
                            aria-label={`Open PR #${pr.number} on GitHub`}
                          >
                            <ExternalLink size={15} />
                          </a>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
