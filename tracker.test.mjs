import { test } from "node:test";
import assert from "node:assert/strict";
import { CONFIG, codeownersMatcher, flagNames, ciStatus, loadDashboard, timeAgo } from "./tracker.mjs";

const CODEOWNERS = `
# comment line
*.lua @Roblox/fallback
/modules/app/ @Roblox/app-team # trailing comment
/modules/app/special.lua @Roblox/special @solo-user
docs/**/*.md @Roblox/docs
`;

test("codeownersMatcher: last matching rule wins, anchored and unanchored patterns", () => {
  const owners = codeownersMatcher(CODEOWNERS);
  assert.deepEqual(owners("src/x.lua"), ["@Roblox/fallback"]);
  assert.deepEqual(owners("modules/app/a/b.lua"), ["@Roblox/app-team"]);
  assert.deepEqual(owners("modules/app/special.lua"), ["@Roblox/special", "@solo-user"]);
  assert.deepEqual(owners("docs/a/b/c.md"), ["@Roblox/docs"]);
  assert.deepEqual(owners("docs/c.md"), ["@Roblox/docs"]);
  assert.deepEqual(owners("other/modules/app/x.txt"), []);
});

test("flagNames: parses bot titles, multi-flag titles, and falls back to the title", () => {
  assert.deepEqual(flagNames("[AUTO-GENERATED] Flag Cleanup AppIaScrollAway9 #flag-removal"), ["FFlagAppIaScrollAway9"]);
  assert.deepEqual(flagNames("Flag Cleanup A, B"), ["FFlagA", "FFlagB"]);
  assert.deepEqual(flagNames("Something else"), ["Something else"]);
});

const run = (name, conclusion, status = "COMPLETED") => ({ name, status, conclusion });

test("ciStatus: passing when main CI reported and nothing failing or pending", () => {
  assert.equal(ciStatus([run("ci / test - linux", "SUCCESS"), { context: "x", state: "SUCCESS" }], "MERGEABLE"), "✅ passing");
});

test("ciStatus: lists up to three distinct failing checks, counts pending, flags conflicts", () => {
  const checks = [
    run("finish", "SUCCESS"),
    run("d", "FAILURE"), run("a", "TIMED_OUT"), run("a", "FAILURE"), run("c", "CANCELLED"), run("b", "STARTUP_FAILURE"),
    { context: "e", state: "ERROR" },
    run("p1", null, "IN_PROGRESS"), { context: "p2", state: "PENDING" },
  ];
  assert.equal(ciStatus(checks, "CONFLICTING"), "❌ 5 failing (a, b, c …); ⏳ 2 pending; ⚠️ merge conflict");
});

test("ciStatus: always reports merge conflicts, including on passing PRs and while GitHub is still computing", () => {
  const passing = [run("finish", "SUCCESS")];
  assert.equal(ciStatus(passing, "CONFLICTING"), "✅ passing; ⚠️ merge conflict");
  assert.equal(ciStatus(passing, "UNKNOWN"), "✅ passing; ❔ merge conflicts not checked yet");
});

test("ciStatus: warns when the main CI run has not reported", () => {
  assert.equal(ciStatus([run("lint", "SUCCESS")], "MERGEABLE"), "⏳ main CI run not reported yet");
  assert.equal(ciStatus([], "MERGEABLE"), "⏳ main CI run not reported yet");
});

const page = (nodes, endCursor = null) => ({ nodes, pageInfo: { hasNextPage: !!endCursor, endCursor } });
const pr = (number, { files, reviews = [], draft = false, decision = null, mergeable = "MERGEABLE", title = `[AUTO-GENERATED] Flag Cleanup F${number} #flag-removal` }) => ({
  id: `PR_${number}`, number, title, url: `https://github.com/Roblox/lua-apps/pull/${number}`,
  isDraft: draft, updatedAt: "2026-12-08T19:00:00Z", mergeable, reviewDecision: decision,
  commits: { totalCount: 2, nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [run("finish", "SUCCESS")] } } } }] },
  files, latestOpinionatedReviews: { nodes: reviews.map(([login, state]) => ({ state, author: { login } })) },
});

