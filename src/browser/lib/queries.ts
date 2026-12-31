// Query factory conventions:
//
// - Each factory returns `queryOptions({ queryKey, queryFn, ... })` for use with
//   `useQuery`, `prefetchQuery`, `queryClient.getQueryData`, etc.
//
// - Derived / filtered views use `select` on the same query rather than a
//   separate query key, e.g.:
//     useQuery({ ...queries.currentUser(), select: (u) => u.login })
//
// - Queries with `meta: { persist: true }` are persisted to IndexedDB across
//   sessions via PersistQueryClientProvider. Use for slow-changing data (user
//   profile, collaborators, labels) but NOT for fast-moving data (PR list).
//
// - Queries with `meta: { immutable: true }` are tied to an immutable identifier
//   (e.g. a commit SHA) and will never change. The global query client uses
//   this flag to suppress refetch-on-window-focus. Pair with `staleTime: Infinity`.
//
// - Mutations follow this pattern:
//     useMutation({
//       mutationFn: myMutationFn,
//       onSuccess: (result, variables) => {
//         queryClient.setQueryData(queries.foo(id).queryKey, (old) => update(old, result));
//       },
//       onSettled: () => queryClient.invalidateQueries({ queryKey: queries.foo(id).queryKey }),
//     })

import {
  infiniteQueryOptions,
  keepPreviousData,
  queryOptions,
} from "@tanstack/react-query";
import { getOctokit } from "./github-client";
import * as PersistentCache from "./persistent-cache";
import type {
  CurrentUserData,
  DescriptionEditHistory,
  IssueComment,
  PRCommit,
  PRSearchResult,
  PullRequest,
  PullRequestFile,
  PullRequestStackData,
  PushVersion,
  Review,
  ReviewComment,
  ReviewThread,
  TimelineEvent,
  UserProfile,
} from "../contexts/github";
import type { components } from "@octokit/openapi-types";
import type { MergeMessageSettings } from "./merge-message";

type AnyUser =
  | components["schemas"]["private-user"]
  | components["schemas"]["public-user"];

function toCurrentUserData(user: AnyUser): CurrentUserData {
  return {
    id: user.id,
    login: user.login,
    name: user.name ?? null,
    email: user.email ?? null,
    avatar_url: user.avatar_url,
    html_url: user.html_url,
    bio: user.bio ?? null,
    company: user.company ?? null,
    location: user.location ?? null,
  };
}

const reviewCommentFields = `
  id databaseId body bodyHTML path line originalLine startLine
  originalCommit { oid }
  diffHunk author { login avatarUrl } createdAt updatedAt
  replyTo { databaseId }
  pullRequestReview { databaseId author { login avatarUrl } }
`;

