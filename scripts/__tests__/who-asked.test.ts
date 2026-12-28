import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

const SCRIPT = resolve(
  import.meta.dir,
  "../../integrations/tell-who-asked/skills/tell-who-asked/scripts/who-asked.mjs"
);

type Person = { login: string; association?: string; bot?: boolean };
const maintainer: Person = { login: "maintainer", association: "MEMBER" };
const author = ({ login, bot }: Person) => ({
  login,
  __typename: bot ? "Bot" : "User",
});
const said = (person: Person, createdAt: string, bodyText: string) => ({
  url: `https://example.test/${person.login}/${createdAt}`,
  createdAt,
  bodyText,
  authorAssociation: person.association ?? "NONE",
  author: author(person),
});
const issue = (
  number: number,
  person: Person,
  comments: ReturnType<typeof said>[] = [],
  extra = {},
  repository = "acme/app"
) => ({
  ...said(person, "2026-01-01T00:00:00Z", `Request ${number}`),
  number,
  repository: { nameWithOwner: repository },
  url: `https://example.test/${repository}/issues/${number}`,
  title: `Issue ${number}`,
  stateReason: "COMPLETED",
  reactions: { totalCount: 0 },
  comments: { totalCount: comments.length, nodes: comments },
  timelineItems: { nodes: [] as unknown[] },
  ...extra,
});
const duplicate = (
  number: number,
  person: Person,
  duplicateOf: number | null,
  canonicalRepository = "acme/app"
) => ({
  source: {
    ...issue(number, person),
    stateReason: "DUPLICATE",
    duplicateOf: duplicateOf && {
      number: duplicateOf,
      repository: { nameWithOwner: canonicalRepository },
    },
  },
});
const pullRequest = (
  number: number,
  issues: ReturnType<typeof issue>[],
  by = maintainer
) => ({
  number,
  bodyText: "",
  title: `PR ${number}`,
  url: `https://example.test/pull/${number}`,
  mergedAt: "2026-02-01T00:00:00Z",
  author: author(by),
  mergedBy: { login: "private-member" },
  closingIssuesReferences: { nodes: issues },
});

