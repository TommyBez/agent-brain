import assert from "node:assert/strict";
import test from "node:test";
import { cleanupNeonPreviews } from "../scripts/cleanup-neon-previews.mjs";

const repository = "TommyBez/agent-brain";
const closedAt = "2026-12-11T09:05:00Z";
const now = Date.parse("2026-12-11T09:07:00Z");
const old = "2026-12-09T09:05:00Z";
const closedSha = "a".repeat(40);

type MockPullRequest = {
  closed_at: string | null;
  updated_at: string;
  merged_at?: string | null;
  mergeable?: boolean | null;
  head: { ref: string; sha: string; repo: { full_name: string } | null };
};

function pr(
  ref: string,
  headRepo: string | null = repository,
): MockPullRequest {
  return {
    closed_at: closedAt,
    updated_at: closedAt,
    head: {
      ref,
      sha: closedSha,
      repo: headRepo ? { full_name: headRepo } : null,
    },
  };
}

function preview(ref: string, id = "br-preview") {
  return { name: `preview/${ref}`, id, default: false, protected: false };
}

function mockApis({
  closed = [pr("feat/one")],
  open = [] as ReturnType<typeof pr>[],
  branches = [preview("feat/one")],
  deleteStatus = 200,
  listStatus = 200,
  openStatus = 200,
  gitRefs = {} as Record<string, string>,
  nextBranches = [] as ReturnType<typeof preview>[],
} = {}) {
  const removed: string[] = [];
  const listedGitHub: string[] = [];
  const listedNeon: (string | null)[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const authorization = new Headers(init?.headers).get("authorization");
    if (url.origin === "https://api.github.com") {
      assert.equal(authorization, "Bearer github-test-key");
      assert.equal(init?.method, "GET");
      const refsPath = `/repos/${repository}/git/ref/heads/`;
      if (url.pathname.startsWith(refsPath)) {
        const sha = gitRefs[url.pathname.slice(refsPath.length)];
        return sha
          ? Response.json({ object: { sha } })
          : new Response(null, { status: 404 });
      }
      assert.equal(url.pathname, `/repos/${repository}/pulls`);
      const state = url.searchParams.get("state");
      const page = Number(url.searchParams.get("page"));
      listedGitHub.push(`${state}:${page}`);
      if (state === "closed") {
        assert.equal(url.searchParams.get("sort"), "updated");
        assert.equal(url.searchParams.get("direction"), "desc");
        assert.equal(url.searchParams.get("per_page"), "100");
        return Response.json(closed.slice(100 * (page - 1), 100 * page));
      }
      assert.equal(state, "open");
      const head = url.searchParams.get("head");
      assert.ok(head?.startsWith("TommyBez:"));
      return Response.json(
        open.filter(({ head: { ref } }) => head === `TommyBez:${ref}`),
        {
          status: openStatus,
        },
      );
    }
    assert.equal(url.origin, "https://console.neon.tech");
    assert.equal(authorization, "Bearer neon-test-key");
    const path = "/api/v2/projects/cleanup-test/branches";
    if (init?.method === "DELETE") {
      assert.ok(url.pathname.startsWith(`${path}/`));
      assert.equal(url.search, "");
      removed.push(url.pathname.slice(path.length + 1));
      return new Response(null, { status: deleteStatus });
    }
    assert.equal(init?.method, "GET");
    assert.equal(url.pathname, path);
    assert.equal(url.searchParams.get("search"), "preview/");
    const cursor = url.searchParams.get("cursor");
    listedNeon.push(cursor);
    return Response.json(
      cursor
        ? { branches: nextBranches }
        : {
            branches,
            pagination: { next: nextBranches.length ? "page two" : null },
          },
      { status: listStatus },
    );
  };

  return {
    run: () =>
      cleanupNeonPreviews({
        repository,
        defaultBranch: "trunk",
        githubToken: "github-test-key",
        projectId: "cleanup-test",
        neonApiKey: "neon-test-key",
        fetcher,
        now,
      }),
    removed,
    listedGitHub,
    listedNeon,
  };
}

test("skips forks, deleted head repositories, main, default and old closures", async () => {
  const api = mockApis({
    closed: [
      pr("feat/one", "another/agent-brain"),
      pr("feat/one", null),
      pr("main"),
      pr("trunk"),
      { ...pr("feat/one"), closed_at: old },
      { ...pr("feat/one"), closed_at: "invalid" },
      { ...pr("feat/one"), closed_at: null },
    ],
  });
  assert.deepEqual(await api.run(), {
    deleted: 0,
    absent: 0,
    retained: 0,
    invalidRefs: 0,
  });
  assert.deepEqual(api.listedNeon, []);
  assert.deepEqual(api.removed, []);
});