export const queries = {
  currentUser: () =>
    queryOptions({
      queryKey: ["user", "current"],
      queryFn: async ({ signal }) => {
        const r = await getOctokit().request("GET /user", {
          request: { signal },
        });
        return toCurrentUserData(r.data);
      },
      staleTime: 5 * 60_000,
      meta: { persist: true },
    }),

  checksByCommit: (owner: string, repo: string, sha: string) =>
    queryOptions({
      queryKey: ["checks", owner, repo, sha],
      queryFn: async ({ signal }) => {
        const [checkRunsRes, statusRes] = await Promise.all([
          getOctokit().request(
            "GET /repos/{owner}/{repo}/commits/{ref}/check-runs",
            { owner, repo, ref: sha, request: { signal } }
          ),
          getOctokit().request(
            "GET /repos/{owner}/{repo}/commits/{ref}/status",
            { owner, repo, ref: sha, request: { signal } }
          ),
        ]);
        return {
          checkRuns: checkRunsRes.data
            .check_runs as components["schemas"]["check-run"][],
          status:
            statusRes.data as components["schemas"]["combined-commit-status"],
        };
      },
      staleTime: 300_000,
    }),

  workflowRunsByCommit: (owner: string, repo: string, sha: string) =>
    queryOptions({
      queryKey: ["workflow-runs", owner, repo, sha],
      queryFn: async ({ signal }) => {
        const res = await getOctokit().request(
          "GET /repos/{owner}/{repo}/actions/runs",
          { owner, repo, head_sha: sha, per_page: 50, request: { signal } }
        );
        return {
          workflow_runs: res.data.workflow_runs as Array<{
            id: number;
            name: string | null;
            status: string | null;
            conclusion: string | null;
            html_url: string;
            head_sha: string;
          }>,
        };
      },
      staleTime: 300_000,
    }),

  collaborators: (owner: string, repo: string) =>
    queryOptions({
      queryKey: ["collaborators", owner, repo],
      queryFn: async ({ signal }) => {
        const res = await getOctokit().request(
          "GET /repos/{owner}/{repo}/collaborators",
          { owner, repo, per_page: 100, request: { signal } }
        );
        return res.data as components["schemas"]["collaborator"][];
      },
      staleTime: 5 * 60_000,
      meta: { persist: true },
    }),

  orgTeams: (org: string) =>
    queryOptions({
      queryKey: ["org-teams", org],
      queryFn: async ({ signal }) => {
        try {
          const res = await getOctokit().request("GET /orgs/{org}/teams", {
            org,
            per_page: 100,
            request: { signal },
          });
          return res.data as components["schemas"]["team-simple"][];
        } catch (e) {
          // Personal repos have no organization teams.
          if (e && typeof e === "object" && "status" in e && e.status === 404) {
            return [];
          }
          throw e;
        }
      },
      staleTime: 5 * 60_000,
      meta: { persist: true },
    }),

  orgMembers: (org: string) =>
    queryOptions({
      queryKey: ["org-members", org],
      queryFn: async ({ signal }) => {
        const members: components["schemas"]["simple-user"][] = [];
        try {
          let page = 1;
          while (true) {
            const { data } = await getOctokit().request(
              "GET /orgs/{org}/members",
              { org, per_page: 100, page, request: { signal } }
            );
            members.push(...(data as components["schemas"]["simple-user"][]));
            if (data.length < 100) break;
            page++;
          }
        } catch (e) {
          // User-owned repos have no organization; orgs may also hide their
          // member list (403/404).
          if (e && typeof e === "object" && "status" in e) {
            const status = e.status;
            if (status === 403 || status === 404) return members;
          }
          throw e;
        }
        return members;
      },
      staleTime: 5 * 60_000,
      meta: { persist: true },
    }),

  labels: (owner: string, repo: string) =>
    queryOptions({
      queryKey: ["labels", owner, repo],
      queryFn: async ({ signal }) => {
        const allLabels: Array<{
          name: string;
          color: string;
          description: string | null;
        }> = [];
        let page = 1;
        while (true) {
          const { data } = await getOctokit().request(
            "GET /repos/{owner}/{repo}/labels",
            { owner, repo, per_page: 100, page, request: { signal } }
          );
          for (const l of data) {
            allLabels.push({
              name: l.name,
              color: l.color,
              description: l.description ?? null,
            });
          }
          if (data.length < 100) break;
          page++;
        }
        return allLabels;
      },
      staleTime: 5 * 60_000,
      meta: { persist: true },
    }),

  searchPRs: (query: string, page = 1, perPage = 30) =>
    queryOptions({
      queryKey: ["search", "prs", query, page, perPage],
      queryFn: async ({ signal }) => {
        const res = await getOctokit().request("GET /search/issues", {
          q: query,
          sort: "updated",
          order: "desc",
          per_page: perPage,
          page,
          request: { signal },
        });
        return res.data;
      },
      staleTime: 300_000,
      placeholderData: keepPreviousData,
    }),

  searchRepos: (query: string) =>
    queryOptions({
      queryKey: ["search", "repos", query],
      queryFn: async ({ signal }) => {
        const res = await getOctokit().request("GET /search/repositories", {
          q: query,
          order: "desc",
          per_page: 10,
          request: { signal },
        });
        return res.data;
      },
      staleTime: 60_000,
    }),

  searchUsers: (query: string) =>
    queryOptions({
      queryKey: ["search", "users", query],
      queryFn: async ({ signal }) => {
        const res = await getOctokit().request("GET /search/users", {
          q: query,
          per_page: 8,
          request: { signal },
        });
        return res.data;
      },
      staleTime: 60_000,
    }),

  pullRequest: (owner: string, repo: string, number: number) =>
    queryOptions({
      queryKey: ["pull-request", owner, repo, number],
      queryFn: async ({ signal }) => {
        const res = await getOctokit().request(
          "GET /repos/{owner}/{repo}/pulls/{pull_number}",
          {
            owner,
            repo,
            pull_number: number,
            headers: { accept: "application/vnd.github.full+json" },
            request: { signal },
          }
        );
        return res.data as PullRequest;
      },
      staleTime: 30_000,
    }),

  pullRequestFiles: (owner: string, repo: string, number: number) =>
    queryOptions({
      queryKey: ["pull-request", owner, repo, number, "files"],
      queryFn: async ({ signal }) => {
        const files: PullRequestFile[] = [];
        let page = 1;
        while (true) {
          const { data } = await getOctokit().request(
            "GET /repos/{owner}/{repo}/pulls/{pull_number}/files",
            {
              owner,
              repo,
              pull_number: number,
              per_page: 100,
              page,
              request: { signal },
            }
          );
          files.push(...data);
          if (data.length < 100) break;
          page++;
        }
        return files;
      },
      staleTime: 30_000,
    }),

  pullRequestCommits: (owner: string, repo: string, number: number) =>
    queryOptions({
      queryKey: ["pull-request", owner, repo, number, "commits"],
      queryFn: async ({ signal }) => {
        const commits: PRCommit[] = [];
        for (let page = 1; ; page++) {
          const res = await getOctokit().request(
            "GET /repos/{owner}/{repo}/pulls/{pull_number}/commits",
            {
              owner,
              repo,
              pull_number: number,
              per_page: 100,
              page,
              request: { signal },
            }
          );
          commits.push(...res.data);
          if (res.data.length < 100) return commits;
        }
      },
      staleTime: 30_000,
    }),

  pullRequestPushVersions: (owner: string, repo: string, number: number) =>
    queryOptions({
      queryKey: ["pull-request", owner, repo, number, "push-versions"],
      queryFn: async ({ signal }) => {
        interface ForcePushNode {
          createdAt: string;
          beforeCommit: { oid: string } | null;
          afterCommit: { oid: string } | null;
        }
        const data = await getOctokit().graphql<{
          repository: {
            pullRequest: {
              createdAt: string;
              timelineItems: { nodes: ForcePushNode[] };
            };
          };
        }>(
          `query GetPushVersions($owner: String!, $repo: String!, $number: Int!) {
            repository(owner: $owner, name: $repo) {
              pullRequest(number: $number) {
                createdAt
                timelineItems(itemTypes: [HEAD_REF_FORCE_PUSHED_EVENT], first: 100) {
                  nodes {
                    ... on HeadRefForcePushedEvent {
                      createdAt
                      beforeCommit { oid }
                      afterCommit { oid }
                    }
                  }
                }
              }
            }
          }`,
          { owner, repo, number, request: { signal } }
        );

        const prData = data.repository.pullRequest;
        const events = (prData.timelineItems.nodes || [])
          .filter((e) => e.createdAt)
          .sort(
            (a, b) =>
              new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
          );

        if (events.length === 0) return [] as PushVersion[];

        const versions: PushVersion[] = [];

        if (events[0].beforeCommit) {
          versions.push({
            version: 1,
            sha: events[0].beforeCommit.oid,
            pushedAt: prData.createdAt,
          });
        }

        for (const event of events) {
          if (event.afterCommit) {
            versions.push({
              version: versions.length + 1,
              sha: event.afterCommit.oid,
              pushedAt: event.createdAt,
              beforeSha: event.beforeCommit?.oid,
            });
          }
        }

        return versions;
      },
      staleTime: 30_000,
    }),

  pullRequestStack: (owner: string, repo: string, number: number) =>
    queryOptions({
      queryKey: ["pull-request", owner, repo, number, "stack"],
      queryFn: async ({ signal }) => {
        interface StackEntryNode {
          position: number;
          pullRequest: {
            number: number;
            title: string;
            state: string;
            merged: boolean;
            isDraft: boolean;
          };
        }
        const data = await getOctokit().graphql<{
          repository: {
            pullRequest: {
              stack: {
                id: string;
                number: number;
                size: number;
                baseRefName: string;
                entries: { edges: Array<{ node: StackEntryNode }> };
              } | null;
            };
          };
        }>(
          `query GetPullRequestStack($owner: String!, $repo: String!, $number: Int!) {
            repository(owner: $owner, name: $repo) {
              pullRequest(number: $number) {
                stack {
                  id
                  number
                  size
                  baseRefName
                  entries(first: 100) {
                    edges {
                      node {
                        position
                        pullRequest {
                          number
                          title
                          state
                          merged
                          isDraft
                        }
                      }
                    }
                  }
                }
              }
            }
          }`,
          { owner, repo, number, request: { signal } }
        );

        const stack = data.repository.pullRequest.stack;
        if (!stack) return null;

        const entries = (stack.entries.edges ?? [])
          .map(({ node }) => node)
          .sort((a, b) => a.position - b.position);

        return {
          id: stack.id,
          number: stack.number,
          size: stack.size,
          baseRefName: stack.baseRefName,
          entries,
        } satisfies PullRequestStackData;
      },
      staleTime: 30_000,
    }),

  pullRequestDescriptionEdits: (owner: string, repo: string, number: number) =>
    queryOptions({
      queryKey: ["pull-request", owner, repo, number, "description-edits"],
      queryFn: async ({ signal }): Promise<DescriptionEditHistory> => {
        const data = await getOctokit().graphql<{
          repository: {
            pullRequest: {
              createdAt: string;
              userContentEdits: {
                pageInfo: { hasNextPage: boolean };
                nodes: Array<{
                  id: string;
                  editedAt: string;
                  deletedAt: string | null;
                  editor: { login: string; avatarUrl: string } | null;
                }>;
              } | null;
            };
          };
        }>(
          `query GetDescriptionEdits($owner: String!, $repo: String!, $number: Int!) {
            repository(owner: $owner, name: $repo) {
              pullRequest(number: $number) {
                createdAt
                userContentEdits(first: 100) {
                  pageInfo { hasNextPage }
                  nodes { id editedAt deletedAt editor { login avatarUrl } }
                }
              }
            }
          }`,
          { owner, repo, number, request: { signal } }
        );
        const { createdAt, userContentEdits } = data.repository.pullRequest;
        // GitHub records the original post as the oldest history entry,
        // stamped with the PR's creation time.
        const created = new Date(createdAt).getTime();
        const nodes = [...(userContentEdits?.nodes ?? [])].sort(
          (a, b) =>
            new Date(b.editedAt).getTime() - new Date(a.editedAt).getTime()
        );
        return {
          versions: nodes.map((node, i) => ({
            id: node.id,
            editedAt: node.editedAt,
            editor: node.editor,
            isOriginal: new Date(node.editedAt).getTime() === created,
            deleted: node.deletedAt !== null,
            previousId: nodes[i + 1]?.id ?? null,
          })),
          truncated: userContentEdits?.pageInfo.hasNextPage ?? false,
        };
      },
      staleTime: 30_000,
    }),

  /** Full text of one description version; null once deleted on GitHub. */
  descriptionVersionBody: (id: string) =>
    queryOptions({
      queryKey: ["description-version", id],
      queryFn: async ({ signal }) => {
        const data = await getOctokit().graphql<{
          node: { diff: string | null } | null;
        }>(
          `query GetDescriptionVersion($id: ID!) {
            node(id: $id) { ... on UserContentEdit { diff } }
          }`,
          { id, request: { signal } }
        );
        // Despite its name, `diff` holds the whole description at that version.
        return data.node?.diff?.replace(/\r\n/g, "\n") ?? null;
      },
      staleTime: Infinity,
      gcTime: 5 * 60_000,
      meta: { immutable: true },
    }),

  pullRequestComments: (owner: string, repo: string, number: number) =>
    queryOptions({
      queryKey: ["pull-request", owner, repo, number, "comments"],
      queryFn: async ({ signal }) => {
        const comments: ReviewComment[] = [];
        let page = 1;
        while (true) {
          const { data } = await getOctokit().request(
            "GET /repos/{owner}/{repo}/pulls/{pull_number}/comments",
            {
              owner,
              repo,
              pull_number: number,
              per_page: 100,
              page,
              headers: { accept: "application/vnd.github.full+json" },
              request: { signal },
            }
          );
          comments.push(...(data as ReviewComment[]));
          if (data.length < 100) break;
          page++;
        }
        return comments;
      },
      staleTime: 30_000,
    }),

  pullRequestReviews: (owner: string, repo: string, number: number) =>
    queryOptions({
      queryKey: ["pull-request", owner, repo, number, "reviews"],
      queryFn: async ({ signal }) => {
        const reviews: Review[] = [];
        let page = 1;
        while (true) {
          const { data } = await getOctokit().request(
            "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews",
            {
              owner,
              repo,
              pull_number: number,
              per_page: 100,
              page,
              headers: { accept: "application/vnd.github.full+json" },
              request: { signal },
            }
          );
          reviews.push(...(data as Review[]));
          if (data.length < 100) break;
          page++;
        }
        return reviews;
      },
      staleTime: 30_000,
    }),

  pullRequestConversation: (owner: string, repo: string, number: number) =>
    queryOptions({
      queryKey: ["pull-request", owner, repo, number, "conversation"],
      queryFn: async ({ signal }) => {
        const comments: IssueComment[] = [];
        let page = 1;
        while (true) {
          const { data } = await getOctokit().request(
            "GET /repos/{owner}/{repo}/issues/{issue_number}/comments",
            {
              owner,
              repo,
              issue_number: number,
              per_page: 100,
              page,
              headers: { accept: "application/vnd.github.full+json" },
              request: { signal },
            }
          );
          comments.push(...(data as IssueComment[]));
          if (data.length < 100) break;
          page++;
        }
        return comments;
      },
      staleTime: 30_000,
    }),

  pullRequestTimeline: (owner: string, repo: string, number: number) =>
    queryOptions({
      queryKey: ["pull-request", owner, repo, number, "timeline"],
      queryFn: async ({ signal }) => {
        const events: TimelineEvent[] = [];
        let page = 1;
        while (true) {
          const { data } = await getOctokit().request(
            "GET /repos/{owner}/{repo}/issues/{issue_number}/timeline",
            {
              owner,
              repo,
              issue_number: number,
              per_page: 100,
              page,
              request: { signal },
            }
          );
          events.push(...(data as TimelineEvent[]));
          if (data.length < 100) break;
          page++;
        }
        return events;
      },
      staleTime: 30_000,
    }),

  reviewThreads: (owner: string, repo: string, number: number) =>
    queryOptions({
      queryKey: ["pull-request", owner, repo, number, "review-threads"],
      queryFn: async ({ signal }) => {
        type PageInfo = { hasNextPage: boolean; endCursor: string | null };
        interface RawReviewThread {
          id: string;
          isResolved: boolean;
          isOutdated: boolean;
          resolvedBy: { login: string; avatarUrl: string } | null;
          comments: {
            pageInfo: PageInfo;
            nodes: Array<{
              id: string;
              databaseId: number;
              body: string;
              bodyHTML: string;
              path: string;
              line: number | null;
              originalLine: number | null;
              startLine: number | null;
              originalCommit: { oid: string } | null;
              diffHunk: string | null;
              author: { login: string; avatarUrl: string } | null;
              createdAt: string;
              updatedAt: string;
              replyTo: { databaseId: number } | null;
              pullRequestReview: {
                databaseId: number;
                author: { login: string; avatarUrl: string } | null;
              } | null;
            }>;
          };
        }
        const fetchPage = (after: string | null) =>
          getOctokit().graphql<{
            repository: {
              viewerPermission: string | null;
              mergeCommitAllowed: boolean;
              squashMergeAllowed: boolean;
              rebaseMergeAllowed: boolean;
              viewerDefaultMergeMethod: "MERGE" | "SQUASH" | "REBASE";
              deleteBranchOnMerge: boolean;
              mergeCommitTitle: MergeMessageSettings["mergeTitle"];
              mergeCommitMessage: MergeMessageSettings["mergeMessage"];
              squashMergeCommitTitle: MergeMessageSettings["squashTitle"];
              squashMergeCommitMessage: MergeMessageSettings["squashMessage"];
              mergeQueue: { id: string } | null;
              pullRequest: {
                viewerCanMergeAsAdmin: boolean;
                isInMergeQueue: boolean;
                baseRef: {
                  rules: {
                    nodes: Array<{
                      type: string;
                      parameters: {
                        __typename: string;
                        allowedMergeMethods?: string[];
                      } | null;
                    }>;
                  };
                } | null;
                reviewThreads: { nodes: RawReviewThread[]; pageInfo: PageInfo };
              };
            };
          }>(
            `
          query ($owner: String!, $repo: String!, $number: Int!, $after: String) {
            repository(owner: $owner, name: $repo) {
              viewerPermission
              mergeCommitAllowed
              squashMergeAllowed
              rebaseMergeAllowed
              viewerDefaultMergeMethod
              deleteBranchOnMerge
              mergeCommitTitle
              mergeCommitMessage
              squashMergeCommitTitle
              squashMergeCommitMessage
              mergeQueue {
                id
              }
              pullRequest(number: $number) {
                viewerCanMergeAsAdmin
                isInMergeQueue
                baseRef {
                  rules(first: 50) {
                    nodes {
                      type
                      parameters {
                        __typename
                        ... on PullRequestParameters {
                          allowedMergeMethods
                        }
                      }
                    }
                  }
                }
                reviewThreads(first: 100, after: $after) {
                  pageInfo { hasNextPage endCursor }
                  nodes {
                    id
                    isResolved
                    isOutdated
                    resolvedBy { login avatarUrl }
                    comments(first: 100) {
                      pageInfo { hasNextPage endCursor }
                      nodes {
                        ${reviewCommentFields}
                      }
                    }
                  }
                }
              }
            }
          }
        `,
            { owner, repo, number, after, request: { signal } }
          );
        const data = await fetchPage(null);
        let connection = data.repository.pullRequest.reviewThreads;
        const rawThreads = [...connection.nodes];
        while (connection.pageInfo.hasNextPage) {
          connection = (await fetchPage(connection.pageInfo.endCursor))
            .repository.pullRequest.reviewThreads;
          rawThreads.push(...connection.nodes);
        }
        await Promise.all(
          rawThreads.map(async (thread) => {
            let comments = thread.comments;
            while (comments.pageInfo.hasNextPage) {
              const next = await getOctokit().graphql<{
                node: { comments: RawReviewThread["comments"] };
              }>(
                `query ($id: ID!, $after: String) {
                node(id: $id) { ... on PullRequestReviewThread {
                  comments(first: 100, after: $after) {
                    pageInfo { hasNextPage endCursor }
                    nodes { ${reviewCommentFields} }
                  }
                } }
              }`,
                {
                  id: thread.id,
                  after: comments.pageInfo.endCursor,
                  request: { signal },
                }
              );
              comments = next.node.comments;
              thread.comments.nodes.push(...comments.nodes);
            }
          })
        );
        const threads: ReviewThread[] = rawThreads.map((thread) => {
          const firstComment = thread.comments.nodes[0];
          return {
            ...thread,
            pullRequestReview: firstComment?.pullRequestReview ?? null,
          };
        });
        // Branch rulesets can restrict which merge methods are permitted on
        // the base branch. If any PULL_REQUEST rule specifies a non-empty
        // allowedMergeMethods list, intersect with the repo-level flags.
        const ruleNodes =
          data.repository.pullRequest.baseRef?.rules?.nodes ?? [];
        let branchAllowsMerge = true;
        let branchAllowsSquash = true;
        let branchAllowsRebase = true;
        for (const rule of ruleNodes) {
          if (rule.type !== "PULL_REQUEST") continue;
          const methods = rule.parameters?.allowedMergeMethods;
          if (!methods || methods.length === 0) continue;
          branchAllowsMerge = branchAllowsMerge && methods.includes("MERGE");
          branchAllowsSquash = branchAllowsSquash && methods.includes("SQUASH");
          branchAllowsRebase = branchAllowsRebase && methods.includes("REBASE");
        }
        return {
          threads,
          viewerPermission: data.repository.viewerPermission,
          viewerCanMergeAsAdmin:
            data.repository.pullRequest.viewerCanMergeAsAdmin,
          allowMergeCommit:
            data.repository.mergeCommitAllowed && branchAllowsMerge,
          allowSquashMerge:
            data.repository.squashMergeAllowed && branchAllowsSquash,
          allowRebaseMerge:
            data.repository.rebaseMergeAllowed && branchAllowsRebase,
          // The method GitHub preselects: the viewer's last one in this repo.
          defaultMergeMethod:
            data.repository.viewerDefaultMergeMethod.toLowerCase() as
              | "merge"
              | "squash"
              | "rebase",
          deleteBranchOnMerge: data.repository.deleteBranchOnMerge,
          mergeMessageSettings: {
            mergeTitle: data.repository.mergeCommitTitle,
            mergeMessage: data.repository.mergeCommitMessage,
            squashTitle: data.repository.squashMergeCommitTitle,
            squashMessage: data.repository.squashMergeCommitMessage,
          },
          hasMergeQueue: data.repository.mergeQueue !== null,
          isInMergeQueue: data.repository.pullRequest.isInMergeQueue,
        };
      },
      staleTime: 30_000,
    }),

  issueReactions: (owner: string, repo: string, issueNumber: number) =>
    queryOptions({
      queryKey: ["reactions", "issue", owner, repo, issueNumber],
      queryFn: async ({ signal }) => {
        const res = await getOctokit().request(
          "GET /repos/{owner}/{repo}/issues/{issue_number}/reactions",
          {
            owner,
            repo,
            issue_number: issueNumber,
            per_page: 100,
            request: { signal },
          }
        );
        return res.data as components["schemas"]["reaction"][];
      },
      staleTime: 5 * 60_000,
    }),

  commentReactions: (owner: string, repo: string, commentId: number) =>
    queryOptions({
      queryKey: ["reactions", "comment", owner, repo, commentId],
      queryFn: async ({ signal }) => {
        const res = await getOctokit().request(
          "GET /repos/{owner}/{repo}/issues/comments/{comment_id}/reactions",
          {
            owner,
            repo,
            comment_id: commentId,
            per_page: 100,
            request: { signal },
          }
        );
        return res.data as components["schemas"]["reaction"][];
      },
      staleTime: 5 * 60_000,
    }),

  reviewCommentReactions: (owner: string, repo: string, commentId: number) =>
    queryOptions({
      queryKey: ["reactions", "review-comment", owner, repo, commentId],
      queryFn: async ({ signal }) => {
        const res = await getOctokit().request(
          "GET /repos/{owner}/{repo}/pulls/comments/{comment_id}/reactions",
          {
            owner,
            repo,
            comment_id: commentId,
            per_page: 100,
            request: { signal },
          }
        );
        return res.data as components["schemas"]["reaction"][];
      },
      staleTime: 5 * 60_000,
    }),

  userByLogin: (login: string) =>
    queryOptions({
      queryKey: ["user", login],
      queryFn: async ({ signal }) => {
        const res = await getOctokit().request("GET /users/{username}", {
          username: login,
          request: { signal },
        });
        return res.data as UserProfile;
      },
      staleTime: 60 * 60_000,
      meta: { persist: true },
    }),

  /** Teams in `org` that `login` belongs to, as visible to the viewer. Empty
   *  when `org` is a user account. `missingScope` means the token lacks
   *  `read:org`, which GitHub requires for any query selecting team fields. */
  userOrgTeams: (org: string, login: string) =>
    queryOptions({
      queryKey: ["user-org-teams", org, login],
      queryFn: async ({ signal }) => {
        try {
          const res = await getOctokit().graphql<{
            repositoryOwner: {
              teams?: { nodes: OrgTeam[] };
            } | null;
          }>(
            `query($org: String!, $login: String!) {
              repositoryOwner(login: $org) {
                ... on Organization {
                  teams(first: 100, userLogins: [$login]) { nodes { name slug url } }
                }
              }
            }`,
            { org, login, request: { signal } }
          );
          const teams = (res.repositoryOwner?.teams?.nodes ?? []).sort((a, b) =>
            a.slug.localeCompare(b.slug)
          );
          return { teams, missingScope: false };
        } catch (e) {
          if (isInsufficientScopes(e)) return { teams: [], missingScope: true };
          throw e;
        }
      },
      // A missing scope can be granted at any time (e.g. by editing the PAT),
      // so re-check it on every hover instead of trusting the cached refusal.
      staleTime: (query) => (query.state.data?.missingScope ? 0 : 60 * 60_000),
      meta: { persist: true },
    }),

  /** Issue/PR overview for hover cards. The issues endpoint serves both
   *  kinds; pull_request.merged_at distinguishes merged PRs. */
  issueOverview: (owner: string, repo: string, number: number) =>
    queryOptions({
      queryKey: ["issue-overview", owner, repo, number],
      queryFn: async ({ signal }) => {
        const res = await getOctokit().request(
          "GET /repos/{owner}/{repo}/issues/{issue_number}",
          { owner, repo, issue_number: number, request: { signal } }
        );
        return res.data;
      },
      staleTime: 5 * 60_000,
      meta: { persist: true },
    }),

  singleCommit: (owner: string, repo: string, ref: string, prKey?: string) =>
    queryOptions({
      queryKey: ["single-commit", owner, repo, ref, "files-v2"],
      queryFn: async ({ signal }) => {
        const key = `commit-v2:${owner}/${repo}:${ref}`;
        const cached = await PersistentCache.get<PRCommit>(key);
        if (cached) return cached;
        let commit: PRCommit | undefined;
        const files: PullRequestFile[] = [];
        for (let page = 1; ; page++) {
          const { data } = await getOctokit().request(
            "GET /repos/{owner}/{repo}/commits/{ref}",
            { owner, repo, ref, per_page: 100, page, request: { signal } }
          );
          commit ??= data as PRCommit;
          files.push(...((data.files ?? []) as PullRequestFile[]));
          if ((data.files?.length ?? 0) < 100) break;
          if (files.length >= 3000)
            throw new Error(
              "GitHub's commit file limit was reached; a complete file list is unavailable."
            );
        }
        commit = { ...commit!, files };
        if (prKey) await PersistentCache.put(key, commit, prKey);
        return commit;
      },
      staleTime: Infinity,
      gcTime: 5 * 60_000,
      meta: { immutable: true },
    }),

  rawGitCommit: (owner: string, repo: string, ref: string, prKey?: string) =>
    queryOptions({
      queryKey: ["raw-git-commit", owner, repo, ref],
      queryFn: async ({ signal }) => {
        const key = `git-commit:${owner}/${repo}:${ref}`;
        type RawCommit = { verification: { payload: string } | null };
        const cached = await PersistentCache.get<RawCommit>(key);
        if (cached) return cached;
        const { data } = await getOctokit().request(
          "GET /repos/{owner}/{repo}/git/commits/{ref}",
          { owner, repo, ref, request: { signal } }
        );
        const commit = data as unknown as RawCommit;
        if (prKey) await PersistentCache.put(key, commit, prKey);
        return commit;
      },
      staleTime: Infinity,
      gcTime: 5 * 60_000,
      meta: { immutable: true },
    }),

  rawCompareDiff: (
    owner: string,
    repo: string,
    baseSha: string,
    headSha: string,
    prKey?: string
  ) =>
    queryOptions({
      queryKey: ["raw-compare-diff", owner, repo, baseSha, headSha],
      queryFn: async ({ signal }) => {
        const key = `rawdiff:${owner}/${repo}/${baseSha}...${headSha}`;
        const cached = await PersistentCache.get<string>(key);
        if (cached) return cached;
        const { data } = await getOctokit().request(
          "GET /repos/{owner}/{repo}/compare/{basehead}",
          {
            owner,
            repo,
            basehead: `${baseSha}...${headSha}`,
            headers: { Accept: "application/vnd.github.diff" },
            request: { signal },
          }
        );
        const text = data as unknown as string;
        if (prKey) await PersistentCache.put(key, text, prKey);
        return text;
      },
      staleTime: Infinity,
      gcTime: 5 * 60_000,
      meta: { immutable: true },
    }),

  comparison: (
    owner: string,
    repo: string,
    baseSha: string,
    headSha: string,
    prKey?: string
  ) =>
    queryOptions({
      queryKey: ["comparison", owner, repo, baseSha, headSha],
      queryFn: async ({ signal }) => {
        const key = `compare:${owner}/${repo}/${baseSha}...${headSha}:response-v3`;
        type Comparison = {
          files: PullRequestFile[];
          commits: PRCommit[];
          filesComplete: boolean;
        };
        const cached = await PersistentCache.get<Comparison>(key);
        if (cached) return cached;
        const commits: PRCommit[] = [];
        let files: PullRequestFile[] = [];
        for (let page = 1; ; page++) {
          const { data } = await getOctokit().request(
            "GET /repos/{owner}/{repo}/compare/{basehead}",
            {
              owner,
              repo,
              basehead: `${baseSha}...${headSha}`,
              per_page: 100,
              page,
              request: { signal },
            }
          );
          if (page === 1) files = (data.files ?? []) as PullRequestFile[];
          commits.push(...data.commits);
          if (data.commits.length < 100 || commits.length >= data.total_commits)
            break;
        }
        const comparison = {
          files,
          commits,
          filesComplete: files.length < 300,
        };
        if (prKey) await PersistentCache.put(key, comparison, prKey);
        return comparison;
      },
      staleTime: Infinity,
      gcTime: 5 * 60_000,
      meta: { immutable: true },
    }),

  fileContent: (
    owner: string,
    repo: string,
    path: string,
    ref: string,
    prKey?: string
  ) =>
    queryOptions({
      queryKey: ["file-content", owner, repo, path, ref],
      queryFn: async ({ signal }) => {
        const key = `file:${owner}/${repo}/${ref}/${path}`;
        const cached = await PersistentCache.get<string>(key);
        if (cached !== null) return cached;
        try {
          const { data } = await getOctokit().request(
            "GET /repos/{owner}/{repo}/contents/{path}",
            {
              owner,
              repo,
              path,
              ref,
              headers: { Accept: "application/vnd.github.raw+json" },
              request: { signal },
            }
          );
          const content = data as unknown as string;
          if (prKey) await PersistentCache.put(key, content, prKey);
          return content;
        } catch (error) {
          if (
            error &&
            typeof error === "object" &&
            "status" in error &&
            (error as { status: number }).status === 404
          ) {
            if (prKey) await PersistentCache.put(key, "", prKey);
            return "";
          }
          throw error;
        }
      },
      staleTime: Infinity,
      gcTime: 5 * 60_000,
      meta: { immutable: true },
    }),

  prList: (queryStrings: string[], page = 1, perPage = 30) =>
    queryOptions({
      queryKey: ["pr-list", [...queryStrings].sort(), page, perPage],
      queryFn: ({ signal }) => fetchPRList(queryStrings, page, perPage, signal),
      retry: retryPRSearch,
      staleTime: Infinity,
      gcTime: Infinity,
      refetchOnWindowFocus: false,
      refetchOnMount: false,
      placeholderData: keepPreviousData,
    }),

  prListInfinite: (queryStrings: string[], perPage = 100) =>
    infiniteQueryOptions({
      queryKey: ["pr-list", "infinite", [...queryStrings].sort(), perPage],
      initialPageParam: { page: 1, queries: queryStrings },
      queryFn: ({ pageParam, signal }) =>
        fetchPRList(pageParam.queries, pageParam.page, perPage, signal),
      getNextPageParam: (lastPage, _pages, lastPageParam) =>
        lastPage.nextQueries.length > 0
          ? { page: lastPageParam.page + 1, queries: lastPage.nextQueries }
          : undefined,
      retry: retryPRSearch,
      // Refetching an infinite query replays every loaded search page.
      staleTime: Infinity,
      gcTime: Infinity,
      refetchOnWindowFocus: false,
      refetchOnMount: false,
    }),
};

