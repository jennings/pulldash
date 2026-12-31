import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useCallback,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useQuery } from "@tanstack/react-query";
import { Octokit } from "@octokit/core";
import { retry } from "@octokit/plugin-retry";
import type { components } from "@octokit/openapi-types";
import { useAuth } from "./auth";
import { setOctokit } from "../lib/github-client";
import { queryClient } from "../lib/query-client";
import { queries } from "../lib/queries";
import { setLastViewed } from "../lib/waiting-prs";
import { markSelfActivity, consumeSelfActivity } from "../lib/notifications";

// Retries transient failures (5xx, network errors, rate limits) with backoff
const RetryOctokit = Octokit.plugin(retry);

export type UserTeam = { org: string; slug: string };
let userTeamsCache: UserTeam[] | null = null;
const teamListeners = new Set<() => void>();

export function getCachedTeams(): UserTeam[] {
  return userTeamsCache ?? [];
}

export function subscribeTeams(cb: () => void): () => void {
  teamListeners.add(cb);
  return () => {
    teamListeners.delete(cb);
  };
}

// Re-export types
// Extended PullRequest with body_html from GitHub's HTML media type
export type PullRequest = components["schemas"]["pull-request"] & {
  body_html?: string;
};
export type PullRequestFile = components["schemas"]["diff-entry"];
// Extended ReviewComment with body_html from GitHub's HTML media type
export type ReviewComment =
  components["schemas"]["pull-request-review-comment"] & {
    body_html?: string;
    outdated?: boolean;
    is_resolved?: boolean;
    pull_request_review_thread_id?: string;
  };
// Extended Review with body_html from GitHub's HTML media type
export type Review = components["schemas"]["pull-request-review"] & {
  body_html?: string;
  reactions?: components["schemas"]["reaction"][];
};
export type CheckRun = components["schemas"]["check-run"];
export type CombinedStatus = components["schemas"]["combined-commit-status"];
// Extended IssueComment with body_html from GitHub's HTML media type
export type IssueComment = components["schemas"]["issue-comment"] & {
  body_html?: string;
};
export type PRCommit = components["schemas"]["commit"];
export type Collaborator = components["schemas"]["collaborator"];
export type Reaction = components["schemas"]["reaction"];
export type ReactionContent =
  | "+1"
  | "-1"
  | "laugh"
  | "hooray"
  | "confused"
  | "heart"
  | "rocket"
  | "eyes";
export type TimelineEvent = components["schemas"]["timeline-issue-events"];
export type UserProfile = components["schemas"]["public-user"];

// ============================================================================
// Types
// ============================================================================

/**
 * Result of an asynchronous merge (POST /pulls/{pull_number}/merge-async).
 * While pending, `details.uuid` can be polled until a terminal status.
 */
export interface AsyncMergeResult {
  status: "pending" | "merged" | "enqueued" | "failed";
  details: {
    message: string;
    uuid?: string;
    sha?: string;
  };
}

export interface PRSearchResult {
  id: number;
  number: number;
  title: string;
  html_url: string;
  created_at: string;
  updated_at: string;
  draft: boolean;
  state: string;
  repository_url: string;
  user: {
    login: string;
    avatar_url: string;
  } | null;
  labels: Array<{
    name: string;
    color: string;
  }>;
  pull_request?: {
    merged_at: string | null;
  };
  // Enrichment data
  changedFiles?: number;
  additions?: number;
  deletions?: number;
  lastCommitAt?: string | null;
  viewerLastReviewAt?: string | null;
  hasNewChanges?: boolean;
  isReadByViewer?: boolean;
  hasNewContent?: boolean;
  // CI status
  ciStatus?: "pending" | "success" | "failure" | "none" | "action_required";
  ciSummary?: string; // e.g. "2/3 checks passed" or "Build failed"
  ciChecks?: Array<{
    name: string;
    state: "pending" | "success" | "failure" | "skipped";
  }>;
  // Review status
  reviewDecision?: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
  latestReviews?: Array<{
    login: string;
    avatarUrl: string;
    state: "APPROVED" | "CHANGES_REQUESTED";
  }>;
  // Whether this PR is currently sitting in the repo's merge queue
  inMergeQueue?: boolean;
  // Target branch, only shown when it differs from the repo's default branch
  baseRefName?: string;
  defaultBranchName?: string;
}

export interface WorkflowRunAwaitingApproval {
  id: number;
  name: string;
  html_url: string;
}

export interface PushVersion {
  version: number;
  sha: string;
  pushedAt: string;
  /** For versions created by a force push, the SHA of the branch HEAD before
   *  the force push (from HeadRefForcePushedEvent.beforeCommit). */
  beforeSha?: string;
}

// GraphQL-only types for GitHub's stacked PRs feature
export interface PullRequestStackEntry {
  position: number;
  pullRequest: {
    number: number;
    title: string;
    state: string;
    merged: boolean;
    isDraft: boolean;
  };
}

export interface PullRequestStackData {
  id: string;
  number: number;
  size: number;
  baseRefName: string;
  entries: PullRequestStackEntry[];
}

export interface DescriptionVersion {
  /** UserContentEdit node id; fetch its text with `descriptionVersionBody`. */
  id: string;
  editedAt: string;
  editor: { login: string; avatarUrl: string } | null;
  /** The description as first posted, rather than an edit. */
  isOriginal: boolean;
  /** GitHub has deleted this version's content from the history. */
  deleted: boolean;
  /** The version this one replaced; null for the original, or when older
   *  history wasn't fetched. */
  previousId: string | null;
}

export interface DescriptionEditHistory {
  /** Versions of the PR description, newest first. Ends with the original
   *  post unless `truncated`. */
  versions: DescriptionVersion[];
  /** More versions exist on GitHub than were fetched. */
  truncated: boolean;
}

export function groupCommitsIntoVersions(
  commits: PRCommit[],
  maxGapMinutes = 2
): PushVersion[] {
  if (commits.length === 0) return [];

  const versions: PushVersion[] = [];
  let groupStart = 0;

  for (let i = 1; i < commits.length; i++) {
    const prevDate = new Date(
      commits[i - 1].commit.committer?.date ??
        commits[i - 1].commit.author?.date ??
        ""
    );
    const currDate = new Date(
      commits[i].commit.committer?.date ?? commits[i].commit.author?.date ?? ""
    );
    const gapMs = currDate.getTime() - prevDate.getTime();

    if (gapMs > maxGapMinutes * 60 * 1000) {
      versions.push({
        version: versions.length + 1,
        sha: commits[i - 1].sha,
        pushedAt:
          commits[i - 1].commit.committer?.date ??
          commits[i - 1].commit.author?.date ??
          "",
      });
      groupStart = i;
    }
  }

  // Last group — includes commits[groupStart..end]
  const last = commits[commits.length - 1];
  versions.push({
    version: versions.length + 1,
    sha: last.sha,
    pushedAt: last.commit.committer?.date ?? last.commit.author?.date ?? "",
  });

  return versions;
}

export interface CheckStatus {
  checks: "pending" | "success" | "failure" | "none" | "action_required";
  state: "open" | "closed" | "merged" | "draft";
  mergeable: boolean | null;
  workflowRunsAwaitingApproval?: WorkflowRunAwaitingApproval[];
}

export interface PREnrichment {
  changedFiles: number;
  additions: number;
  deletions: number;
  updatedAt: string;
  isReadByViewer: boolean;
  /** PR author — notifications for the viewer's own PRs are suppressed. */
  authorLogin: string | null;
  lastCommitAt: string | null;
  viewerLastReviewAt: string | null;
  hasNewChanges: boolean;
  ciStatus: "pending" | "success" | "failure" | "none" | "action_required";
  ciSummary: string;
  ciChecks: Array<{
    name: string;
    state: "pending" | "success" | "failure" | "skipped";
  }>;
  // Review status
  reviewDecision: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
  latestReviews: Array<{
    login: string;
    avatarUrl: string;
    state: "APPROVED" | "CHANGES_REQUESTED";
  }>;
  inMergeQueue: boolean;
  merged: boolean;
}

// Minimal info to enrich `issue-link` anchors in markdown with title/state
export interface PRTitleInfo {
  title: string;
  state: "OPEN" | "CLOSED" | "MERGED";
}

export interface ReviewThread {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  resolvedBy: { login: string; avatarUrl: string } | null;
  // The review this thread belongs to (from first comment)
  pullRequestReview: {
    databaseId: number;
    author: { login: string; avatarUrl: string } | null;
  } | null;
  comments: {
    nodes: Array<{
      id: string;
      databaseId: number;
      body: string;
      /** Pre-rendered HTML with signed attachment URLs from GitHub's GraphQL API */
      bodyHTML?: string;
      path: string;
      line: number | null;
      originalLine: number | null;
      startLine: number | null;
      diffHunk: string | null;
      /** Commit the comment was originally made on */
      originalCommit?: { oid: string } | null;
      author: { login: string; avatarUrl: string } | null;
      createdAt: string;
      updatedAt: string;
      replyTo: { databaseId: number } | null;
    }>;
  };
}

export interface PendingReview {
  id: string;
  databaseId: number;
  viewerDidAuthor: boolean;
  comments: {
    nodes: Array<{
      id: string;
      databaseId: number;
      body: string;
      path: string;
      line: number;
      startLine: number | null;
      diffSide: "LEFT" | "RIGHT" | null;
    }>;
  };
}

// ============================================================================
// GraphQL Batcher - Combines multiple queries within a time window
// ============================================================================

interface BatchedQuery {
  query: string;
  variables: Record<string, unknown>;
  resolve: (data: unknown) => void;
  reject: (error: Error) => void;
}

class GraphQLBatcher {
  private queue: BatchedQuery[] = [];
  private timeout: ReturnType<typeof setTimeout> | null = null;
  private octokit: Octokit;
  private batchWindowMs: number;

  constructor(octokit: Octokit, batchWindowMs = 5) {
    this.octokit = octokit;
    this.batchWindowMs = batchWindowMs; // 5ms batch window for near-instant batching
  }

  updateOctokit(octokit: Octokit) {
    this.octokit = octokit;
  }

