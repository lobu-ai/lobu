#!/usr/bin/env node
// Lists who asked, on GitHub, for what a release shipped. Read-only: `git log` here, `gh api graphql` for GitHub.
import { execFile } from "node:child_process";
import { parseArgs, promisify } from "node:util";

const USAGE = `Usage: who-asked.mjs [--from <tag>] [--to <tag>] [--repo <owner/name>]

Prints JSON: the pull requests merged between two tags, the issues they closed,
and the people outside the team who asked. Defaults to the newest tag and the
tag before it in the same series. Needs git and a signed-in GitHub CLI (gh).`;

const TEAM = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const COMMITS_PER_QUERY = 100;
const PULL_REQUESTS_PER_QUERY = 15;
const ISSUES_PER_QUERY = 30;
const AT_ONCE = 4;
const QUOTE_LENGTH = 400;
const MAX_OUTPUT = 256 * 1024 * 1024;

const execute = promisify(execFile);

function explain(command, args, error) {
  if (error.code === "ENOENT") {
    return new Error(`${command} is not installed or not on PATH.`);
  }
  const reason = (error.stderr || error.message).trim();
  return new Error(
    `${command} ${args.slice(0, 2).join(" ")} failed: ${reason}`
  );
}

async function run(command, args) {
  try {
    return (await execute(command, args, { maxBuffer: MAX_OUTPUT })).stdout;
  } catch (error) {
    throw explain(command, args, error);
  }
}
const git = async (...args) => (await run("git", args)).trim();

// "desktop-v1.4.0" -> "desktop-v". A monorepo tags each package separately, so
// the previous release is the previous tag with the same prefix.
function seriesOf(tag) {
  const start = [...tag].findIndex(
    (char, index) =>
      char >= "0" &&
      char <= "9" &&
      (index === 0 || "v@-/_.".includes(tag[index - 1]))
  );
  return start === -1 ? null : tag.slice(0, start);
}

/** "v2.0.0-rc.1" comes before "v2.0.0", and is a test of it. */
const isPrerelease = (tag) =>
  tag.slice(seriesOf(tag)?.length).split("+", 1)[0].includes("-");

async function pickRange({ from, to }) {
  if (from && to) return { from, to };
  const end = to ?? "HEAD";
  const newestFirst = (
    await git("tag", "--merged", end, "--sort=-creatordate")
  ).split("\n");
  const target = to ?? newestFirst.find((tag) => seriesOf(tag) !== null);
  if (!target)
    throw new Error(
      "No version tag found. Pass --from and --to with any two commits."
    );
  if (from) return { from, to: target };
  const byVersion = (
    // Without the suffix setting, Git sorts 1.0.0-rc.1 above 1.0.0.
    await git(
      "-c",
      "versionsort.suffix=-",
      "tag",
      "--merged",
      target,
      "--sort=-version:refname"
    )
  ).split("\n");
  const series = byVersion.filter((tag) => seriesOf(tag) === seriesOf(target));
  // People waiting for 2.0.0 want everything since 1.9.0, not since 2.0.0-rc.1.
  const previous = series
    .slice(series.indexOf(target) + 1)
    .find((tag) => isPrerelease(target) || !isPrerelease(tag));
  if (!series.includes(target) || !previous)
    throw new Error(
      `No earlier tag in the same series as ${target}. Pass --from.`
    );
  return { from: previous, to: target };
}

async function readCommits(range) {
  const log = await git("log", "-z", "--format=%H%n%s%n%b", range, "--");
  return log
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const [sha, subject, ...body] = entry.split("\n");
      return { sha, subject, body: body.join("\n"), pullRequests: [] };
    });
}

async function forEach(items, work) {
  const queue = [...items];
  const next = async () => {
    while (queue.length > 0) await work(queue.shift());
  };
  await Promise.all(Array.from({ length: AT_ONCE }, next));
}

/**
 * The first version of each package that has the commit, or its first prerelease if that's all there is.
 * One tag covers the whole repository, not one package.
 */
async function findVersions(sha) {
  const tags = await git(
    "tag",
    "--contains",
    sha,
    "--sort=creatordate",
    "--format=%(refname:short)%09%(creatordate:iso-strict)"
  );
  const oldestFirst = tags
    .split("\n")
    .map((line) => line.split("\t"))
    .filter(([tag]) => seriesOf(tag) !== null)
    .sort(([a], [b]) => isPrerelease(a) - isPrerelease(b));
  const first = new Map();
  for (const [tag, date] of oldestFirst) {
    const series = seriesOf(tag);
    if (first.has(series)) continue;
    first.set(series, {
      tag,
      version: tag.slice(series.length),
      at: new Date(date).toISOString(),
    });
  }
  return [...first.values()];
}