interface OrgTeam {
  name: string;
  slug: string;
  url: string;
}

/** GitHub rejects the whole GraphQL query (HTTP 200) with only
 *  INSUFFICIENT_SCOPES errors when the token can't select a field. */
function isInsufficientScopes(e: unknown): boolean {
  if (!e || typeof e !== "object" || !("errors" in e)) return false;
  const errors = e.errors;
  return (
    Array.isArray(errors) &&
    errors.length > 0 &&
    errors.every(
      (err: { type?: string } | null) => err?.type === "INSUFFICIENT_SCOPES"
    )
  );
}

function retryPRSearch(failureCount: number, error: Error): boolean {
  return (
    failureCount < 1 &&
    !("status" in error && [401, 403, 422, 429].includes(Number(error.status)))
  );
}

export function mergePRListPages(pages: { items: PRSearchResult[] }[]) {
  const items = new Map<number, PRSearchResult>();
  for (const page of pages) {
    for (const pr of page.items) {
      const previous = items.get(pr.id);
      if (
        !previous ||
        Date.parse(pr.updated_at) > Date.parse(previous.updated_at)
      ) {
        items.set(pr.id, pr);
      }
    }
  }
  return [...items.values()].sort(
    (a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at)
  );
}

async function fetchPRList(
  queryStrings: string[],
  page: number,
  perPage: number,
  signal: AbortSignal
) {
  const results = await Promise.all(
    queryStrings.map(async (q) => {
      const { data } = await getOctokit().request("GET /search/issues", {
        q,
        sort: "updated",
        order: "desc",
        per_page: perPage,
        page,
        request: { signal },
      });
      return { ...data, items: data.items as PRSearchResult[] };
    })
  );
  const combined = mergePRListPages(results);
  const prIdentifiers = combined.flatMap((item) => {
    const match = item.repository_url?.match(/repos\/([^/]+)\/([^/]+)/);
    return match && item.number
      ? [{ owner: match[1], repo: match[2], number: item.number }]
      : [];
  });

  for (let offset = 0; offset < prIdentifiers.length; offset += 30) {
    signal.throwIfAborted();
    try {
      const enrichmentMap = await _enrichPRs(
        prIdentifiers.slice(offset, offset + 30),
        signal
      );
      for (const item of combined) {
        const match = item.repository_url?.match(/repos\/([^/]+)\/([^/]+)/);
        if (match && item.number) {
          const enrichment = enrichmentMap.get(
            `${match[1]}/${match[2]}/${item.number}`
          );
          if (enrichment) Object.assign(item, enrichment);
        }
      }
    } catch (e) {
      signal.throwIfAborted();
      console.error("PR enrichment failed:", e);
    }
  }

  return {
    items: combined,
    totalCount: results.reduce((sum, result) => sum + result.total_count, 0),
    nextQueries: queryStrings.filter(
      (_, i) =>
        results[i]!.items.length === perPage &&
        page * perPage < Math.min(results[i]!.total_count, 1000)
    ),
  };
}