function fakeGql({ teamsFail = false, mergeable = ["MERGEABLE"] } = {}) {
  const merge = [...mergeable];
  const calls = [];
  const gql = async (query, vars) => {
    calls.push({ query, vars });
    if (query.includes("search(")) return {
      repository: { object: { text: CODEOWNERS } },
      search: { nodes: [
        pr(2, { files: page([{ path: "modules/app/special.lua" }]), reviews: [["alice", "APPROVED"], ["solo-user", "APPROVED"], ["carol", "CHANGES_REQUESTED"]], decision: "APPROVED", mergeable: merge.shift() }),
        pr(1, { files: page([{ path: "modules/app/a.lua" }], "cursor1"), draft: true }),
        {},
      ] },
    };
    if (query.includes("nodes(ids:")) return { nodes: vars.ids.map((id) => ({ id, mergeable: merge.shift() ?? "UNKNOWN" })) };
    if (query.includes("files(")) return { node: { files: page([{ path: "docs/x.md" }]) } };
    if (teamsFail) throw new Error("Resource not accessible by integration");
    const slug = vars.slug;
    return { organization: { team: { members: slug === "special" && !vars.after ? page([{ login: "bob" }], "m1") : page(slug === "special" ? [{ login: "alice" }] : []) } } };
  };
  return { gql, calls };
}

test("loadDashboard: builds sorted rows with per-owner approval and paginates files and members", async () => {
  const { gql, calls } = fakeGql();
  const { rows, teamsError } = await loadDashboard(gql);
  assert.equal(teamsError, null);
  assert.match(calls[0].vars.q, /^repo:Roblox\/lua-apps .*assignee:@me/);
  assert.deepEqual(rows.map((r) => r.number), [1, 2]);
  assert.deepEqual(rows[0], {
    number: 1, url: "https://github.com/Roblox/lua-apps/pull/1", flags: ["FFlagF1"], state: "📝 Draft",
    owners: [{ owner: "app-team", approved: false }, { owner: "docs", approved: false }],
    commits: 2, updatedAt: new Date("2026-12-08T19:00:00Z"), ci: "✅ passing",
  });
  assert.deepEqual(rows[1].owners, [{ owner: "solo-user", approved: true }, { owner: "special", approved: true }]);
  assert.equal(rows[1].state, "✅ Approved");
});

test("loadDashboard: still returns rows when team membership cannot be read", async () => {
  const { rows, teamsError } = await loadDashboard(fakeGql({ teamsFail: true }).gql);
  assert.match(teamsError, /Resource not accessible/);
  assert.deepEqual(rows[1].owners, [{ owner: "solo-user", approved: true }, { owner: "special", approved: null }]);
});

test("timeAgo: uses the largest whole unit among days, hours, and minutes", () => {
  const now = new Date("2026-12-08T12:00:00Z");
  const ago = (ms) => timeAgo(new Date(now - ms), now);
  assert.equal(ago(3 * 86400e3 + 5 * 3600e3), "3 days ago");
  assert.equal(ago(86400e3), "1 day ago");
  assert.equal(ago(23 * 3600e3 + 59 * 60e3), "23 hours ago");
  assert.equal(ago(59 * 60e3 + 59e3), "59 minutes ago");
  assert.equal(ago(30e3), "0 minutes ago");
});

const NO_WAIT = { ...CONFIG, mergeableRetryDelays: [0, 0, 0] };
const mergeChecks = (calls) => calls.filter((c) => c.query.includes("nodes(ids:")).map((c) => c.vars.ids);

test("loadDashboard: re-checks only PRs whose merge state GitHub has not computed yet", async () => {
  const { gql, calls } = fakeGql({ mergeable: ["UNKNOWN", "UNKNOWN", "CONFLICTING"] });
  const { rows } = await loadDashboard(gql, NO_WAIT);
  assert.deepEqual(mergeChecks(calls), [["PR_2"], ["PR_2"]]);
  assert.equal(rows[1].ci, "✅ passing; ⚠️ merge conflict");
});

test("loadDashboard: gives up after the configured retries and reports the merge state as unchecked", async () => {
  const { gql, calls } = fakeGql({ mergeable: ["UNKNOWN"] });
  const { rows } = await loadDashboard(gql, NO_WAIT);
  assert.equal(mergeChecks(calls).length, 3);
  assert.equal(rows[1].ci, "✅ passing; ❔ merge conflicts not checked yet");
});

test("loadDashboard: skips re-checking when every merge state is known", async () => {
  const { gql, calls } = fakeGql();
  await loadDashboard(gql, NO_WAIT);
  assert.deepEqual(mergeChecks(calls), []);
});