async function queryGitHub(repo, query) {
  const [owner, name] = repo.split("/");
  const args = ["-f", `owner=${owner}`, "-f", `name=${name}`];
  try {
    const { stdout } = await execute(
      "gh",
      ["api", "graphql", ...args, "-f", `query=${query}`],
      { maxBuffer: MAX_OUTPUT }
    );
    return JSON.parse(stdout).data.repository;
  } catch (error) {
    // One number that isn't an issue fails the command, but the rest of the answer is still there.
    const reply = error.stdout?.startsWith("{")
      ? JSON.parse(error.stdout)
      : null;
    if (
      reply?.data?.repository &&
      reply.errors.every(({ type }) => type === "NOT_FOUND")
    ) {
      return reply.data.repository;
    }
    throw explain("gh", ["api", "graphql"], error);
  }
}

async function queryRepository(repo, fields, perQuery) {
  const queries = [];
  for (let index = 0; index < fields.length; index += perQuery) {
    const batch = fields.slice(index, index + perQuery).join("\n");
    queries.push(
      `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${batch} } }`
    );
  }
  const found = {};
  await forEach(queries, async (query) => {
    Object.assign(found, await queryGitHub(repo, query));
  });
  return found;
}

/** Ask GitHub which pull request each commit came from, so squash, merge and rebase merges all work. */
async function linkPullRequests(repo, commits) {
  const fields = commits.map(
    ({ sha }) =>
      `c${sha}: object(oid: "${sha}") { ... on Commit { associatedPullRequests(first: 5) { nodes { number mergedAt } } } }`
  );
  const found = await queryRepository(repo, fields, COMMITS_PER_QUERY);
  for (const commit of commits) {
    const linked = found[`c${commit.sha}`]?.associatedPullRequests.nodes ?? [];
    commit.pullRequests = linked
      .filter((pr) => pr.mergedAt)
      .map((pr) => pr.number);
  }
}

/** Maps a commit to the later one that reverted it. Newest first, so reverting a revert restores the original. */
function findReverted(repo, commits) {
  const revertedBy = new Map();
  for (const later of commits) {
    if (revertedBy.has(later.sha)) continue;
    for (const earlier of commits) {
      const named =
        later.body.includes(`This reverts commit ${earlier.sha}`) ||
        earlier.pullRequests.some((number) =>
          later.body
            .split("\n")
            .some((line) => line.trim() === `Reverts ${repo}#${number}`)
        );
      if (named) revertedBy.set(earlier.sha, later.sha);
    }
  }
  return revertedBy;
}

const ISSUE_IDENTITY_FIELDS = "number repository { nameWithOwner }";
const POST_FIELDS = `${ISSUE_IDENTITY_FIELDS} title url bodyText createdAt authorAssociation
  stateReason(enableDuplicate: true) author { login __typename }`;
const COMMENT_FIELDS = `totalCount nodes {
  url createdAt bodyText authorAssociation author { login __typename } }`;
const DUPLICATE_FIELDS = `${POST_FIELDS}
  duplicateOf { ${ISSUE_IDENTITY_FIELDS} }
  comments(last: 20) { ${COMMENT_FIELDS} }`;
const ISSUE_FIELDS = `${POST_FIELDS} closedAt
  reactions(content: THUMBS_UP) { totalCount }
  comments(last: 100) { ${COMMENT_FIELDS} }
  timelineItems(itemTypes: [CROSS_REFERENCED_EVENT, MARKED_AS_DUPLICATE_EVENT], last: 50) { nodes {
    ... on CrossReferencedEvent { source { ... on Issue {
      ${DUPLICATE_FIELDS} } } }
    ... on MarkedAsDuplicateEvent {
      canonical {
        ... on Issue { ${ISSUE_IDENTITY_FIELDS} }
        ... on PullRequest { ${ISSUE_IDENTITY_FIELDS} } }
      duplicate { ... on Issue { ${DUPLICATE_FIELDS} } } } } }`;