  async query<T>(
    query: string,
    variables: Record<string, unknown> = {}
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      this.queue.push({
        query,
        variables,
        resolve: resolve as (data: unknown) => void,
        reject,
      });
      this.scheduleBatch();
    });
  }

  private scheduleBatch() {
    if (this.timeout) return;
    this.timeout = setTimeout(() => this.flush(), this.batchWindowMs);
  }

  private async flush() {
    this.timeout = null;
    const batch = this.queue.splice(0);
    if (batch.length === 0) return;

    // Execute all queries in parallel (GitHub doesn't support query batching in a single request)
    await Promise.all(
      batch.map(async ({ query, variables, resolve, reject }) => {
        try {
          const result = await this.octokit.graphql(query, variables);
          resolve(result);
        } catch (error) {
          if (
            error &&
            typeof error === "object" &&
            "errors" in error &&
            Array.isArray((error as Record<string, unknown>).errors)
          ) {
            const oauthError = (
              error as { errors: Array<{ message: string }> }
            ).errors.find((e) =>
              e.message?.includes("OAuth App access restrictions")
            );
            if (oauthError) {
              const match = oauthError.message.match(/`([^`]+)`/);
              const org = match ? match[1] : "this organization";
              reject(
                new Error(
                  `Blocked by ${org}'s OAuth App access restrictions. ` +
                    `Visit https://docs.github.com/articles/restricting-access-to-your-organization-s-data/ to learn how to grant access.`
                )
              );
              return;
            }
          }
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      })
    );
  }
}

// ============================================================================
// State Types
// ============================================================================

interface PRCheckState {
  status: CheckStatus | null;
  loading: boolean;
  lastFetchedAt: number | null;
}

export interface CurrentUserData {
  id: number;
  login: string;
  name: string | null;
  email: string | null;
  avatar_url: string;
  html_url: string;
  bio: string | null;
  company: string | null;
  location: string | null;
}

interface GitHubState {
  ready: boolean;
  error: string | null;
  prChecks: Map<string, PRCheckState>;
}

type Listener = () => void;

// ============================================================================
// GitHub Store - Combines API client + state management
// ============================================================================

