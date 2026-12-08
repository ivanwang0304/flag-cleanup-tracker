export const CONFIG = {
  owner: "Roblox",
  repo: "lua-apps",
  codeownersRef: "master:CODEOWNERS",
  search: "is:pr is:open Flag Cleanup in:title assignee:@me",
  ignoredOwners: ["@RobloxBuilderAI"],
  // GitHub computes mergeability lazily and resets it whenever master moves; the first query kicks off the computation.
  mergeableRetryDelays: [1000, 2000, 3000, 5000],
};

const FAIL = new Set(["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR"]);
const GLOB = { "**/": "(?:.*/)?", "/**": "/.*", "**": ".*", "*": "[^/]*", "?": "[^/]" };
const PAGE = "pageInfo { hasNextPage endCursor }";
const MERGE = { CONFLICTING: "⚠️ merge conflict", UNKNOWN: "❔ merge conflicts not checked yet" };
const UNITS = [["day", 86400e3], ["hour", 3600e3], ["minute", 60e3]];
const relative = new Intl.RelativeTimeFormat("en", { numeric: "always" });

const PRS_QUERY = `query($q: String!, $owner: String!, $repo: String!, $codeowners: String!) {
  repository(owner: $owner, name: $repo) { object(expression: $codeowners) { ... on Blob { text } } }
  search(query: $q, type: ISSUE, first: 100) { nodes { ... on PullRequest {
    id number title url isDraft updatedAt mergeable reviewDecision
    commits(last: 1) { totalCount nodes { commit { statusCheckRollup { contexts(first: 100) { nodes {
      ... on CheckRun { name status conclusion } ... on StatusContext { context state } } } } } } }
    files(first: 100) { ${PAGE} nodes { path } }
    latestOpinionatedReviews(first: 100) { nodes { state author { login } } }
  } } }
}`;
const FILES_QUERY = `query($id: ID!, $after: String) { node(id: $id) { ... on PullRequest {
  files(first: 100, after: $after) { ${PAGE} nodes { path } } } } }`;
const MERGEABLE_QUERY = `query($ids: [ID!]!) { nodes(ids: $ids) { ... on PullRequest { id mergeable } } }`;
const MEMBERS_QUERY = `query($owner: String!, $slug: String!, $after: String) { organization(login: $owner) {
  team(slug: $slug) { members(first: 100, after: $after) { ${PAGE} nodes { login } } } } }`;

const toRegex = (pattern) => {
  const p = pattern.replace(/\/+$/, "");
  const body = p
    .replace(/^\/+/, "")
    .replace(/\*\*\/|\/\*\*$|\*\*|\*|\?|[.+^${}()|[\]\\]/g, (m) => GLOB[m] ?? `\\${m}`);
  return new RegExp(`${p.includes("/") ? "^" : "^(?:.*/)?"}${body}${pattern.endsWith("/") ? "/.*$" : "(?:/.*)?$"}`);
};

export const codeownersMatcher = (text) => {
  const rules = text
    .split("\n")
    .map((line) => line.split(" #")[0].trim())
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => line.split(/\s+/))
    .map(([pattern, ...owners]) => ({ rx: toRegex(pattern), owners }))
    .reverse();
  return (path) => rules.find(({ rx }) => rx.test(path))?.owners ?? [];
};