test("rejects unsafe Git refs before any Neon call", async () => {
  const refs = [
    "",
    "bad name",
    "$(id)",
    "x`id`",
    "x\n",
    "x;id",
    "x%2Fy",
    "x\\y",
    "x//y",
    "/x",
    "x/",
    "../main",
    "x..y",
    ".x/y",
    "x/.y",
    "x/y.lock",
    "x.lock/y",
    "x.",
    "-x",
    "x@y",
    "x?y",
    "x#y",
    "fóo",
  ];
  const api = mockApis({ closed: refs.map((ref) => pr(ref)) });
  assert.equal((await api.run()).invalidRefs, refs.length);
  assert.deepEqual(api.listedNeon, []);
});

test("deletes exact previews for merged and unmerged closures, including a deleted Git branch", async () => {
  const api = mockApis({
    closed: [
      { ...pr("feat/One_2.1"), merged_at: closedAt, mergeable: null },
      { ...pr("feat/conflict"), merged_at: null, mergeable: false },
      pr("feat/One_2.1"),
    ],
    branches: [
      preview("feat/One_2.1-other", "br-wrong"),
      preview("feat/one_2.1", "br-wrong-case"),
      { ...preview("feat/One_2.1"), name: "feat/One_2.1", id: "br-no-prefix" },
      preview("feat/One_2.1", "br-one"),
      preview("feat/conflict", "br-conflict"),
    ],
    gitRefs: { "feat/conflict": closedSha },
  });
  assert.equal((await api.run()).deleted, 2);
  assert.deepEqual(api.removed, ["br-one", "br-conflict"]);
});

test("retains default and protected Neon branches and previews used by open same-repo PRs", async () => {
  const api = mockApis({
    closed: [pr("default"), pr("protected"), pr("open"), pr("fork-open")],
    open: [pr("open"), pr("fork-open", "another/agent-brain")],
    branches: [
      { ...preview("default", "br-default"), default: true },
      { ...preview("protected", "br-protected"), protected: true },
      preview("open", "br-open"),
      preview("fork-open", "br-fork-open"),
    ],
  });
  assert.equal((await api.run()).retained, 3);
  assert.deepEqual(api.removed, ["br-fork-open"]);
});

test("keeps a reused Git branch until its latest PR closes", async () => {
  const ref = "feat/one";
  const newSha = "b".repeat(40);
  const gitRefs = { [ref]: newSha };
  const reused = mockApis({ gitRefs });
  assert.equal((await reused.run()).retained, 1);
  assert.deepEqual(reused.removed, []);

  const secondClosure = mockApis({
    gitRefs,
    closed: [
      { ...pr(ref), head: { ...pr(ref).head, sha: newSha } },
      { ...pr(ref), closed_at: "2026-12-11T09:00:00Z" },
    ],
  });
  assert.deepEqual((await secondClosure.run()).deleted, 1);
  assert.deepEqual(secondClosure.removed, ["br-preview"]);
});

test("treats a missing preview and a concurrent delete returning 404 as success", async () => {
  const api = mockApis({
    closed: [pr("missing"), pr("feat/one")],
    deleteStatus: 404,
  });
  assert.deepEqual(await api.run(), {
    deleted: 0,
    absent: 2,
    retained: 0,
    invalidRefs: 0,
  });
  assert.deepEqual(api.removed, ["br-preview"]);
});

test("paginates GitHub and Neon listings before deleting", async () => {
  const api = mockApis({
    closed: [
      ...Array.from({ length: 100 }, () =>
        pr("feat/one", "another/agent-brain"),
      ),
      pr("feat/one"),
      { ...pr("too-old"), closed_at: old, updated_at: old },
    ],
    branches: [preview("too-old", "br-old")],
    nextBranches: [preview("feat/one")],
  });
  assert.equal((await api.run()).deleted, 1);
  assert.deepEqual(api.listedGitHub, ["closed:1", "closed:2", "open:1"]);
  assert.deepEqual(api.listedNeon, [null, "page two"]);
  assert.deepEqual(api.removed, ["br-preview"]);
});

test("fails on Neon list errors, including a project-level 404", async () => {
  for (const listStatus of [401, 404, 429, 503]) {
    const api = mockApis({ listStatus });
    await assert.rejects(
      api.run(),
      new RegExp(`Neon branch lookup failed \\(HTTP ${listStatus}\\)`),
    );
    assert.deepEqual(api.removed, []);
  }
});

test("fails closed if GitHub cannot check for open PRs", async () => {
  const api = mockApis({ openStatus: 403 });
  await assert.rejects(api.run(), ({ errors }: AggregateError) => {
    assert.match(errors[0].message, /GitHub PR lookup failed \(HTTP 403\)/);
    return true;
  });
  assert.deepEqual(api.removed, []);
});

test("reports Neon delete errors and still attempts the other eligible previews", async () => {
  const api = mockApis({
    closed: [pr("feat/one"), pr("feat/two")],
    branches: [preview("feat/one", "br-one"), preview("feat/two", "br-two")],
    deleteStatus: 503,
  });
  await assert.rejects(api.run(), ({ errors }: AggregateError) => {
    assert.equal(errors.length, 2);
    assert.match(
      errors[0].message,
      /Neon could not delete preview\/feat\/one \(HTTP 503\)/,
    );
    return true;
  });
  assert.deepEqual(api.removed, ["br-one", "br-two"]);
});
