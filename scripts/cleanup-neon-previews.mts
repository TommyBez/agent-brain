const CLOSE_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const GITHUB_PAGE_SIZE = 100;

type PullRequest = {
  closed_at: string | null;
  updated_at: string;
  head: { ref: string; sha: string; repo: { full_name: string } | null };
};

type NeonBranch = {
  id: string;
  name: string;
  default: boolean;
  protected: boolean;
};

type CleanupOptions = {
  repository: string;
  defaultBranch: string;
  githubToken: string;
  projectId: string;
  neonApiKey: string;
  fetcher?: typeof fetch;
  now?: number;
};

function validGitBranch(ref: string): boolean {
  return (
    !ref.startsWith("-") &&
    !/[^A-Za-z0-9._/-]/.test(ref) &&
    !ref.includes("..") &&
    !ref.endsWith(".") &&
    ref
      .split("/")
      .every((part) => part && !part.startsWith(".") && !part.endsWith(".lock"))
  );
}

export async function cleanupNeonPreviews({
  repository,
  defaultBranch,
  githubToken,
  projectId,
  neonApiKey,
  fetcher = fetch,
  now = Date.now(),
}: CleanupOptions) {
  if (
    !/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/.test(repository) ||
    !defaultBranch ||
    !githubToken ||
    !projectId ||
    /[^A-Za-z0-9-]/.test(projectId) ||
    !neonApiKey
  ) {
    throw new Error("Missing or invalid GitHub or Neon cleanup configuration");
  }

  const repositoryUrl = `https://api.github.com/repos/${repository}`;
  const branchesUrl = `https://console.neon.tech/api/v2/projects/${projectId}/branches`;
  const sameRepo = (pr: PullRequest) => pr.head.repo?.full_name === repository;
  const request = (url: URL | string, token: string, method = "GET") =>
    fetcher(url, {
      method,
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });

  async function* pullRequests(params: Record<string, string>) {
    for (let page = 1; ; page++) {
      const url = new URL(`${repositoryUrl}/pulls`);
      url.search = new URLSearchParams({
        ...params,
        per_page: String(GITHUB_PAGE_SIZE),
        page: String(page),
      }).toString();
      const response = await request(url, githubToken);
      if (!response.ok) {
        throw new Error(`GitHub PR lookup failed (HTTP ${response.status})`);
      }
      const prs: PullRequest[] = await response.json();
      yield* prs;
      if (prs.length < GITHUB_PAGE_SIZE) return;
    }
  }

  const cutoff = now - CLOSE_LOOKBACK_MS;
  const candidates = new Map<
    string,
    { ref: string; sha: string; closedAt: number }
  >();
  const result = { deleted: 0, absent: 0, retained: 0, invalidRefs: 0 };
  for await (const pr of pullRequests({
    state: "closed",
    sort: "updated",
    direction: "desc",
  })) {
    // updated_at can be newer than closed_at when someone edits an old PR.
    if (Date.parse(pr.updated_at) < cutoff) break;
    const ref = pr.head.ref;
    const closedAt = Date.parse(pr.closed_at ?? "");
    if (
      !sameRepo(pr) ||
      !(closedAt >= cutoff && closedAt <= now) ||
      ref === "main" ||
      ref === defaultBranch
    )
      continue;
    if (!validGitBranch(ref)) {
      result.invalidRefs++;
      continue;
    }
    const name = `preview/${ref}`;
    const previous = candidates.get(name);
    if (!previous || previous.closedAt < closedAt) {
      candidates.set(name, { ref, sha: pr.head.sha, closedAt });
    }
  }
  if (!candidates.size) return result;

  const previews = new Map<string, NeonBranch>();
  const listUrl = new URL(branchesUrl);
  listUrl.searchParams.set("search", "preview/");
  for (;;) {
    const response = await request(listUrl, neonApiKey);
    if (!response.ok) {
      throw new Error(`Neon branch lookup failed (HTTP ${response.status})`);
    }
    const body: { branches: NeonBranch[]; pagination?: { next?: string } } =
      await response.json();
    for (const branch of body.branches) {
      if (candidates.has(branch.name)) previews.set(branch.name, branch);
    }
    if (!body.pagination?.next) break;
    listUrl.searchParams.set("cursor", body.pagination.next);
  }

  async function hasOpenPullRequest(ref: string) {
    const owner = repository.split("/")[0];
    for await (const pr of pullRequests({
      state: "open",
      head: `${owner}:${ref}`,
    })) {
      if (sameRepo(pr) && pr.head.ref === ref) return true;
    }
    return false;
  }

  async function gitRefAdvanced(ref: string, closedSha: string) {
    const response = await request(
      `${repositoryUrl}/git/ref/heads/${ref}`,
      githubToken,
    );
    if (response.status === 404) return false;
    if (!response.ok) {
      throw new Error(`GitHub ref lookup failed (HTTP ${response.status})`);
    }
    const { object }: { object: { sha: string } } = await response.json();
    return object.sha !== closedSha;
  }

  const errors: unknown[] = [];
  for (const [name, { ref, sha }] of candidates) {
    const branch = previews.get(name);
    if (!branch) {
      result.absent++;
      continue;
    }
    try {
      if (
        branch.default !== false ||
        branch.protected !== false ||
        (await hasOpenPullRequest(ref)) ||
        (await gitRefAdvanced(ref, sha))
      ) {
        result.retained++;
        continue;
      }
      if (!/^br-[A-Za-z0-9-]+$/.test(branch.id)) {
        throw new Error(`Neon returned an invalid branch ID for ${name}`);
      }
      const response = await request(
        `${branchesUrl}/${branch.id}`,
        neonApiKey,
        "DELETE",
      );
      if (response.status === 404) result.absent++;
      else if (response.ok) result.deleted++;
      else
        throw new Error(
          `Neon could not delete ${name} (HTTP ${response.status})`,
        );
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length)
    throw new AggregateError(errors, "Neon preview cleanup failed");
  return result;
}