function createGitHubStore() {
  let state: GitHubState = {
    ready: false,
    error: null,
    prChecks: new Map(),
  };

  const listeners = new Set<Listener>();
  let octokit: Octokit | null = null;
  let batcher: GraphQLBatcher | null = null;
  let onUnauthorized: (() => void) | null = null;
  let onRateLimited: (() => void) | null = null;

  function setOnUnauthorized(callback: () => void) {
    onUnauthorized = callback;
  }

  function setOnRateLimited(callback: () => void) {
    onRateLimited = callback;
  }

  // Helper to wrap octokit with error hooks
  function wrapOctokitWithHooks(octokitInstance: Octokit) {
    octokitInstance.hook.wrap("request", async (request, options) => {
      try {
        const response = await request(options);
        markSelfMutation(options);
        return response;
      } catch (error) {
        if (error && typeof error === "object" && "status" in error) {
          if (error.status === 401) {
            console.warn(
              "[GitHub] Received 401 Unauthorized - token may be revoked"
            );
            onUnauthorized?.();
          } else if (
            error.status === 403 &&
            "response" in error &&
            error.response &&
            typeof error.response === "object" &&
            "headers" in error.response
          ) {
            // Check for rate limit
            const headers = (
              error.response as { headers: Record<string, string> }
            ).headers;
            const remaining = headers["x-ratelimit-remaining"];
            if (remaining === "0") {
              console.warn("[GitHub] Rate limit exceeded");
              onRateLimited?.();
            }
          }
        }
        throw error;
      }
    });
  }

  // A successful PR/issue mutation made through pulldash: the resulting
  // activity is the viewer's own, so it must not notify. Also records the PR
  // as viewed (the homepage "Updated" filter would otherwise flag the user's
  // own change as unseen). REST mutations only — GraphQL ones mark at their
  // call sites, where owner/repo/number are in scope.
  function markSelfMutation(options: Record<string, unknown>) {
    if (options.method === "GET") return;
    const url = options.url;
    if (typeof url !== "string") return;
    const isPull = url.startsWith("/repos/{owner}/{repo}/pulls/{pull_number}");
    const isIssue = url.startsWith(
      "/repos/{owner}/{repo}/issues/{issue_number}"
    );
    if (!isPull && !isIssue) return;
    // Reactions don't change the PR — don't burn the self marker on them.
    if (url.includes("/reactions")) return;
    const number = options.pull_number ?? options.issue_number;
    if (typeof number !== "number") return;
    const prId = `${options.owner}/${options.repo}#${number}`;
    setLastViewed(prId);
    markSelfActivity(prId);
  }

  function getState() {
    return state;
  }

  function setState(
    partial: Partial<GitHubState> | ((s: GitHubState) => Partial<GitHubState>)
  ) {
    const updates = typeof partial === "function" ? partial(state) : partial;
    state = { ...state, ...updates };
    listeners.forEach((l) => l());
  }

  function subscribe(listener: Listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  // ---------------------------------------------------------------------------
  // Initialization
  // ---------------------------------------------------------------------------

  function initialize(token: string) {
    octokit = new RetryOctokit({ auth: token });
    wrapOctokitWithHooks(octokit);
    batcher = new GraphQLBatcher(octokit);
    setOctokit(octokit);

    setState({ ready: true, error: null });

    // Revalidate teams in background
    fetchUserTeams();
  }

  function reset() {
    octokit = null;
    batcher = null;
    setOctokit(null);
    queryClient.clear();
    setState({
      ready: false,
      error: null,
      prChecks: new Map(),
    });
  }

  // ---------------------------------------------------------------------------
  // PR Checks
  // ---------------------------------------------------------------------------

  function getPRCheckKey(owner: string, repo: string, number: number) {
    return `${owner}/${repo}/${number}`;
  }

  async function fetchPRChecks(owner: string, repo: string, number: number) {
    if (!octokit) return;

    const key = getPRCheckKey(owner, repo, number);

    setState((s) => {
      const newChecks = new Map(s.prChecks);
      newChecks.set(key, {
        status: s.prChecks.get(key)?.status || null,
        loading: true,
        lastFetchedAt: s.prChecks.get(key)?.lastFetchedAt || null,
      });
      return { prChecks: newChecks };
    });

    try {
      const prData = await getPR(owner, repo, number);
      const [checksData, workflowRunsData] = await Promise.all([
        getPRChecksForSha(owner, repo, prData.head.sha),
        getWorkflowRunsForSha(owner, repo, prData.head.sha).catch(() => ({
          workflow_runs: [],
        })),
      ]);

      const checkRuns = checksData.checkRuns || [];
      const statuses = checksData.status?.statuses || [];

      // Check for workflow runs awaiting approval (fork PRs)
      const workflowRunsAwaitingApproval = workflowRunsData.workflow_runs
        .filter((run) => run.conclusion === "action_required")
        .map((run) => ({
          id: run.id,
          name: run.name || "Workflow",
          html_url: run.html_url,
        }));

      let checks: CheckStatus["checks"] = "none";

      // If there are workflow runs awaiting approval and no other checks, show action_required
      if (workflowRunsAwaitingApproval.length > 0) {
        // Check if there are any other actual check runs or statuses
        if (checkRuns.length === 0 && statuses.length === 0) {
          checks = "action_required";
        } else {
          // There are other checks, evaluate them first
          const allChecks = [
            ...checkRuns.map((c) =>
              c.status === "completed" ? c.conclusion : "pending"
            ),
            ...statuses.map((s) => s.state),
          ];

          if (allChecks.some((c) => c === "failure" || c === "error")) {
            checks = "failure";
          } else if (allChecks.some((c) => c === "pending" || c === null)) {
            checks = "pending";
          } else {
            // All checks passed but there are workflows awaiting approval
            checks = "action_required";
          }
        }
      } else if (checkRuns.length > 0 || statuses.length > 0) {
        const allChecks = [
          ...checkRuns.map((c) =>
            c.status === "completed" ? c.conclusion : "pending"
          ),
          ...statuses.map((s) => s.state),
        ];

        if (allChecks.some((c) => c === "failure" || c === "error")) {
          checks = "failure";
        } else if (allChecks.some((c) => c === "pending" || c === null)) {
          checks = "pending";
        } else {
          checks = "success";
        }
      }

      const prState: CheckStatus["state"] = prData.merged
        ? "merged"
        : prData.draft
          ? "draft"
          : prData.state === "open"
            ? "open"
            : "closed";

      setState((s) => {
        const newChecks = new Map(s.prChecks);
        newChecks.set(key, {
          status: {
            checks,
            state: prState,
            mergeable: prData.mergeable,
            workflowRunsAwaitingApproval:
              workflowRunsAwaitingApproval.length > 0
                ? workflowRunsAwaitingApproval
                : undefined,
          },
          loading: false,
          lastFetchedAt: Date.now(),
        });
        return { prChecks: newChecks };
      });
    } catch {
      setState((s) => {
        const newChecks = new Map(s.prChecks);
        newChecks.set(key, {
          status: s.prChecks.get(key)?.status || null,
          loading: false,
          lastFetchedAt: Date.now(),
        });
        return { prChecks: newChecks };
      });
    }
  }

  let prCheckPollingTargets = new Set<string>();

  function setPRCheckPollingTargets(keys: string[]) {
    prCheckPollingTargets = new Set(keys);
  }

  function refreshAllPRChecks(includeTerminal = true) {
    for (const key of prCheckPollingTargets) {
      const check = state.prChecks.get(key);
      if (
        check?.loading ||
        (!includeTerminal &&
          (check?.status?.state === "merged" ||
            check?.status?.state === "closed"))
      )
        continue;
      const [owner, repo, number] = key.split("/");
      if (owner && repo && number) {
        fetchPRChecks(owner, repo, parseInt(number, 10));
      }
    }
  }

  // ---------------------------------------------------------------------------
  // API Methods (with caching and deduplication)
  // ---------------------------------------------------------------------------

  function invalidatePR(owner: string, repo: string, number: number) {
    // Prefix match: invalidates the PR header AND every sub-query
    // (files, commits, push-versions, comments, reviews, conversation, timeline).
    queryClient.invalidateQueries(queries.pullRequest(owner, repo, number));
    queryClient.invalidateQueries({ queryKey: ["pr-list"] });
  }

  function searchPRs(query: string, page = 1, perPage = 30) {
    return queryClient.fetchQuery(queries.searchPRs(query, page, perPage));
  }

  async function fetchUserTeams() {
    if (!octokit) return;
    try {
      const result = await octokit.request("GET /user/teams", {
        per_page: 100,
      });
      userTeamsCache = (
        result.data as Array<{ organization: { login: string }; slug: string }>
      ).map((t) => ({ org: t.organization.login, slug: t.slug }));
      teamListeners.forEach((fn) => fn());
    } catch {
      // Silently fail — teams are optional
    }
  }

  async function fetchInvolvedPRs(): Promise<PRSearchResult[]> {
    try {
      const teams = getCachedTeams();
      const batches: string[] = [];

      batches.push("is:pr involves:@me sort:updated-desc");

      if (teams.length > 0) {
        const qualifiers = teams
          .map((t) => `team-review-requested:${t.org}/${t.slug}`)
          .join(" ");
        batches.push(`is:pr ${qualifiers} sort:updated-desc`);
      }

      const results = await Promise.all(
        batches.map((q) => searchPRs(q, 1, 50))
      );
      const seen = new Set<number>();
      const allItems: PRSearchResult[] = [];
      for (const r of results) {
        for (const item of (r.items || []) as PRSearchResult[]) {
          if (!seen.has(item.id)) {
            seen.add(item.id);
            allItems.push(item);
          }
        }
      }
      return allItems;
    } catch {
      return [];
    }
  }

  function searchRepos(query: string) {
    return queryClient.fetchQuery(queries.searchRepos(query));
  }

  function searchUsers(query: string) {
    return queryClient.fetchQuery(queries.searchUsers(query));
  }

  function getPR(
    owner: string,
    repo: string,
    number: number
  ): Promise<PullRequest> {
    if (!octokit) throw new Error("Not initialized");
    return queryClient.fetchQuery(queries.pullRequest(owner, repo, number));
  }

  function getPRStack(
    owner: string,
    repo: string,
    number: number
  ): Promise<PullRequestStackData | null> {
    if (!octokit) throw new Error("Not initialized");
    return queryClient.fetchQuery(
      queries.pullRequestStack(owner, repo, number)
    );
  }

  function getPRFiles(
    owner: string,
    repo: string,
    number: number
  ): Promise<PullRequestFile[]> {
    if (!octokit) throw new Error("Not initialized");
    return queryClient.fetchQuery(
      queries.pullRequestFiles(owner, repo, number)
    );
  }

  async function getCommitFiles(
    owner: string,
    repo: string,
    sha: string,
    prKey?: string
  ): Promise<PullRequestFile[]> {
    return ((await getSingleCommit(owner, repo, sha, prKey)).files ??
      []) as PullRequestFile[];
  }

  function getSingleCommit(
    owner: string,
    repo: string,
    ref: string,
    prKey?: string
  ): Promise<PRCommit> {
    return queryClient.fetchQuery(
      queries.singleCommit(owner, repo, ref, prKey)
    );
  }

  function getRawGitCommit(
    owner: string,
    repo: string,
    ref: string,
    prKey?: string
  ): Promise<{ verification: { payload: string } | null }> {
    return queryClient.fetchQuery(
      queries.rawGitCommit(owner, repo, ref, prKey)
    );
  }

  async function getMergeCommitFiles(
    owner: string,
    repo: string,
    mergeSha: string,
    parentSha: string,
    prKey?: string
  ): Promise<PullRequestFile[]> {
    return (
      await queryClient.fetchQuery(
        queries.comparison(owner, repo, parentSha, mergeSha, prKey)
      )
    ).files;
  }

  function getRawCompareDiff(
    owner: string,
    repo: string,
    baseSha: string,
    headSha: string,
    prKey?: string
  ): Promise<string> {
    return queryClient.fetchQuery(
      queries.rawCompareDiff(owner, repo, baseSha, headSha, prKey)
    );
  }

  async function getPRFilesForRange(
    owner: string,
    repo: string,
    baseSha: string,
    headSha: string,
    prKey?: string
  ): Promise<PullRequestFile[]> {
    const comparison = await queryClient.fetchQuery(
      queries.comparison(owner, repo, baseSha, headSha, prKey)
    );
    if (!comparison.filesComplete)
      throw new Error(
        "GitHub's comparison file limit was reached; a complete file list is unavailable."
      );
    return comparison.files;
  }

  function getPRComments(
    owner: string,
    repo: string,
    number: number
  ): Promise<ReviewComment[]> {
    if (!octokit) throw new Error("Not initialized");
    return queryClient.fetchQuery(
      queries.pullRequestComments(owner, repo, number)
    );
  }

  async function createPRComment(
    owner: string,
    repo: string,
    number: number,
    body: string,
    options?: {
      reply_to_id?: number;
      commit_id?: string;
      path?: string;
      line?: number;
      side?: "LEFT" | "RIGHT";
    }
  ): Promise<ReviewComment> {
    if (!octokit) throw new Error("Not initialized");

    let result: ReviewComment;

    if (options?.reply_to_id) {
      const { data } = await octokit.request(
        "POST /repos/{owner}/{repo}/pulls/{pull_number}/comments/{comment_id}/replies",
        {
          owner,
          repo,
          pull_number: number,
          comment_id: options.reply_to_id,
          body,
        }
      );
      result = data;
    } else {
      const { data } = await octokit.request(
        "POST /repos/{owner}/{repo}/pulls/{pull_number}/comments",
        {
          owner,
          repo,
          pull_number: number,
          body,
          commit_id: options?.commit_id!,
          path: options?.path!,
          line: options?.line!,
          side: options?.side ?? "RIGHT",
        }
      );
      result = data;
    }
    queryClient.invalidateQueries({
      queryKey: queries.pullRequestComments(owner, repo, number).queryKey,
    });
    return result;
  }

  /** File-level review comment (subject_type: file, no line anchor). Used for
   *  comments on lines outside the diff hunks, which GitHub's API cannot
   *  line-anchor in any submission path. */
  async function createFileLevelComment(
    owner: string,
    repo: string,
    number: number,
    options: { commitId: string; path: string; body: string }
  ): Promise<ReviewComment> {
    if (!octokit) throw new Error("Not initialized");
    const { data } = await octokit.request(
      "POST /repos/{owner}/{repo}/pulls/{pull_number}/comments",
      {
        owner,
        repo,
        pull_number: number,
        commit_id: options.commitId,
        path: options.path,
        subject_type: "file",
        body: options.body,
      }
    );
    queryClient.invalidateQueries({
      queryKey: queries.pullRequestComments(owner, repo, number).queryKey,
    });
    return data;
  }

  function getPRReviews(
    owner: string,
    repo: string,
    number: number
  ): Promise<Review[]> {
    if (!octokit) throw new Error("Not initialized");
    return queryClient.fetchQuery(
      queries.pullRequestReviews(owner, repo, number)
    );
  }

  /** Fresh reviews list (bypasses the 30s query cache), used by submission
   *  duplicate guards. */
  function getPRReviewsFresh(
    owner: string,
    repo: string,
    number: number
  ): Promise<Review[]> {
    if (!octokit) throw new Error("Not initialized");
    queryClient.invalidateQueries({
      queryKey: queries.pullRequestReviews(owner, repo, number).queryKey,
    });
    return queryClient.fetchQuery(
      queries.pullRequestReviews(owner, repo, number)
    );
  }

  function getReviewComments(
    owner: string,
    repo: string,
    number: number,
    reviewId: number
  ): Promise<ReviewComment[]> {
    if (!octokit) throw new Error("Not initialized");
    return octokit
      .request(
        "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews/{review_id}/comments",
        {
          owner,
          repo,
          pull_number: number,
          review_id: reviewId,
          per_page: 100,
        }
      )
      .then(({ data }) => data as ReviewComment[]);
  }

  async function createPRReview(
    owner: string,
    repo: string,
    number: number,
    options: {
      commit_id: string;
      event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT";
      body?: string;
      comments?: Array<{
        path: string;
        line: number | undefined;
        body: string;
        side?: "LEFT" | "RIGHT";
        start_line?: number;
        start_side?: "LEFT" | "RIGHT";
      }>;
    }
  ): Promise<Review> {
    if (!octokit) throw new Error("Not initialized");

    const { data } = await octokit.request(
      "POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews",
      {
        owner,
        repo,
        pull_number: number,
        commit_id: options.commit_id,
        event: options.event,
        body: options.body ?? "",
        comments: options.comments ?? [],
      }
    );

    invalidatePR(owner, repo, number);
    return data;
  }

  async function submitPRReview(
    owner: string,
    repo: string,
    number: number,
    reviewId: number,
    event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT",
    body?: string
  ): Promise<Review> {
    if (!octokit) throw new Error("Not initialized");

    const { data } = await octokit.request(
      "POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews/{review_id}/events",
      {
        owner,
        repo,
        pull_number: number,
        review_id: reviewId,
        event,
        body: body ?? "",
      }
    );

    invalidatePR(owner, repo, number);
    return data;
  }

  async function deletePRReview(
    owner: string,
    repo: string,
    number: number,
    reviewId: number
  ): Promise<void> {
    if (!octokit) throw new Error("Not initialized");

    await octokit.request(
      "DELETE /repos/{owner}/{repo}/pulls/{pull_number}/reviews/{review_id}",
      {
        owner,
        repo,
        pull_number: number,
        review_id: reviewId,
      }
    );
    invalidatePR(owner, repo, number);
  }

  function getPRChecksForSha(owner: string, repo: string, sha: string) {
    if (!octokit) throw new Error("Not initialized");
    return queryClient.fetchQuery(queries.checksByCommit(owner, repo, sha));
  }

  type CheckContext =
    | {
        __typename: "CheckRun";
        name: string;
        conclusion: string | null;
        status: string;
        app?: { name: string; slug: string } | null;
        detailsUrl?: string | null;
        checkSuite?: { databaseId: number } | null;
      }
    | {
        __typename: "StatusContext";
        context: string;
        state: string;
        targetUrl?: string | null;
        avatarUrl?: string | null;
        description?: string | null;
      };

  async function prefetchChecksBatch(
    owner: string,
    repo: string,
    shas: string[]
  ): Promise<void> {
    if (!octokit || shas.length === 0) return;
    // Seed cache immediately so ChecksIcon components find data and skip fetching
    for (const sha of shas) {
      queryClient.setQueryData(["checks", owner, repo, sha], {
        checkRuns: [],
        status: { statuses: [] },
      });
    }
    const queries = shas
      .map(
        (sha, i) => `
      sha${i}: object(oid: "${sha}") {
        ... on Commit {
          statusCheckRollup {
            state
            contexts(first: 100) {
              nodes {
                __typename
                ... on CheckRun {
                  name
                  conclusion
                  status
                  app { name slug }
                  detailsUrl
                  checkSuite { databaseId }
                }
                ... on StatusContext {
                  context
                  state
                  targetUrl
                  avatarUrl
                  description
                }
              }
            }
          }
        }
      }`
      )
      .join("\n");

    const query = `query($owner: String!, $repo: String!) {
      repository(owner: $owner, name: $repo) {
        ${queries}
      }
    }`;

    try {
      type CommitResult = {
        statusCheckRollup: {
          state: string;
          contexts: { nodes: CheckContext[] };
        } | null;
      };
      const data = await octokit.graphql<{
        repository: Record<string, CommitResult | null>;
      }>(query, { owner, repo });
      for (let i = 0; i < shas.length; i++) {
        const commitData = data.repository[`sha${i}`];
        if (!commitData?.statusCheckRollup) continue;
        const contexts = commitData.statusCheckRollup.contexts.nodes;
        const checkRuns: Array<{
          status: string;
          conclusion: string | null;
          name: string;
          app?: { name: string; slug: string } | null;
          details_url?: string | null;
          check_suite?: { id: number } | null;
        }> = [];
        const statuses: Array<{
          context: string;
          state: string;
          target_url?: string | null;
          avatar_url?: string | null;
          description?: string | null;
        }> = [];
        for (const ctx of contexts) {
          if (ctx.__typename === "CheckRun") {
            checkRuns.push({
              status: ctx.status,
              conclusion: ctx.conclusion,
              name: ctx.name,
              app: ctx.app ?? null,
              details_url: ctx.detailsUrl ?? null,
              check_suite: ctx.checkSuite
                ? { id: ctx.checkSuite.databaseId }
                : null,
            });
          } else {
            statuses.push({
              context: ctx.context,
              state: ctx.state,
              target_url: ctx.targetUrl ?? null,
              avatar_url: ctx.avatarUrl ?? null,
              description: ctx.description ?? null,
            });
          }
        }
        queryClient.setQueryData(["checks", owner, repo, shas[i]], {
          checkRuns,
          status: { statuses },
        });
      }
    } catch {
      // Individual fetches will be triggered as fallback
    }
  }

  function getWorkflowRunsForSha(owner: string, repo: string, sha: string) {
    if (!octokit) throw new Error("Not initialized");
    return queryClient.fetchQuery(
      queries.workflowRunsByCommit(owner, repo, sha)
    );
  }

  async function approveWorkflowRun(
    owner: string,
    repo: string,
    runId: number
  ) {
    if (!octokit) throw new Error("Not initialized");

    await octokit.request(
      "POST /repos/{owner}/{repo}/actions/runs/{run_id}/approve",
      {
        owner,
        repo,
        run_id: runId,
      }
    );

    queryClient.invalidateQueries({ queryKey: ["workflow-runs", owner, repo] });
  }

  async function mergePR(
    owner: string,
    repo: string,
    number: number,
    options?: {
      merge_method?: "merge" | "squash" | "rebase";
      commit_title?: string;
      commit_message?: string;
    }
  ) {
    if (!octokit) throw new Error("Not initialized");

    const { data } = await octokit.request(
      "PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge",
      {
        owner,
        repo,
        pull_number: number,
        merge_method: options?.merge_method ?? "squash",
        commit_title: options?.commit_title,
        commit_message: options?.commit_message,
      }
    );

    invalidatePR(owner, repo, number);
    return data;
  }

  /**
   * Merge a PR asynchronously (required for stacked PRs). Submits the merge
   * request and polls the returned UUID until the merge reaches a terminal
   * state. Throws if the merge fails or times out.
   */
  async function mergePRAsync(
    owner: string,
    repo: string,
    number: number,
    options?: {
      merge_method?: "merge" | "squash" | "rebase";
      sha?: string;
    }
  ): Promise<AsyncMergeResult> {
    if (!octokit) throw new Error("Not initialized");

    let result: AsyncMergeResult;
    try {
      const { data } = await octokit.request<AsyncMergeResult>({
        method: "PUT",
        url: "/repos/{owner}/{repo}/pulls/{pull_number}/merge-async",
        owner,
        repo,
        pull_number: number,
        merge_method: options?.merge_method ?? "squash",
        merge_action: "direct_merge",
        sha: options?.sha,
      });
      result = data;
    } catch (error) {
      // 409: an async merge is already in flight for this PR — the response
      // carries that request's UUID, which we can poll instead.
      const err = error as {
        status?: number;
        response?: { data?: AsyncMergeResult };
      };
      if (err.status === 409 && err.response?.data) {
        result = err.response.data;
      } else {
        throw error;
      }
    }

    const { uuid } = result.details ?? {};
    if (!uuid) return result; // already terminal (merged/enqueued/failed)

    // The merge runs as a background job on GitHub (stacked merges can take
    // several minutes), so poll patiently instead of giving up quickly.
    const startedAt = Date.now();
    const MAX_POLL_MS = 15 * 60_000;
    let intervalMs = 2000;
    let attempt = 0;
    while (
      result.status === "pending" &&
      Date.now() - startedAt < MAX_POLL_MS
    ) {
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
      if (Date.now() - startedAt > 2 * 60_000) {
        intervalMs = Math.min(intervalMs + 2000, 10_000);
      }
      attempt++;

      try {
        const { data } = await octokit.request<AsyncMergeResult>({
          method: "GET",
          url: "/repos/{owner}/{repo}/pulls/{pull_number}/merge-async/{uuid}",
          owner,
          repo,
          pull_number: number,
          uuid,
        });
        result = data;
        if (result.status !== "pending") break;
      } catch {
        // Transient error — keep polling; the PR-state check below still runs.
      }

      // Accelerator: if the PR itself has flipped to merged, we're done even
      // if the UUID endpoint misbehaves.
      if (attempt % 5 === 0) {
        try {
          const pr = await queryClient.fetchQuery({
            ...queries.pullRequest(owner, repo, number),
            staleTime: 0,
          });
          if (pr.merged) {
            return {
              status: "merged",
              details: {
                message: "Merged",
                sha: pr.merge_commit_sha ?? undefined,
              },
            };
          }
        } catch {
          // Ignore — rely on UUID polling
        }
      }
    }

    if (result.status === "pending") {
      throw new Error(
        "Merge is still running in the background on GitHub. It will complete there and the PR status will update."
      );
    }
    if (result.status === "failed") {
      throw new Error(result.details?.message ?? "Failed to merge");
    }
    return result;
  }

  async function dequeuePullRequest(
    owner: string,
    repo: string,
    number: number,
    prNodeId: string
  ): Promise<void> {
    if (!batcher) throw new Error("Not initialized");
    await batcher.query(
      `mutation ($input: DequeuePullRequestInput!) { dequeuePullRequest(input: $input) { mergeQueueEntry { id } } }`,
      { input: { id: prNodeId } }
    );
    markSelfActivity(`${owner}/${repo}#${number}`);
    invalidatePR(owner, repo, number);
  }

  async function enqueuePullRequest(
    owner: string,
    repo: string,
    number: number,
    prNodeId: string
  ): Promise<void> {
    if (!batcher) throw new Error("Not initialized");
    await batcher.query(
      `mutation ($input: EnqueuePullRequestInput!) { enqueuePullRequest(input: $input) { mergeQueueEntry { id } } }`,
      { input: { pullRequestId: prNodeId } }
    );
    markSelfActivity(`${owner}/${repo}#${number}`);
    invalidatePR(owner, repo, number);
  }

  function getPRCommits(owner: string, repo: string, number: number) {
    if (!octokit) throw new Error("Not initialized");
    return queryClient.fetchQuery(
      queries.pullRequestCommits(owner, repo, number)
    );
  }

  function getCommitsForHeadSha(
    owner: string,
    repo: string,
    baseSha: string,
    headSha: string,
    prKey?: string
  ): Promise<components["schemas"]["commit"][]> {
    return queryClient
      .fetchQuery(queries.comparison(owner, repo, baseSha, headSha, prKey))
      .then((comparison) => comparison.commits);
  }

  async function requestReviewers(
    owner: string,
    repo: string,
    number: number,
    reviewers: string[],
    teamReviewers?: string[]
  ) {
    if (!octokit) throw new Error("Not initialized");

    const { data } = await octokit.request(
      "POST /repos/{owner}/{repo}/pulls/{pull_number}/requested_reviewers",
      {
        owner,
        repo,
        pull_number: number,
        reviewers,
        ...(teamReviewers?.length ? { team_reviewers: teamReviewers } : {}),
      }
    );

    markSelfActivity(`${owner}/${repo}#${number}`);
    invalidatePR(owner, repo, number);
    return data;
  }

  async function removeReviewers(
    owner: string,
    repo: string,
    number: number,
    reviewers: string[],
    teamReviewers?: string[]
  ) {
    if (!octokit) throw new Error("Not initialized");

    await octokit.request(
      "DELETE /repos/{owner}/{repo}/pulls/{pull_number}/requested_reviewers",
      {
        owner,
        repo,
        pull_number: number,
        reviewers,
        ...(teamReviewers?.length ? { team_reviewers: teamReviewers } : {}),
      }
    );

    invalidatePR(owner, repo, number);
  }

  function getRepoCollaborators(owner: string, repo: string) {
    if (!octokit) throw new Error("Not initialized");
    return queryClient.fetchQuery(queries.collaborators(owner, repo));
  }

  async function addAssignees(
    owner: string,
    repo: string,
    issueNumber: number,
    assignees: string[]
  ) {
    if (!octokit) throw new Error("Not initialized");

    const { data } = await octokit.request(
      "POST /repos/{owner}/{repo}/issues/{issue_number}/assignees",
      {
        owner,
        repo,
        issue_number: issueNumber,
        assignees,
      }
    );

    invalidatePR(owner, repo, issueNumber);
    return data;
  }

  async function removeAssignees(
    owner: string,
    repo: string,
    issueNumber: number,
    assignees: string[]
  ) {
    if (!octokit) throw new Error("Not initialized");

    await octokit.request(
      "DELETE /repos/{owner}/{repo}/issues/{issue_number}/assignees",
      {
        owner,
        repo,
        issue_number: issueNumber,
        assignees,
      }
    );

    invalidatePR(owner, repo, issueNumber);
  }

  function getRepoLabels(owner: string, repo: string) {
    if (!octokit) throw new Error("Not initialized");
    return queryClient.fetchQuery(queries.labels(owner, repo));
  }

  async function addLabels(
    owner: string,
    repo: string,
    issueNumber: number,
    labels: string[]
  ) {
    if (!octokit) throw new Error("Not initialized");

    const { data } = await octokit.request(
      "POST /repos/{owner}/{repo}/issues/{issue_number}/labels",
      {
        owner,
        repo,
        issue_number: issueNumber,
        labels,
      }
    );

    invalidatePR(owner, repo, issueNumber);
    return data;
  }

  async function removeLabel(
    owner: string,
    repo: string,
    issueNumber: number,
    labelName: string
  ) {
    if (!octokit) throw new Error("Not initialized");

    await octokit.request(
      "DELETE /repos/{owner}/{repo}/issues/{issue_number}/labels/{name}",
      {
        owner,
        repo,
        issue_number: issueNumber,
        name: labelName,
      }
    );

    invalidatePR(owner, repo, issueNumber);
  }

  async function convertToDraft(owner: string, repo: string, number: number) {
    if (!batcher) throw new Error("Not initialized");

    const prData = await batcher.query<{
      repository: { pullRequest: { id: string } };
    }>(
      `query ($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $number) { id } } }`,
      { owner, repo, number }
    );

    await batcher.query(
      `mutation ($input: ConvertPullRequestToDraftInput!) { convertPullRequestToDraft(input: $input) { pullRequest { id } } }`,
      { input: { pullRequestId: prData.repository.pullRequest.id } }
    );

    invalidatePR(owner, repo, number);
  }

  async function markReadyForReview(
    owner: string,
    repo: string,
    number: number
  ) {
    if (!batcher) throw new Error("Not initialized");

    const prData = await batcher.query<{
      repository: { pullRequest: { id: string } };
    }>(
      `query ($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $number) { id } } }`,
      { owner, repo, number }
    );

    await batcher.query(
      `mutation ($input: MarkPullRequestReadyForReviewInput!) { markPullRequestReadyForReview(input: $input) { pullRequest { id } } }`,
      { input: { pullRequestId: prData.repository.pullRequest.id } }
    );

    invalidatePR(owner, repo, number);
  }

  async function updateBranch(owner: string, repo: string, number: number) {
    if (!octokit) throw new Error("Not initialized");

    const { data } = await octokit.request(
      "PUT /repos/{owner}/{repo}/pulls/{pull_number}/update-branch",
      {
        owner,
        repo,
        pull_number: number,
      }
    );

    invalidatePR(owner, repo, number);
    return data;
  }

  // Reaction types: +1, -1, laugh, hooray, confused, heart, rocket, eyes
  type ReactionContent =
    | "+1"
    | "-1"
    | "laugh"
    | "hooray"
    | "confused"
    | "heart"
    | "rocket"
    | "eyes";

  function getIssueReactions(owner: string, repo: string, issueNumber: number) {
    if (!octokit) throw new Error("Not initialized");
    return queryClient.fetchQuery(
      queries.issueReactions(owner, repo, issueNumber)
    );
  }

  async function addIssueReaction(
    owner: string,
    repo: string,
    issueNumber: number,
    content: ReactionContent
  ) {
    if (!octokit) throw new Error("Not initialized");

    const { data } = await octokit.request(
      "POST /repos/{owner}/{repo}/issues/{issue_number}/reactions",
      {
        owner,
        repo,
        issue_number: issueNumber,
        content,
      }
    );

    queryClient.invalidateQueries({
      queryKey: queries.issueReactions(owner, repo, issueNumber).queryKey,
    });
    return data;
  }

  async function deleteIssueReaction(
    owner: string,
    repo: string,
    issueNumber: number,
    reactionId: number
  ) {
    if (!octokit) throw new Error("Not initialized");

    await octokit.request(
      "DELETE /repos/{owner}/{repo}/issues/{issue_number}/reactions/{reaction_id}",
      {
        owner,
        repo,
        issue_number: issueNumber,
        reaction_id: reactionId,
      }
    );

    queryClient.invalidateQueries({
      queryKey: queries.issueReactions(owner, repo, issueNumber).queryKey,
    });
  }

  function getCommentReactions(owner: string, repo: string, commentId: number) {
    if (!octokit) throw new Error("Not initialized");
    return queryClient.fetchQuery(
      queries.commentReactions(owner, repo, commentId)
    );
  }

  async function addCommentReaction(
    owner: string,
    repo: string,
    commentId: number,
    content: ReactionContent
  ) {
    if (!octokit) throw new Error("Not initialized");

    const { data } = await octokit.request(
      "POST /repos/{owner}/{repo}/issues/comments/{comment_id}/reactions",
      {
        owner,
        repo,
        comment_id: commentId,
        content,
      }
    );

    queryClient.invalidateQueries({
      queryKey: queries.commentReactions(owner, repo, commentId).queryKey,
    });
    return data;
  }

  async function deleteCommentReaction(
    owner: string,
    repo: string,
    commentId: number,
    reactionId: number
  ) {
    if (!octokit) throw new Error("Not initialized");

    await octokit.request(
      "DELETE /repos/{owner}/{repo}/issues/comments/{comment_id}/reactions/{reaction_id}",
      {
        owner,
        repo,
        comment_id: commentId,
        reaction_id: reactionId,
      }
    );

    queryClient.invalidateQueries({
      queryKey: queries.commentReactions(owner, repo, commentId).queryKey,
    });
  }

  // Pull Request Review Comment Reactions (different from issue comments)
  function getReviewCommentReactions(
    owner: string,
    repo: string,
    commentId: number
  ) {
    if (!octokit) throw new Error("Not initialized");
    return queryClient.fetchQuery(
      queries.reviewCommentReactions(owner, repo, commentId)
    );
  }

  async function addReviewCommentReaction(
    owner: string,
    repo: string,
    commentId: number,
    content: ReactionContent
  ) {
    if (!octokit) throw new Error("Not initialized");

    const { data } = await octokit.request(
      "POST /repos/{owner}/{repo}/pulls/comments/{comment_id}/reactions",
      {
        owner,
        repo,
        comment_id: commentId,
        content,
      }
    );

    queryClient.invalidateQueries({
      queryKey: queries.reviewCommentReactions(owner, repo, commentId).queryKey,
    });
    return data;
  }

  async function deleteReviewCommentReaction(
    owner: string,
    repo: string,
    commentId: number,
    reactionId: number
  ) {
    if (!octokit) throw new Error("Not initialized");

    await octokit.request(
      "DELETE /repos/{owner}/{repo}/pulls/comments/{comment_id}/reactions/{reaction_id}",
      {
        owner,
        repo,
        comment_id: commentId,
        reaction_id: reactionId,
      }
    );

    queryClient.invalidateQueries({
      queryKey: queries.reviewCommentReactions(owner, repo, commentId).queryKey,
    });
  }

  async function closePR(owner: string, repo: string, number: number) {
    if (!octokit) throw new Error("Not initialized");

    const { data } = await octokit.request(
      "PATCH /repos/{owner}/{repo}/pulls/{pull_number}",
      {
        owner,
        repo,
        pull_number: number,
        state: "closed",
      }
    );

    queryClient.setQueryData(
      queries.pullRequest(owner, repo, number).queryKey,
      data as PullRequest
    );
    invalidatePR(owner, repo, number);
    return data;
  }

  async function updatePR(
    owner: string,
    repo: string,
    number: number,
    params: { title?: string; body?: string; base?: string }
  ) {
    if (!octokit) throw new Error("Not initialized");

    const { data } = await octokit.request(
      "PATCH /repos/{owner}/{repo}/pulls/{pull_number}",
      {
        owner,
        repo,
        pull_number: number,
        title: params.title,
        body: params.body,
        base: params.base,
      }
    );

    queryClient.setQueryData(
      queries.pullRequest(owner, repo, number).queryKey,
      data as PullRequest
    );
    invalidatePR(owner, repo, number);
    return data as PullRequest;
  }

  async function getRepoBranches(owner: string, repo: string) {
    if (!octokit) throw new Error("Not initialized");

    const { data } = await octokit.request(
      "GET /repos/{owner}/{repo}/branches",
      {
        owner,
        repo,
        per_page: 100,
      }
    );

    return data as Array<{ name: string; commit: { sha: string } }>;
  }

  async function reopenPR(owner: string, repo: string, number: number) {
    if (!octokit) throw new Error("Not initialized");

    const { data } = await octokit.request(
      "PATCH /repos/{owner}/{repo}/pulls/{pull_number}",
      {
        owner,
        repo,
        pull_number: number,
        state: "open",
      }
    );

    queryClient.setQueryData(
      queries.pullRequest(owner, repo, number).queryKey,
      data as PullRequest
    );
    invalidatePR(owner, repo, number);
    return data;
  }

  async function deleteBranch(owner: string, repo: string, branch: string) {
    if (!octokit) throw new Error("Not initialized");

    await octokit.request("DELETE /repos/{owner}/{repo}/git/refs/{ref}", {
      owner,
      repo,
      ref: `heads/${branch}`,
    });
  }

  async function restoreBranch(
    owner: string,
    repo: string,
    branch: string,
    sha: string
  ) {
    if (!octokit) throw new Error("Not initialized");

    await octokit.request("POST /repos/{owner}/{repo}/git/refs", {
      owner,
      repo,
      ref: `refs/heads/${branch}`,
      sha,
    });
  }

  function getPRConversation(
    owner: string,
    repo: string,
    number: number
  ): Promise<IssueComment[]> {
    if (!octokit) throw new Error("Not initialized");
    return queryClient.fetchQuery(
      queries.pullRequestConversation(owner, repo, number)
    );
  }

  async function createPRConversationComment(
    owner: string,
    repo: string,
    number: number,
    body: string
  ): Promise<IssueComment> {
    if (!octokit) throw new Error("Not initialized");

    const { data } = await octokit.request(
      "POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
      {
        owner,
        repo,
        issue_number: number,
        body,
      }
    );
    queryClient.invalidateQueries({
      queryKey: queries.pullRequestConversation(owner, repo, number).queryKey,
    });
    return data;
  }

  function getPRTimeline(
    owner: string,
    repo: string,
    number: number
  ): Promise<TimelineEvent[]> {
    if (!octokit) throw new Error("Not initialized");
    return queryClient.fetchQuery(
      queries.pullRequestTimeline(owner, repo, number)
    );
  }

  function getFileContent(
    owner: string,
    repo: string,
    path: string,
    ref: string,
    prKey?: string
  ): Promise<string> {
    return queryClient.fetchQuery(
      queries.fileContent(owner, repo, path, ref, prKey)
    );
  }

  function getPushVersions(
    owner: string,
    repo: string,
    number: number
  ): Promise<PushVersion[]> {
    if (!octokit) throw new Error("Not initialized");
    return queryClient.fetchQuery(
      queries.pullRequestPushVersions(owner, repo, number)
    );
  }

  // ---------------------------------------------------------------------------
  // GraphQL Methods
  // ---------------------------------------------------------------------------

  async function graphql<T>(
    query: string,
    variables?: Record<string, unknown>
  ): Promise<T> {
    if (!batcher) throw new Error("Not initialized");
    return batcher.query<T>(query, variables);
  }

  async function getPREnrichment(
    prs: Array<{ owner: string; repo: string; number: number }>
  ): Promise<Map<string, PREnrichment>> {
    if (!batcher || prs.length === 0) return new Map();

    const prQueries = prs
      .map(
        (pr, idx) => `
      pr${idx}: repository(owner: "${pr.owner}", name: "${pr.repo}") {
        pullRequest(number: ${pr.number}) {
          number
          updatedAt
          isReadByViewer
          changedFiles
          additions
          deletions
          isInMergeQueue
          merged
          reviewDecision
          author {
            login
          }
          latestOpinionatedReviews(first: 10) {
            nodes {
              author {
                login
                avatarUrl
              }
              state
            }
          }
          commits(last: 1) {
            nodes {
              commit {
                committedDate
                statusCheckRollup {
                  state
                  contexts(first: 50) {
                    nodes {
                      __typename
                      ... on CheckRun {
                        name
                        conclusion
                        status
                      }
                      ... on StatusContext {
                        context
                        state
                      }
                    }
                  }
                }
              }
            }
          }
          viewerLatestReview {
            submittedAt
          }
        }
      }
    `
      )
      .join("\n");

    type CheckContext =
      | {
          __typename: "CheckRun";
          name: string;
          conclusion: string | null;
          status: string;
        }
      | {
          __typename: "StatusContext";
          context: string;
          state: string;
        };

    const data = await batcher.query<
      Record<
        string,
        {
          pullRequest: {
            number: number;
            updatedAt: string;
            isReadByViewer: boolean;
            changedFiles: number;
            additions: number;
            deletions: number;
            isInMergeQueue: boolean;
            merged: boolean;
            reviewDecision:
              | "APPROVED"
              | "CHANGES_REQUESTED"
              | "REVIEW_REQUIRED"
              | null;
            author: { login: string } | null;
            latestOpinionatedReviews: {
              nodes: Array<{
                author: { login: string; avatarUrl: string } | null;
                state: "APPROVED" | "CHANGES_REQUESTED";
              }>;
            };
            commits: {
              nodes: Array<{
                commit: {
                  committedDate: string;
                  statusCheckRollup: {
                    state:
                      | "EXPECTED"
                      | "ERROR"
                      | "FAILURE"
                      | "PENDING"
                      | "SUCCESS";
                    contexts: {
                      nodes: CheckContext[];
                    };
                  } | null;
                };
              }>;
            };
            viewerLatestReview: { submittedAt: string } | null;
          } | null;
        }
      >
    >(`query { ${prQueries} }`);

    const enrichmentMap = new Map<string, PREnrichment>();

    prs.forEach((pr, idx) => {
      const result = data[`pr${idx}`]?.pullRequest;
      if (result) {
        const lastCommit = result.commits.nodes[0]?.commit;
        const lastCommitAt = lastCommit?.committedDate || null;
        const viewerLastReviewAt =
          result.viewerLatestReview?.submittedAt || null;
        let hasNewChanges = false;
        if (viewerLastReviewAt && lastCommitAt) {
          hasNewChanges = new Date(lastCommitAt) > new Date(viewerLastReviewAt);
        }

        // Map GraphQL status to our CI status
        const statusState = lastCommit?.statusCheckRollup?.state;
        let ciStatus: PREnrichment["ciStatus"] = "none";
        if (statusState) {
          if (statusState === "SUCCESS") {
            ciStatus = "success";
          } else if (statusState === "FAILURE" || statusState === "ERROR") {
            ciStatus = "failure";
          } else if (statusState === "PENDING" || statusState === "EXPECTED") {
            ciStatus = "pending";
          }
        }

        // Parse check contexts for detailed info
        const contexts = lastCommit?.statusCheckRollup?.contexts?.nodes || [];
        const ciChecks: PREnrichment["ciChecks"] = contexts.map((ctx) => {
          if (ctx.__typename === "CheckRun") {
            let state: "pending" | "success" | "failure" | "skipped" =
              "pending";
            if (ctx.status === "COMPLETED") {
              if (ctx.conclusion === "SUCCESS") {
                state = "success";
              } else if (
                ctx.conclusion === "SKIPPED" ||
                ctx.conclusion === "NEUTRAL" ||
                ctx.conclusion === "CANCELLED"
              ) {
                state = "skipped";
              } else {
                state = "failure";
              }
            }
            return { name: ctx.name, state };
          } else {
            // StatusContext
            const state =
              ctx.state === "SUCCESS"
                ? "success"
                : ctx.state === "FAILURE" || ctx.state === "ERROR"
                  ? "failure"
                  : "pending";
            return { name: ctx.context, state };
          }
        });

        // Build summary
        let ciSummary = "";
        if (ciChecks.length > 0) {
          const passed = ciChecks.filter((c) => c.state === "success").length;
          const failed = ciChecks.filter((c) => c.state === "failure").length;
          const pending = ciChecks.filter((c) => c.state === "pending").length;
          const skipped = ciChecks.filter((c) => c.state === "skipped").length;

          if (failed > 0) {
            const failedCheck = ciChecks.find((c) => c.state === "failure");
            ciSummary = failedCheck ? failedCheck.name : `${failed} failed`;
          } else if (pending > 0) {
            const pendingCheck = ciChecks.find((c) => c.state === "pending");
            ciSummary = pendingCheck ? pendingCheck.name : `${pending} running`;
          } else {
            const nonSkipped = ciChecks.length - skipped;
            ciSummary =
              nonSkipped > 0 ? `${passed}/${nonSkipped} passed` : "All skipped";
          }
        }

        // Parse latest reviews - deduplicate by user (keep latest)
        const reviewsByUser = new Map<
          string,
          {
            login: string;
            avatarUrl: string;
            state: "APPROVED" | "CHANGES_REQUESTED";
          }
        >();
        for (const review of result.latestOpinionatedReviews?.nodes || []) {
          if (review.author) {
            reviewsByUser.set(review.author.login, {
              login: review.author.login,
              avatarUrl: review.author.avatarUrl,
              state: review.state,
            });
          }
        }
        const latestReviews = Array.from(reviewsByUser.values());

        enrichmentMap.set(`${pr.owner}/${pr.repo}/${pr.number}`, {
          changedFiles: result.changedFiles,
          additions: result.additions,
          deletions: result.deletions,
          updatedAt: result.updatedAt,
          isReadByViewer: result.isReadByViewer,
          authorLogin: result.author?.login ?? null,
          lastCommitAt,
          viewerLastReviewAt,
          hasNewChanges,
          ciStatus,
          ciSummary,
          ciChecks,
          reviewDecision: result.reviewDecision,
          latestReviews,
          inMergeQueue: result.isInMergeQueue,
          merged: result.merged,
        });
      }
    });

    return enrichmentMap;
  }

  async function getPRTitles(
    refs: Array<{ owner: string; repo: string; number: number }>
  ): Promise<Map<string, PRTitleInfo>> {
    const result = new Map<string, PRTitleInfo>();
    if (!batcher || refs.length === 0) return result;

    // Owner/repo are interpolated into the query string — restrict the
    // characters to what repository names can contain.
    const sanitized = refs
      .map((r) => ({
        owner: r.owner.replace(/[^\w.-]/g, ""),
        repo: r.repo.replace(/[^\w.-]/g, ""),
        number: r.number,
      }))
      .filter((r) => r.owner && r.repo && Number.isFinite(r.number));
    if (sanitized.length === 0) return result;

    const refQueries = sanitized
      .map(
        (ref, idx) => `
      r${idx}: repository(owner: "${ref.owner}", name: "${ref.repo}") {
        pullRequest(number: ${ref.number}) { title state }
        issue(number: ${ref.number}) { title state }
      }`
      )
      .join("\n");

    type RefResult = {
      pullRequest: { title: string; state: string } | null;
      issue: { title: string; state: string } | null;
    } | null;

    let data: Record<string, RefResult>;
    try {
      data = await batcher.query<Record<string, RefResult>>(
        `query { ${refQueries} }`
      );
    } catch (e) {
      // A single invisible repo fails the whole query; GitHub still returns
      // partial data alongside the errors.
      const partial = (e as { data?: Record<string, RefResult> })?.data;
      if (!partial || typeof partial !== "object") return result;
      data = partial;
    }

    sanitized.forEach((ref, idx) => {
      const entry = data[`r${idx}`];
      const source = entry?.pullRequest ?? entry?.issue;
      if (source) {
        result.set(`${ref.owner}/${ref.repo}#${ref.number}`, {
          title: source.title,
          state:
            source.state === "MERGED"
              ? "MERGED"
              : source.state === "CLOSED"
                ? "CLOSED"
                : "OPEN",
        });
      }
    });

    return result;
  }

  function getReviewThreads(owner: string, repo: string, number: number) {
    return queryClient.fetchQuery(queries.reviewThreads(owner, repo, number));
  }

  async function resolveThread(threadId: string): Promise<void> {
    if (!batcher) throw new Error("Not initialized");
    await batcher.query(
      `mutation ($input: ResolveReviewThreadInput!) { resolveReviewThread(input: $input) { thread { id } } }`,
      { input: { threadId } }
    );
  }

  async function unresolveThread(threadId: string): Promise<void> {
    if (!batcher) throw new Error("Not initialized");
    await batcher.query(
      `mutation ($input: UnresolveReviewThreadInput!) { unresolveReviewThread(input: $input) { thread { id } } }`,
      { input: { threadId } }
    );
  }

  async function getPendingReview(
    owner: string,
    repo: string,
    number: number
  ): Promise<PendingReview | null> {
    if (!batcher) throw new Error("Not initialized");

    const data = await batcher.query<{
      repository: {
        pullRequest: {
          reviews: { nodes: PendingReview[] };
        };
      };
    }>(
      `
      query ($owner: String!, $repo: String!, $number: Int!) {
        repository(owner: $owner, name: $repo) {
          pullRequest(number: $number) {
            reviews(first: 10, states: [PENDING]) {
              nodes {
                id
                databaseId
                viewerDidAuthor
                comments(first: 100) {
                    nodes { id databaseId body path line startLine }
                }
              }
            }
          }
        }
      }
      `,
      { owner, repo, number }
    );

    const review =
      data.repository.pullRequest.reviews.nodes.find(
        (r) => r.viewerDidAuthor
      ) || null;
    if (!review) return null;

    const threadData = await batcher
      .query<{
        repository: {
          pullRequest: {
            reviewThreads: {
              nodes: Array<{
                diffSide: "LEFT" | "RIGHT";
                comments: {
                  nodes: Array<{
                    id: string;
                    pullRequestReview: { id: string } | null;
                  }>;
                };
              }>;
            };
          };
        };
      }>(
        `query ($owner: String!, $repo: String!, $number: Int!) {
          repository(owner: $owner, name: $repo) {
            pullRequest(number: $number) {
              reviewThreads(first: 100) {
                nodes {
                  diffSide
                  comments(first: 100) {
                    nodes { id pullRequestReview { id } }
                  }
                }
              }
            }
          }
        }`,
        { owner, repo, number }
      )
      .catch(() => null);

    const sideByCommentId = new Map<string, "LEFT" | "RIGHT">();
    for (const thread of threadData?.repository.pullRequest.reviewThreads
      .nodes ?? []) {
      for (const comment of thread.comments.nodes) {
        if (comment.pullRequestReview?.id === review.id) {
          sideByCommentId.set(comment.id, thread.diffSide);
        }
      }
    }

    return {
      ...review,
      comments: {
        nodes: review.comments.nodes.map((comment) => ({
          ...comment,
          diffSide: sideByCommentId.get(comment.id) ?? null,
        })),
      },
    };
  }

  async function getReview(reviewId: string): Promise<{
    id: string;
    databaseId: number;
    state: string;
    submittedAt: string | null;
    viewerDidAuthor: boolean;
    body: string;
  } | null> {
    if (!batcher) throw new Error("Not initialized");
    const data = await batcher.query<{
      node: {
        id: string;
        databaseId: number;
        state: string;
        submittedAt: string | null;
        viewerDidAuthor: boolean;
        body: string;
      } | null;
    }>(
      `query ($id: ID!) {
        node(id: $id) {
          ... on PullRequestReview {
            id
            databaseId
            state
            submittedAt
            viewerDidAuthor
            body
          }
        }
      }`,
      { id: reviewId }
    );
    return data.node;
  }

  async function addPendingComment(
    owner: string,
    repo: string,
    number: number,
    options: {
      path: string;
      line: number;
      body: string;
      side?: "LEFT" | "RIGHT";
      startLine?: number;
      startSide?: "LEFT" | "RIGHT";
    }
  ): Promise<{
    reviewId: string;
    commentId: string;
    commentDatabaseId: number;
  }> {
    if (!batcher) throw new Error("Not initialized");

    const prData = await batcher.query<{
      repository: { pullRequest: { id: string } };
    }>(
      `query ($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $number) { id } } }`,
      { owner, repo, number }
    );

    const side = options.side ?? "RIGHT";
    const input: Record<string, unknown> = {
      pullRequestId: prData.repository.pullRequest.id,
      path: options.path,
      line: options.line,
      side,
      body: options.body,
    };

    if (options.startLine && options.startLine !== options.line) {
      input.startLine = options.startLine;
      input.startSide = options.startSide ?? side;
    }

    const data = await batcher.query<{
      addPullRequestReviewThread: {
        thread: {
          id: string;
          comments: {
            nodes: Array<{
              id: string;
              databaseId: number;
              pullRequestReview: { id: string };
            }>;
          };
        } | null;
      } | null;
    }>(
      `mutation ($input: AddPullRequestReviewThreadInput!) {
        addPullRequestReviewThread(input: $input) {
          thread {
            id
            comments(first: 1) {
              nodes { id databaseId pullRequestReview { id } }
            }
          }
        }
      }`,
      { input }
    );

    // GitHub silently returns a null thread when the line is not part of the
    // diff (e.g. context revealed by expanding a collapsed gap).
    const comment =
      data.addPullRequestReviewThread?.thread?.comments.nodes[0] ?? null;
    if (!comment) {
      throw new Error(
        "GitHub could not anchor the comment to a line in the diff"
      );
    }

    return {
      reviewId: comment.pullRequestReview.id,
      commentId: comment.id,
      commentDatabaseId: comment.databaseId,
    };
  }

  async function deletePendingReview(reviewId: string): Promise<void> {
    if (!batcher) throw new Error("Not initialized");
    await batcher.query(
      `mutation ($input: DeletePullRequestReviewInput!) { deletePullRequestReview(input: $input) { pullRequestReview { id } } }`,
      { input: { pullRequestReviewId: reviewId } }
    );
  }

  async function deletePendingComment(commentId: string): Promise<void> {
    if (!batcher) throw new Error("Not initialized");
    await batcher.query(
      `mutation ($input: DeletePullRequestReviewCommentInput!) { deletePullRequestReviewComment(input: $input) { pullRequestReview { id } } }`,
      { input: { id: commentId } }
    );
  }

  async function updatePendingComment(
    commentId: string,
    body: string
  ): Promise<void> {
    if (!batcher) throw new Error("Not initialized");
    await batcher.query(
      `mutation ($input: UpdatePullRequestReviewCommentInput!) { updatePullRequestReviewComment(input: $input) { pullRequestReviewComment { id } } }`,
      { input: { pullRequestReviewCommentId: commentId, body } }
    );
  }

  async function submitPendingReview(
    reviewId: string,
    event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT",
    body?: string
  ): Promise<{ databaseId: number; submittedAt: string | null } | null> {
    if (!batcher) throw new Error("Not initialized");
    const result = await batcher.query<{
      submitPullRequestReview: {
        pullRequestReview: {
          databaseId: number;
          submittedAt: string | null;
        } | null;
      } | null;
    }>(
      `mutation ($input: SubmitPullRequestReviewInput!) { submitPullRequestReview(input: $input) { pullRequestReview { databaseId submittedAt } } }`,
      { input: { pullRequestReviewId: reviewId, event, body: body ?? "" } }
    );
    const review = result.submitPullRequestReview?.pullRequestReview;
    if (!review) return null;
    return { databaseId: review.databaseId, submittedAt: review.submittedAt };
  }

  async function getReviewReactions(reviewNodeId: string): Promise<Reaction[]> {
    if (!batcher) throw new Error("Not initialized");

    const data = await batcher.query<{
      node: {
        reactions: {
          nodes: Array<{
            id: string;
            databaseId: number;
            content: string;
            user: { login: string };
          }>;
        };
      } | null;
    }>(
      `query ($id: ID!) {
        node(id: $id) {
          ... on PullRequestReview {
            reactions(first: 100) {
              nodes {
                id
                databaseId
                content
                user { login }
              }
            }
          }
        }
      }`,
      { id: reviewNodeId }
    );

    if (!data.node) return [];

    return data.node.reactions.nodes.map(
      (r) =>
        ({
          id: r.databaseId,
          node_id: r.id,
          content: GRAPHQL_REACTION_TO_CONTENT[r.content] ?? r.content,
          user: { login: r.user.login },
        }) as Reaction
    );
  }

  async function prefetchReactionsBatch(
    owner: string,
    repo: string,
    commentItems: Array<{ nodeId: string; databaseId: number }>,
    reviewCommentItems: Array<{ nodeId: string; databaseId: number }>,
    reviewNodeIds: string[]
  ): Promise<Map<number, Reaction[]>> {
    const result = new Map<number, Reaction[]>();

    // Build a map of alias -> { databaseId, type }
    type BatchItem = {
      nodeId: string;
      databaseId: number;
      type: "comment" | "review-comment" | "review";
    };
    const allItems: BatchItem[] = [
      ...commentItems.map((i) => ({ ...i, type: "comment" as const })),
      ...reviewCommentItems.map((i) => ({
        ...i,
        type: "review-comment" as const,
      })),
      ...reviewNodeIds.map((nodeId) => ({
        nodeId,
        databaseId: 0,
        type: "review" as const,
      })),
    ];

    if (allItems.length === 0) return result;

    // Seed cache with empty data to prevent individual fetches
    for (const item of allItems) {
      if (item.type === "comment") {
        queryClient.setQueryData(
          ["reactions", "comment", owner, repo, item.databaseId],
          []
        );
      } else if (item.type === "review-comment") {
        queryClient.setQueryData(
          ["reactions", "review-comment", owner, repo, item.databaseId],
          []
        );
      }
    }

    // Build dynamic GraphQL query
    const fields = allItems
      .map(
        (item, i) => `
      n${i}: node(id: "${item.nodeId}") {
        ... on IssueComment { reactions(first: 100) { nodes { id databaseId content user { login } } } }
        ... on PullRequestReviewComment { reactions(first: 100) { nodes { id databaseId content user { login } } } }
        ... on PullRequestReview { reactions(first: 100) { nodes { id databaseId content user { login } } } }
      }`
      )
      .join("\n");

    try {
      const data = await octokit!.graphql<{
        [key: string]: {
          reactions: {
            nodes: Array<{
              id: string;
              databaseId: number;
              content: string;
              user: { login: string };
            }>;
          };
        } | null;
      }>(`query { ${fields} }`, {});

      for (let i = 0; i < allItems.length; i++) {
        const node = data[`n${i}`];
        if (!node?.reactions) continue;
        const reactions = node.reactions.nodes.map(
          (r) =>
            ({
              id: r.databaseId,
              node_id: r.id,
              content: GRAPHQL_REACTION_TO_CONTENT[r.content] ?? r.content,
              user: { login: r.user.login },
            }) as Reaction
        );
        const item = allItems[i];
        if (item.type === "comment") {
          queryClient.setQueryData(
            ["reactions", "comment", owner, repo, item.databaseId],
            reactions
          );
          result.set(item.databaseId, reactions);
        } else if (item.type === "review-comment") {
          queryClient.setQueryData(
            ["reactions", "review-comment", owner, repo, item.databaseId],
            reactions
          );
          result.set(item.databaseId, reactions);
        } else if (item.type === "review") {
          // Review reactions use local state, not React Query cache
          result.set(-i - 1, reactions);
        }
      }
    } catch {
      // Individual fetches will be triggered as fallback
    }

    return result;
  }

  // Map REST reaction content values to GraphQL enum values
  const REACTION_CONTENT_TO_GRAPHQL: Record<ReactionContent, string> = {
    "+1": "THUMBS_UP",
    "-1": "THUMBS_DOWN",
    laugh: "LAUGH",
    hooray: "HOORAY",
    confused: "CONFUSED",
    heart: "HEART",
    rocket: "ROCKET",
    eyes: "EYES",
  };

  // Map GraphQL enum values back to REST content strings
  const GRAPHQL_REACTION_TO_CONTENT: Record<string, ReactionContent> = {
    THUMBS_UP: "+1",
    THUMBS_DOWN: "-1",
    LAUGH: "laugh",
    HOORAY: "hooray",
    CONFUSED: "confused",
    HEART: "heart",
    ROCKET: "rocket",
    EYES: "eyes",
  };

  async function addReviewReaction(
    reviewNodeId: string,
    content: ReactionContent
  ): Promise<Reaction> {
    if (!batcher) throw new Error("Not initialized");

    const data = await batcher.query<{
      addReaction: {
        reaction: {
          id: string;
          databaseId: number;
          content: string;
          user: { login: string };
        };
      };
    }>(
      `mutation ($input: AddReactionInput!) {
        addReaction(input: $input) {
          reaction {
            id
            databaseId
            content
            user { login }
          }
        }
      }`,
      {
        input: {
          subjectId: reviewNodeId,
          content: REACTION_CONTENT_TO_GRAPHQL[content],
        },
      }
    );

    return {
      id: data.addReaction.reaction.databaseId,
      node_id: data.addReaction.reaction.id,
      content:
        GRAPHQL_REACTION_TO_CONTENT[data.addReaction.reaction.content] ??
        data.addReaction.reaction.content,
      user: { login: data.addReaction.reaction.user.login },
    } as Reaction;
  }

  async function deleteReviewReaction(reactionNodeId: string): Promise<void> {
    if (!batcher) throw new Error("Not initialized");

    await batcher.query(
      `mutation ($input: RemoveReactionInput!) {
        removeReaction(input: $input) {
          reaction { id }
        }
      }`,
      { input: { subjectId: reactionNodeId } }
    );
  }

  async function updateComment(
    owner: string,
    repo: string,
    commentId: number,
    body: string
  ): Promise<ReviewComment> {
    if (!octokit) throw new Error("Not initialized");
    const { data } = await octokit.request(
      "PATCH /repos/{owner}/{repo}/pulls/comments/{comment_id}",
      {
        owner,
        repo,
        comment_id: commentId,
        body,
      }
    );
    return data;
  }

  async function deleteComment(
    owner: string,
    repo: string,
    commentId: number
  ): Promise<void> {
    if (!octokit) throw new Error("Not initialized");
    await octokit.request(
      "DELETE /repos/{owner}/{repo}/pulls/comments/{comment_id}",
      {
        owner,
        repo,
        comment_id: commentId,
      }
    );
  }

  async function updateIssueComment(
    owner: string,
    repo: string,
    commentId: number,
    body: string
  ): Promise<ReviewComment> {
    if (!octokit) throw new Error("Not initialized");
    const { data } = await octokit.request(
      "PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}",
      {
        owner,
        repo,
        comment_id: commentId,
        body,
      }
    );
    return data as unknown as ReviewComment;
  }

  async function deleteIssueComment(
    owner: string,
    repo: string,
    commentId: number
  ): Promise<void> {
    if (!octokit) throw new Error("Not initialized");
    await octokit.request(
      "DELETE /repos/{owner}/{repo}/issues/comments/{comment_id}",
      {
        owner,
        repo,
        comment_id: commentId,
      }
    );
  }

  function getUserProfile(login: string): Promise<UserProfile> {
    if (!octokit) throw new Error("Not initialized");
    return queryClient.fetchQuery(queries.userByLogin(login));
  }

  /** Issue/PR overview for hover cards (issues endpoint serves both kinds). */
  function getIssueOverview(owner: string, repo: string, number: number) {
    if (!octokit) throw new Error("Not initialized");
    return queryClient.fetchQuery(queries.issueOverview(owner, repo, number));
  }

  return {
    // State
    getState,
    subscribe,
    initialize,
    reset,
    setOnUnauthorized,
    setOnRateLimited,
    // State actions
    fetchPRChecks,
    refreshAllPRChecks,
    setPRCheckPollingTargets,
    getPRCheckKey,
    // API methods
    searchPRs,
    fetchInvolvedPRs,
    fetchUserTeams,
    searchRepos,
    searchUsers,
    getPR,
    getPRStack,
    getPRFiles,
    getPRFilesForRange,
    getCommitFiles,
    getSingleCommit,
    getRawGitCommit,
    getMergeCommitFiles,
    getRawCompareDiff,
    getPRComments,
    createPRComment,
    createFileLevelComment,
    getPRReviews,
    getPRReviewsFresh,
    getReviewComments,
    createPRReview,
    submitPRReview,
    deletePRReview,
    getPRChecks: getPRChecksForSha,
    prefetchChecksBatch,
    getWorkflowRuns: getWorkflowRunsForSha,
    approveWorkflowRun,
    mergePR,
    mergePRAsync,
    dequeuePullRequest,
    enqueuePullRequest,
    getPRCommits,
    getCommitsForHeadSha,
    getPRConversation,
    createPRConversationComment,
    getPRTimeline,
    getPushVersions,
    getFileContent,
    requestReviewers,
    removeReviewers,
    getRepoCollaborators,
    addAssignees,
    removeAssignees,
    getRepoLabels,
    addLabels,
    removeLabel,
    convertToDraft,
    markReadyForReview,
    updateBranch,
    closePR,
    reopenPR,
    updatePR,
    getRepoBranches,
    deleteBranch,
    restoreBranch,
    // Reactions
    getIssueReactions,
    addIssueReaction,
    deleteIssueReaction,
    getCommentReactions,
    addCommentReaction,
    deleteCommentReaction,
    // Review comment reactions
    getReviewCommentReactions,
    addReviewCommentReaction,
    deleteReviewCommentReaction,
    // GraphQL
    graphql,
    getPREnrichment,
    getPRTitles,
    getReviewThreads,
    resolveThread,
    unresolveThread,
    getPendingReview,
    getReview,
    addPendingComment,
    deletePendingComment,
    updatePendingComment,
    submitPendingReview,
    deletePendingReview,
    // Review reactions
    prefetchReactionsBatch,
    getReviewReactions,
    addReviewReaction,
    deleteReviewReaction,
    updateComment,
    deleteComment,
    updateIssueComment,
    deleteIssueComment,
    getUserProfile,
    getIssueOverview,
    invalidatePR,
  };
}

// ============================================================================
// Context
// ============================================================================

export type GitHubStore = ReturnType<typeof createGitHubStore>;

const GitHubContext = createContext<GitHubStore | null>(null);

// ============================================================================
// Provider
// ============================================================================

export function GitHubProvider({ children }: { children: ReactNode }) {
  const {
    token,
    isAuthenticated,
    logout,
    setRateLimited,
    refreshAccessToken,
    authFlow,
  } = useAuth();
  const storeRef = useRef<GitHubStore | null>(null);

  if (!storeRef.current) {
    storeRef.current = createGitHubStore();
  }

  const store = storeRef.current;

  // Set up unauthorized handler: try refresh for web flow before logging out
  useEffect(() => {
    store.setOnUnauthorized(async () => {
      const { getEffectiveToken, isTokenStillValid } = await import("./auth");
      const currentToken = getEffectiveToken();
      // GitHub returns 401 for many request-specific reasons; only treat
      // it as a session-killer if /user also rejects the token.
      if (currentToken && (await isTokenStillValid(currentToken))) return;

      if (authFlow === "web") {
        const refreshed = await refreshAccessToken();
        if (refreshed) {
          const newToken = getEffectiveToken();
          if (newToken) store.initialize(newToken);
          return;
        }
      }
      logout();
    });
  }, [store, logout, refreshAccessToken, authFlow]);

  // Set up rate limit handler
  useEffect(() => {
    store.setOnRateLimited(() => setRateLimited(true));
  }, [store, setRateLimited]);

  useEffect(() => {
    if (isAuthenticated && token) {
      store.initialize(token);
    } else {
      store.reset();
    }
  }, [store, token, isAuthenticated]);

  // Auto-refresh PR list every 60 seconds (React Query handles this via staleTime + refetchOnWindowFocus)
  // The prList query is managed by React Query; no manual interval needed here.

  // Auto-refresh PR checks every 30 seconds
  useEffect(() => {
    const interval = setInterval(() => {
      if (store.getState().ready && document.visibilityState === "visible") {
        store.refreshAllPRChecks(false);
      }
    }, 30_000);
    return () => clearInterval(interval);
  }, [store]);

  return (
    <GitHubContext.Provider value={store}>{children}</GitHubContext.Provider>
  );
}

// ============================================================================
// Hooks
// ============================================================================

export function useGitHubStore() {
  const store = useContext(GitHubContext);
  if (!store) {
    throw new Error("useGitHubStore must be used within GitHubProvider");
  }
  return store;
}

export function useGitHubSelector<T>(selector: (state: GitHubState) => T): T {
  const store = useGitHubStore();
  return useSyncExternalStore(
    store.subscribe,
    () => selector(store.getState()),
    () => selector(store.getState())
  );
}

// Convenience hooks
export function useGitHubReady() {
  const ready = useGitHubSelector((s) => s.ready);
  const error = useGitHubSelector((s) => s.error);
  return { ready, error };
}

export function useCurrentUser(): CurrentUserData | null {
  const { ready } = useGitHubReady();
  const { data } = useQuery({ ...queries.currentUser(), enabled: ready });
  return data ?? null;
}

export function usePRChecks(owner: string, repo: string, number: number) {
  const store = useGitHubStore();
  const ready = useGitHubSelector((s) => s.ready);
  const key = store.getPRCheckKey(owner, repo, number);
  const checkState = useGitHubSelector((s) => s.prChecks.get(key));

  useEffect(() => {
    if (ready && !checkState?.lastFetchedAt) {
      store.fetchPRChecks(owner, repo, number);
    }
  }, [ready, store, owner, repo, number, checkState?.lastFetchedAt]);

  return {
    status: checkState?.status || null,
    loading: checkState?.loading || false,
    refresh: () => store.fetchPRChecks(owner, repo, number),
  };
}

export function useRefreshAll() {
  const store = useGitHubStore();
  return useCallback(() => {
    queryClient.invalidateQueries({ queryKey: ["pr-list"] });
    store.refreshAllPRChecks();
  }, [store]);
}

/**
 * Hook that throws if GitHub is not ready.
 * Use in components that require GitHub to be available.
 */
export function useGitHub(): GitHubStore {
  const store = useGitHubStore();
  const { ready, error } = useGitHubReady();

  if (error) {
    throw new Error(error);
  }

  if (!ready) {
    throw new Error("GitHub client not ready");
  }

  return store;
}

// Legacy compatibility - type alias
export type GitHubClient = GitHubStore;