const PULL_REQUEST_FIELDS = `number title url bodyText mergedAt
  author { login } mergedBy { login }
  closingIssuesReferences(first: 20) { nodes { ${ISSUE_FIELDS} } }`;

/** "Part of #12" names an issue the pull request doesn't close. Skips "other/repo#12". */
function numbersMentioned(text) {
  const parts = text.split("#");
  return parts.slice(1).flatMap((part, index) => {
    const before = parts[index].at(-1) ?? " ";
    const joined =
      before.toLowerCase() !== before.toUpperCase() ||
      (before >= "0" && before <= "9");
    const number = Number.parseInt(part, 10);
    return !joined && number > 0 ? [number] : [];
  });
}

const issueKey = (repo, number) => `${repo.toLowerCase()}#${number}`;
const identityOf = (issue) =>
  issueKey(issue.repository.nameWithOwner, issue.number);

/** Pairs each issue with the pull requests that closed it or only mention it. */
async function linkIssues(repo, pullRequests) {
  const linked = new Map();
  const link = (issue, pr, closes) => {
    const key = identityOf(issue);
    const entry = linked.get(key) ?? { issue, links: [] };
    entry.links.push({ pr, closes });
    linked.set(key, entry);
  };
  const mentions = [];
  for (const pr of pullRequests) {
    const closing = pr.closingIssuesReferences.nodes;
    for (const issue of closing) link(issue, pr, true);
    const known = new Set([
      ...closing.map(identityOf),
      ...pullRequests.map(({ number }) => issueKey(repo, number)),
    ]);
    for (const number of new Set(numbersMentioned(pr.bodyText))) {
      if (!known.has(issueKey(repo, number))) mentions.push({ number, pr });
    }
  }
  const fields = [...new Set(mentions.map(({ number }) => number))].map(
    (number) =>
      `i${number}: issueOrPullRequest(number: ${number}) { ... on Issue { ${ISSUE_FIELDS} } }`
  );
  const found = await queryRepository(repo, fields, ISSUES_PER_QUERY);
  for (const { number, pr } of mentions) {
    const issue = found[`i${number}`];
    if (!issue?.number) continue;
    // An issue finished before this merge is background. One that was turned
    // down is not: those people were told no, and now it shipped.
    const finished =
      issue.closedAt &&
      issue.closedAt < pr.mergedAt &&
      issue.stateReason !== "NOT_PLANNED";
    if (!finished) link(issue, pr, false);
  }
  return [...linked.values()];
}

function quote(text) {
  const line = text
    .split("\n")
    .map((part) => part.trim())
    .filter(Boolean)
    .join(" ");
  return line.length > QUOTE_LENGTH ? `${line.slice(0, QUOTE_LENGTH)}…` : line;
}