export const flagNames = (title) => {
  const m = title.match(/Flag Cleanup (.+?)(?: #flag-removal|$)/);
  return m ? m[1].split(",").map((n) => `FFlag${n.trim()}`) : [title];
};

export const ciStatus = (checks, mergeable) => {
  const state = (c) => c.conclusion ?? c.state ?? "";
  const names = checks.map((c) => c.name ?? c.context ?? "?");
  const isPending = (c) => (c.status && c.status !== "COMPLETED") || ["PENDING", "EXPECTED"].includes(state(c));
  const pending = checks.filter(isPending).length;
  const failing = [...new Set(names.filter((_, i) => !isPending(checks[i]) && FAIL.has(state(checks[i]))))].sort();
  const parts = [
    failing.length && `❌ ${failing.length} failing (${failing.slice(0, 3).join(", ")}${failing.length > 3 ? " …" : ""})`,
    pending && `⏳ ${pending} pending`,
    !names.some((n) => n.startsWith("ci /") || n === "finish") && "⏳ main CI run not reported yet",
  ].filter(Boolean);
  return [...(parts.length ? parts : ["✅ passing"]), MERGE[mergeable]].filter(Boolean).join("; ");
};

export const timeAgo = (date, now = new Date()) => {
  const ms = Math.max(0, now - date);
  const [unit, size] = UNITS.find(([, size]) => ms >= size) ?? UNITS.at(-1);
  return relative.format(-Math.floor(ms / size), unit);
};

const collect = async (first, nextPage) => {
  const nodes = [...first.nodes];
  for (let info = first.pageInfo; info.hasNextPage; ) {
    const next = await nextPage(info.endCursor);
    nodes.push(...next.nodes);
    info = next.pageInfo;
  }
  return nodes;
};

const settleMergeable = async (gql, prs, delays) => {
  for (const ms of delays) {
    const unknown = prs.filter((pr) => pr.mergeable === "UNKNOWN");
    if (!unknown.length) return;
    await new Promise((resolve) => setTimeout(resolve, ms));
    const { nodes } = await gql(MERGEABLE_QUERY, { ids: unknown.map((pr) => pr.id) });
    nodes.forEach((node, i) => (unknown[i].mergeable = node.mergeable));
  }
};

const STATE = { APPROVED: "✅ Approved", CHANGES_REQUESTED: "❌ Changes requested" };

export const loadDashboard = async (gql, config = CONFIG) => {
  const { owner, repo } = config;
  const data = await gql(PRS_QUERY, { q: `repo:${owner}/${repo} ${config.search}`, owner, repo, codeowners: config.codeownersRef });
  const ownersOf = codeownersMatcher(data.repository.object.text);
  const pullRequests = data.search.nodes.filter((pr) => pr.number);
  const mergeableSettled = settleMergeable(gql, pullRequests, config.mergeableRetryDelays).catch(() => {}); // unresolved stays ❔
  const prs = await Promise.all(
    pullRequests.map(async (pr) => {
      const files = await collect(pr.files, (after) => gql(FILES_QUERY, { id: pr.id, after }).then((d) => d.node.files));
      const ownerSet = new Set(files.flatMap((f) => ownersOf(f.path)).filter((o) => !config.ignoredOwners.includes(o)));
      return { pr, owners: [...ownerSet] };
    }),
  );

  const teamPrefix = `@${owner}/`;
  const slugs = [...new Set(prs.flatMap((p) => p.owners).filter((o) => o.startsWith(teamPrefix)))];
  const settled = await Promise.allSettled(
    slugs.map((o) => {
      const page = (after) =>
        gql(MEMBERS_QUERY, { owner, slug: o.slice(teamPrefix.length), after }).then((d) => d.organization.team.members);
      return page(null).then((first) => collect(first, page));
    }),
  );
  const members = new Map(slugs.map((o, i) => [o, settled[i].status === "fulfilled" ? new Set(settled[i].value.map((m) => m.login)) : null]));
  const teamsError = settled.find((s) => s.status === "rejected")?.reason.message ?? null;
  await mergeableSettled;

  const rows = prs.map(({ pr, owners }) => {
    const approvers = pr.latestOpinionatedReviews.nodes.filter((r) => r.state === "APPROVED" && r.author).map((r) => r.author.login);
    const approvedBy = (o) =>
      o.startsWith(teamPrefix) ? (members.get(o) && approvers.some((a) => members.get(o).has(a))) : approvers.includes(o.slice(1));
    return {
      number: pr.number,
      url: pr.url,
      flags: flagNames(pr.title),
      state: pr.isDraft ? "📝 Draft" : (STATE[pr.reviewDecision] ?? "Open"),
      owners: owners
        .map((o) => ({ owner: o.startsWith(teamPrefix) ? o.slice(teamPrefix.length) : o.slice(1), approved: approvedBy(o) }))
        .sort((a, b) => a.owner.localeCompare(b.owner)),
      commits: pr.commits.totalCount,
      updatedAt: new Date(pr.updatedAt),
      ci: ciStatus(pr.commits.nodes[0]?.commit.statusCheckRollup?.contexts.nodes ?? [], pr.mergeable),
    };
  });
  const key = (r) => r.owners.map((o) => o.owner).join(",");
  return { rows: rows.sort((a, b) => a.owners.length - b.owners.length || key(a).localeCompare(key(b)) || a.number - b.number), teamsError };
};