type CheckContext =
  | {
      __typename: "CheckRun";
      name: string;
      conclusion: string | null;
      status: string;
    }
  | { __typename: "StatusContext"; context: string; state: string };

type EnrichmentResult = {
  changedFiles: number;
  additions: number;
  deletions: number;
  updatedAt: string;
  isReadByViewer: boolean;
  lastCommitAt: string | null;
  viewerLastReviewAt: string | null;
  hasNewChanges: boolean;
  ciStatus: "pending" | "success" | "failure" | "none" | "action_required";
  ciSummary: string;
  ciChecks: Array<{
    name: string;
    state: "pending" | "success" | "failure" | "skipped";
  }>;
  reviewDecision: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
  baseRefName?: string;
  defaultBranchName?: string;
  latestReviews: Array<{
    login: string;
    avatarUrl: string;
    state: "APPROVED" | "CHANGES_REQUESTED";
  }>;
  inMergeQueue: boolean;
};

async function _enrichPRs(
  prs: Array<{ owner: string; repo: string; number: number }>,
  signal?: AbortSignal
): Promise<Map<string, EnrichmentResult>> {
  const prQueries = prs
    .map(
      (pr, idx) => `
    pr${idx}: repository(owner: "${pr.owner}", name: "${pr.repo}") {
      defaultBranchRef { name }
      pullRequest(number: ${pr.number}) {
        number
        baseRefName
        updatedAt
        isReadByViewer
        changedFiles
        additions
        deletions
        isInMergeQueue
        reviewDecision
        latestOpinionatedReviews(first: 10) {
          nodes {
            author { login avatarUrl }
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
                    ... on CheckRun { name conclusion status }
                    ... on StatusContext { context state }
                  }
                }
              }
            }
          }
        }
        viewerLatestReview { submittedAt }
      }
    }`
    )
    .join("\n");

  const data = await getOctokit().graphql<
    Record<
      string,
      {
        defaultBranchRef: { name: string } | null;
        pullRequest: {
          number: number;
          baseRefName: string;
          updatedAt: string;
          isReadByViewer: boolean;
          changedFiles: number;
          additions: number;
          deletions: number;
          isInMergeQueue: boolean;
          reviewDecision:
            | "APPROVED"
            | "CHANGES_REQUESTED"
            | "REVIEW_REQUIRED"
            | null;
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
                  contexts: { nodes: CheckContext[] };
                } | null;
              };
            }>;
          };
          viewerLatestReview: { submittedAt: string } | null;
        } | null;
      }
    >
  >(`query { ${prQueries} }`, { request: { signal } });

  const enrichmentMap = new Map<string, EnrichmentResult>();

  prs.forEach((pr, idx) => {
    const result = data[`pr${idx}`]?.pullRequest;
    if (!result) return;

    const lastCommit = result.commits.nodes[0]?.commit;
    const lastCommitAt = lastCommit?.committedDate ?? null;
    const viewerLastReviewAt = result.viewerLatestReview?.submittedAt ?? null;
    const hasNewChanges =
      viewerLastReviewAt != null &&
      lastCommitAt != null &&
      new Date(lastCommitAt) > new Date(viewerLastReviewAt);

    const statusState = lastCommit?.statusCheckRollup?.state;
    let ciStatus: EnrichmentResult["ciStatus"] = "none";
    if (statusState === "SUCCESS") ciStatus = "success";
    else if (statusState === "FAILURE" || statusState === "ERROR")
      ciStatus = "failure";
    else if (statusState === "PENDING" || statusState === "EXPECTED")
      ciStatus = "pending";

    const contexts = lastCommit?.statusCheckRollup?.contexts?.nodes ?? [];
    const ciChecks: EnrichmentResult["ciChecks"] = contexts.map((ctx) => {
      if (ctx.__typename === "CheckRun") {
        let state: "pending" | "success" | "failure" | "skipped" = "pending";
        if (ctx.status === "COMPLETED") {
          if (ctx.conclusion === "SUCCESS") state = "success";
          else if (
            ["SKIPPED", "NEUTRAL", "CANCELLED"].includes(ctx.conclusion ?? "")
          )
            state = "skipped";
          else state = "failure";
        }
        return { name: ctx.name, state };
      }
      const state =
        ctx.state === "SUCCESS"
          ? "success"
          : ctx.state === "FAILURE" || ctx.state === "ERROR"
            ? "failure"
            : "pending";
      return { name: ctx.context, state };
    });

    let ciSummary = "";
    if (ciChecks.length > 0) {
      const passed = ciChecks.filter((c) => c.state === "success").length;
      const failed = ciChecks.filter((c) => c.state === "failure").length;
      const pending = ciChecks.filter((c) => c.state === "pending").length;
      const skipped = ciChecks.filter((c) => c.state === "skipped").length;
      if (failed > 0) {
        ciSummary =
          ciChecks.find((c) => c.state === "failure")?.name ??
          `${failed} failed`;
      } else if (pending > 0) {
        ciSummary =
          ciChecks.find((c) => c.state === "pending")?.name ??
          `${pending} running`;
      } else {
        const nonSkipped = ciChecks.length - skipped;
        ciSummary =
          nonSkipped > 0 ? `${passed}/${nonSkipped} passed` : "All skipped";
      }
    }

    const reviewsByUser = new Map<
      string,
      {
        login: string;
        avatarUrl: string;
        state: "APPROVED" | "CHANGES_REQUESTED";
      }
    >();
    for (const review of result.latestOpinionatedReviews?.nodes ?? []) {
      if (review.author) {
        reviewsByUser.set(review.author.login, {
          login: review.author.login,
          avatarUrl: review.author.avatarUrl,
          state: review.state,
        });
      }
    }

    enrichmentMap.set(`${pr.owner}/${pr.repo}/${pr.number}`, {
      changedFiles: result.changedFiles,
      additions: result.additions,
      deletions: result.deletions,
      updatedAt: result.updatedAt,
      isReadByViewer: result.isReadByViewer,
      lastCommitAt,
      viewerLastReviewAt,
      hasNewChanges,
      ciStatus,
      ciSummary,
      ciChecks,
      reviewDecision: result.reviewDecision,
      baseRefName: result.baseRefName,
      defaultBranchName: data[`pr${idx}`]?.defaultBranchRef?.name ?? undefined,
      latestReviews: Array.from(reviewsByUser.values()),
      inMergeQueue: result.isInMergeQueue,
    });
  });

  return enrichmentMap;
}