/** One entry per issue: a fix, its follow-up and a release pull request can all point to the same one. */
function describeIssue({ issue, links }, team, versions) {
  const pullRequests = links.map(({ pr }) => pr);
  const authors = new Set(pullRequests.map((pr) => pr.author?.login));
  const firstMerge = pullRequests.map((pr) => pr.mergedAt).sort()[0];
  const isTeam = (entry) =>
    TEAM.has(entry.authorAssociation) || team.has(entry.author?.login);
  const isOutside = (entry) =>
    entry.author !== null &&
    entry.author.__typename !== "Bot" &&
    !authors.has(entry.author.login) &&
    !isTeam(entry);

  const duplicates = new Map();
  for (const event of issue.timelineItems.nodes) {
    const source = event.duplicate ?? event.source;
    const canonical = source?.duplicateOf ?? event.canonical;
    if (
      source?.stateReason === "DUPLICATE" &&
      identityOf(source) !== identityOf(issue) &&
      (!canonical || identityOf(canonical) === identityOf(issue))
    ) {
      duplicates.set(identityOf(source), source);
    }
  }
  const people = new Map();
  for (const source of [issue, ...duplicates.values()]) {
    for (const entry of [source, ...source.comments.nodes]) {
      if (!isOutside(entry)) continue;
      const { login } = entry.author;
      const person = people.get(login) ?? { login, said: [] };
      person.said.push({
        issue: source.number,
        opened: entry === source,
        afterMerge: entry.createdAt > firstMerge,
        at: entry.createdAt,
        url: entry.url,
        text: quote(entry.bodyText),
      });
      people.set(login, person);
    }
  }
  // The team named a version that has the work here, once it was out.
  const released = pullRequests.flatMap((pr) => versions.get(pr.number));
  const announcement = issue.comments.nodes.find(
    (comment) =>
      isTeam(comment) &&
      released.some(
        ({ version, at }) =>
          comment.createdAt >= at && comment.bodyText.includes(version)
      )
  );
  return {
    number: issue.number,
    title: issue.title,
    url: issue.url,
    openedBy: issue.author?.login ?? null,
    stateReason: issue.stateReason,
    thumbsUp: issue.reactions.totalCount,
    olderCommentsNotRead:
      issue.comments.totalCount - issue.comments.nodes.length,
    alreadyTold: announcement?.url ?? null,
    people: [...people.values()],
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      from: { type: "string" },
      to: { type: "string" },
      repo: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return USAGE;

  const { from, to } = await pickRange(values);
  const repo =
    values.repo ??
    JSON.parse(await run("gh", ["repo", "view", "--json", "nameWithOwner"]))
      .nameWithOwner;
  if (repo.split("/").filter(Boolean).length !== 2)
    throw new Error("--repo must look like owner/name.");
  // Later commits matter too: something reverted after the release should not be announced.
  const [released, since] = await Promise.all([
    readCommits(`${from}..${to}`),
    readCommits(`${to}..HEAD`),
  ]);
  const laterReverts = since.filter(
    (commit) =>
      commit.body.includes("This reverts commit") ||
      commit.body.includes(`Reverts ${repo}#`)
  );
  await linkPullRequests(repo, [...laterReverts, ...released]);
  const revertedBy = findReverted(repo, [...laterReverts, ...released]);

  const commitsByPullRequest = new Map();
  for (const commit of released) {
    for (const number of commit.pullRequests)
      commitsByPullRequest.set(number, [
        ...(commitsByPullRequest.get(number) ?? []),
        commit.sha,
      ]);
  }
  const fields = [...commitsByPullRequest.keys()].map(
    (number) =>
      `p${number}: pullRequest(number: ${number}) { ${PULL_REQUEST_FIELDS} }`
  );
  const pullRequests = Object.values(
    await queryRepository(repo, fields, PULL_REQUESTS_PER_QUERY)
  );

  // Whoever merges is on the team, even when their membership is private.
  const team = new Set(pullRequests.map((pr) => pr.mergedBy?.login));
  const describeLink = ({ pr, closes }) => {
    const commits = commitsByPullRequest.get(pr.number);
    return {
      number: pr.number,
      title: pr.title,
      url: pr.url,
      author: pr.author?.login ?? null,
      mergedAt: pr.mergedAt,
      closes,
      commits,
      releasedIn: versions.get(pr.number).map(({ tag }) => tag),
      revertedBy: commits.map((sha) => revertedBy.get(sha)).filter(Boolean),
    };
  };
  const linked = await linkIssues(repo, pullRequests);
  const versions = new Map();
  const needed = linked.flatMap(({ links }) =>
    links.map(({ pr }) => pr.number)
  );
  await forEach(new Set(needed), async (number) => {
    versions.set(
      number,
      await findVersions(commitsByPullRequest.get(number)[0])
    );
  });
  const issues = linked
    .map((entry) => ({
      ...describeIssue(entry, team, versions),
      shippedIn: entry.links.map(describeLink),
    }))
    .filter((issue) => issue.people.length > 0 || issue.thumbsUp > 0);
  const people = new Set(
    issues.flatMap((issue) => issue.people.map(({ login }) => login))
  );
  const counts = {
    commits: released.length,
    pullRequests: pullRequests.length,
    issues: issues.length,
    issuesOnlyTheTeamAskedFor: linked.length - issues.length,
    people: people.size,
  };
  const withIssue = new Set(
    linked.flatMap(({ links }) => links.map(({ pr }) => pr.number))
  );
  const pullRequestsWithoutIssue = pullRequests
    .filter((pr) => !withIssue.has(pr.number))
    .map(({ number, title }) => ({ number, title }));
  const commitsWithoutPullRequest = released
    .filter((commit) => commit.pullRequests.length === 0)
    .map(({ sha, subject }) => ({ sha, subject }));
  return JSON.stringify(
    {
      repo,
      from,
      to,
      counts,
      issues,
      pullRequestsWithoutIssue,
      commitsWithoutPullRequest,
    },
    null,
    1
  );
}

try {
  console.log(await main());
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