describe("who-asked", () => {
  let root: string;
  let environment: NodeJS.ProcessEnv;
  let output: any;

  const run = (...args: string[]) =>
    spawnSync("node", [SCRIPT, ...args], {
      cwd: join(root, "repo"),
      env: environment,
      encoding: "utf8",
    });

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "who-asked-"));
    mkdirSync(join(root, "repo"));
    mkdirSync(join(root, "bin"));
    let minute = 0;
    const git = (...args: string[]) => {
      const date = new Date(Date.UTC(2026, 1, 10, 0, minute++)).toISOString();
      return execFileSync(
        "git",
        [
          "-c",
          "user.name=t",
          "-c",
          "user.email=t@example.test",
          "-c",
          "commit.gpgsign=false",
          "-c",
          "tag.gpgsign=false",
          ...args,
        ],
        {
          cwd: join(root, "repo"),
          env: {
            ...process.env,
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_COMMITTER_DATE: date,
            GIT_AUTHOR_DATE: date,
          },
          encoding: "utf8",
        }
      ).trim();
    };
    const links: Record<string, number> = {};
    const commit = (pr: number | null, body = "") => {
      git(
        "commit",
        "--allow-empty",
        "-m",
        pr ? `Change ${pr}` : "Direct push",
        ...(body ? ["-m", body] : [])
      );
      const sha = git("rev-parse", "HEAD");
      if (pr) links[sha] = pr;
      return sha;
    };

    git("init", "-q");
    git("commit", "--allow-empty", "-m", "Start");
    git("tag", "nightly");
    for (const version of [
      "0.9.0",
      "1.0.0-rc.1",
      "1.0.0-rc.2",
      "1.0.0",
      "1.0.1-rc.1",
      "1.0.1",
    ]) {
      commit(null);
      git("tag", `range-v${version}`);
    }
    git("tag", "metadata-v0.9.0");
    commit(30);
    git("tag", "metadata-v1.0.0-rc.1+build-1");
    commit(null);
    git("tag", "metadata-v1.0.0+build-1");
    commit(null);
    git("tag", "metadata-v1.0.1-rc.1+build-2");
    commit(null);
    git("tag", "metadata-v1.0.1");
    commit(1);
    git("tag", "api-v7.0.0");
    git("tag", "app-v1.9.0");
    commit(2);
    git("tag", "api-v7.1.0");
    commit(3);
    commit(10);
    git("tag", "core-v5.0.0");
    commit(null);
    const undone = commit(11);
    const restored = commit(12);
    commit(13);
    git("tag", "core-v5.1.0");
    git("tag", "app-v1.10.0-rc.1");
    commit(14);
    commit(15);
    commit(16);
    git("tag", "app-v1.10.0");
    commit(20, `This reverts commit ${undone}.`);
    const revert = commit(21, `This reverts commit ${restored}.`);
    commit(22, `This reverts commit ${revert}.`);
    commit(23, "Reverts acme/app#13");

    const main = issue(
      100,
      { login: "asker" },
      [
        said(
          { login: "helper-bot", bot: true },
          "2026-01-02T00:00:00Z",
          "Triage"
        ),
        said(
          { login: "colleague", association: "COLLABORATOR" },
          "2026-01-02T00:00:00Z",
          "On it"
        ),
        said(
          { login: "second" },
          "2026-01-03T00:00:00Z",
          "I need this on Windows"
        ),
        said({ login: "private-member" }, "2026-01-03T12:00:00Z", "Same here"),
        said({ login: "contributor" }, "2026-01-04T00:00:00Z", "I'll write it"),
        said(maintainer, "2026-02-02T00:00:00Z", "Planned for 1.10.0"),
        said({ login: "late" }, "2026-02-20T00:00:00Z", "Still fails for me"),
        said(maintainer, "2026-02-21T00:00:00Z", "Out in 1.10.0"),
      ],
      {
        timelineItems: {
          nodes: [
            duplicate(101, { login: "twin" }, null),
            duplicate(102, { login: "stranger" }, 999),
            duplicate(105, { login: "wrong-repo" }, 100, "acme/other"),
            {
              canonical: {
                number: 100,
                repository: { nameWithOwner: "acme/app" },
              },
              duplicate: duplicate(101, { login: "twin" }, 100).source,
            },
          ],
        },
      }
    );
    const nativeDuplicate = {
      ...duplicate(104, { login: "native-asker" }, 103).source,
      comments: {
        totalCount: 1,
        nodes: [
          said({ login: "native-commenter" }, "2026-01-02T00:00:00Z", "Me too"),
        ],
      },
    };
    const native = issue(103, maintainer, [], {
      timelineItems: {
        nodes: [
          {
            canonical: {
              number: 103,
              repository: { nameWithOwner: "acme/app" },
            },
            duplicate: nativeDuplicate,
          },
          {
            canonical: {
              number: 103,
              repository: { nameWithOwner: "acme/app" },
            },
            duplicate: {
              ...nativeDuplicate,
              number: 106,
              stateReason: null,
              author: author({ login: "reopened" }),
            },
          },
        ],
      },
    });
    const pullRequests = [
      pullRequest(30, [issue(300, { login: "metadata-asker" })]),
      pullRequest(2, []),
      {
        ...pullRequest(3, []),
        bodyText:
          "First part of #140.\nAfter #141, #9999 and other/library#142.\nTurned down in #143.",
      },
      pullRequest(10, [main, native], { login: "contributor" }),
      pullRequest(11, [issue(110, { login: "undone-asker" })]),
      pullRequest(12, [issue(120, { login: "restored-asker" })]),
      pullRequest(13, [
        issue(130, { login: "undone-on-github" }),
        issue(131, maintainer),
      ]),
      // A release pull request closes the same issue again, weeks after the fix.
      {
        ...pullRequest(14, [main], { login: "release-bot", bot: true }),
        mergedAt: "2026-02-25T00:00:00Z",
      },
      {
        ...pullRequest(15, [
          issue(42, { login: "alpha-asker" }, [], {}, "acme/alpha"),
        ]),
        bodyText: "Also part of #42.",
      },
      {
        ...pullRequest(16, [
          issue(42, { login: "beta-asker" }, [], {}, "acme/beta"),
        ]),
        bodyText: "Also part of #42.",
      },
    ];
    const mentioned = [
      issue(42, { login: "app-asker" }, [], { closedAt: null }),
      issue(140, { login: "partly-served" }, [], {
        closedAt: null,
        stateReason: null,
      }),
      issue(141, { login: "served-before" }, [], {
        closedAt: "2025-12-01T00:00:00Z",
      }),
      issue(142, { login: "someone-elsewhere" }, [], { closedAt: null }),
      issue(143, { login: "told-no" }, [], {
        closedAt: "2025-12-01T00:00:00Z",
        stateReason: "NOT_PLANNED",
      }),
    ];
    // Stands in for GitHub: answers the aliases the script asked for, the way the API does.
    writeFileSync(
      join(root, "bin", "gh"),
      `#!${process.execPath}
const links = ${JSON.stringify(links)};
const pullRequests = ${JSON.stringify(pullRequests)};
const issues = ${JSON.stringify(mentioned)};
const query = process.argv.find((arg) => arg.startsWith("query=")) ?? "";
const queriedIssue = (issue) => ({
  ...issue,
  timelineItems: { nodes: issue.timelineItems.nodes.filter((event) =>
    query.includes(event.source ? "CROSS_REFERENCED_EVENT" : "MARKED_AS_DUPLICATE_EVENT")) },
});
const repository = {};
for (const [sha, number] of Object.entries(links)) {
  if (query.includes('oid: "' + sha + '"')) repository["c" + sha] = { associatedPullRequests: { nodes: [{ number, mergedAt: "2026-02-01T00:00:00Z" }, { number: 900, mergedAt: null }] } };
}
for (const pr of pullRequests) if (query.includes("pullRequest(number: " + pr.number + ")")) repository["p" + pr.number] = {
  ...pr, closingIssuesReferences: { nodes: pr.closingIssuesReferences.nodes.map(queriedIssue) },
};
const errors = [];
for (const number of [...issues.map((issue) => issue.number), 9999]) {
  if (!query.includes("issueOrPullRequest(number: " + number + ")")) continue;
  repository["i" + number] = issues.find((issue) => issue.number === number) ?? null;
  if (!repository["i" + number]) errors.push({ type: "NOT_FOUND" });
}
console.log(JSON.stringify(process.argv[2] === "repo" ? { nameWithOwner: "acme/app" } : { data: { repository }, errors }));
if (errors.length) process.exitCode = 1;
`
    );
    chmodSync(join(root, "bin", "gh"), 0o755);
    environment = {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      PATH: `${join(root, "bin")}${delimiter}${process.env.PATH}`,
    };

    const result = run();
    expect(result.stderr).toBe("");
    output = JSON.parse(result.stdout);
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const findIssue = (number: number) =>
    output.issues.find((item: any) => item.number === number);
  const revertsOf = (number: number) =>
    findIssue(number).shippedIn.flatMap((pr: any) => pr.revertedBy);

  test("compares the newest tag with the previous one of the same package", () => {
    expect(output).toMatchObject({
      repo: "acme/app",
      from: "app-v1.9.0",
      to: "app-v1.10.0",
    });
    expect(output.counts).toEqual({
      commits: 10,
      pullRequests: 9,
      issues: 10,
      issuesOnlyTheTeamAskedFor: 1,
      people: 14,
    });
    expect(output.pullRequestsWithoutIssue).toEqual([
      { number: 2, title: "PR 2" },
    ]);
    expect(output.commitsWithoutPullRequest).toHaveLength(1);
  });

  test("lists each issue once, with people outside the team and those on its duplicates", () => {
    const { people, shippedIn } = findIssue(100);
    expect(shippedIn.map((pr: any) => pr.number).sort()).toEqual([10, 14]);
    expect(people.map((person: any) => person.login)).toEqual([
      "asker",
      "second",
      "late",
      "twin",
    ]);
    expect(people[3].said).toMatchObject([{ issue: 101, opened: true }]);
    expect(people[3].said).toHaveLength(1);
  });

  test("reads requesters and comments from native duplicate events, excluding reopened issues", () => {
    expect(findIssue(103).people.map((person: any) => person.login)).toEqual([
      "native-asker",
      "native-commenter",
    ]);
    expect(findIssue(103).people[0].said).toMatchObject([
      { issue: 104, opened: true },
    ]);
  });

  test("keeps cross-repository issue numbers separate and still reads local mentions", () => {
    const matching = output.issues.filter((item: any) => item.number === 42);
    expect(matching).toHaveLength(3);
    for (const [repository, login, links] of [
      ["alpha", "alpha-asker", [{ number: 15, closes: true }]],
      ["beta", "beta-asker", [{ number: 16, closes: true }]],
      [
        "app",
        "app-asker",
        [
          { number: 15, closes: false },
          { number: 16, closes: false },
        ],
      ],
    ] as const) {
      const request = matching.find(
        (item: any) =>
          item.url === `https://example.test/acme/${repository}/issues/42`
      );
      expect(request).toMatchObject({ people: [{ login }], shippedIn: links });
      expect(request.shippedIn).toHaveLength(links.length);
    }
  });

  test.each([
    ["range-v1.0.1", "range-v1.0.0", 2],
    ["range-v1.0.1-rc.1", "range-v1.0.0", 1],
    ["range-v1.0.0", "range-v0.9.0", 3],
    ["range-v1.0.0-rc.2", "range-v1.0.0-rc.1", 1],
    ["metadata-v1.0.1", "metadata-v1.0.0+build-1", 2],
    ["metadata-v1.0.1-rc.1+build-2", "metadata-v1.0.0+build-1", 1],
    ["metadata-v1.0.0+build-1", "metadata-v0.9.0", 2],
    ["metadata-v1.0.0-rc.1+build-1", "metadata-v0.9.0", 1],
  ])("selects the preceding release for %s", (to, from, commits) => {
    const result = run("--to", to);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      from,
      to,
      counts: { commits },
    });
  });

  test("attributes work to the first final release with hyphenated build metadata", () => {
    const result = run("--from", "metadata-v0.9.0", "--to", "metadata-v1.0.1");
    expect(result.status).toBe(0);
    const request = JSON.parse(result.stdout).issues.find(
      (item: any) => item.number === 300
    );
    const releasedIn = request.shippedIn[0].releasedIn;
    expect(releasedIn).toContain("metadata-v1.0.0+build-1");
    expect(releasedIn).not.toContain("metadata-v1.0.1");
    expect(releasedIn).not.toContain("metadata-v1.0.0-rc.1+build-1");

    const nextRelease = run("--to", "metadata-v1.0.1");
    expect(nextRelease.status).toBe(0);
    expect(JSON.parse(nextRelease.stdout).issues).toEqual([]);
  });

  test("names the first version of each package that has the work", () => {
    const releasedIn = (number: number) =>
      findIssue(number).shippedIn[0].releasedIn;
    expect(releasedIn(100)).toEqual(["core-v5.0.0", "app-v1.10.0"]);
    expect(releasedIn(110)).toEqual(["core-v5.1.0", "app-v1.10.0"]);
  });

  test("adds an issue that a pull request mentions, if it was open or turned down", () => {
    expect(findIssue(140)).toMatchObject({
      openedBy: "partly-served",
      shippedIn: [{ number: 3, closes: false }],
    });
    expect(findIssue(100).shippedIn).toMatchObject([
      { closes: true, author: "contributor" },
      { closes: true },
    ]);
    expect(findIssue(143).stateReason).toBe("NOT_PLANNED");
    expect(findIssue(141)).toBeUndefined();
    expect(findIssue(142)).toBeUndefined();
  });

  test("tells an announcement from a plan, and marks what was said after the merge", () => {
    expect(findIssue(100).alreadyTold).toBe(
      "https://example.test/maintainer/2026-02-21T00:00:00Z"
    );
    expect(findIssue(110).alreadyTold).toBeNull();
    expect(
      findIssue(100)
        .people.filter((person: any) => person.said[0].afterMerge)
        .map((person: any) => person.login)
    ).toEqual(["late"]);
  });

  test("marks work reverted after the release, unless the revert was reverted", () => {
    expect(revertsOf(110)).toHaveLength(1);
    expect(revertsOf(130)).toHaveLength(1);
    expect(revertsOf(120)).toEqual([]);
    expect(revertsOf(100)).toEqual([]);
  });

  test.each([
    "app-v1.9.0",
    "HEAD",
  ])("explains what to pass when nothing comes before %s", (to) => {
    const result = run("--to", to);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Pass --from");
  });
});
