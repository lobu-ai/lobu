# tell-who-asked

After a release, find the people who asked for what shipped, check that they really got it, and draft a reply to each one.

It's a skill and one script with no dependencies. It's made for GitHub Copilot CLI, and other agents that read `SKILL.md` can use it too. You need `git`, Node 20 or newer and a signed-in [GitHub CLI](https://cli.github.com).

```bash
copilot plugin install lobu-ai/lobu:integrations/tell-who-asked
```

Then, in your repository:

> We just released. Who asked for what's in it, and what should I tell them?

## What happens

1. The script lists the pull requests between two tags, the issues they closed or mention, and the people outside your team who asked. It includes people whose issue was closed as a duplicate, and people you once told "not planned". It marks work that was reverted, issues where you already announced this version, and what people wrote after the merge.
2. The agent compares what each person asked for with the code that shipped, and calls it `shipped`, `partly` or `check`. If it can't name the lines, it's `check`.
3. You get a draft comment per issue and the command to post it. Nothing is posted for you.

You can run the script on its own too:

```bash
node skills/tell-who-asked/scripts/who-asked.mjs --from v1.4.0 --to v1.5.0
```

It reads Git history and GitHub issues through `gh`, and sends nothing anywhere else.

## People who asked outside GitHub

Requests also arrive in Slack, email and support threads. If your agent is connected to a tool that searches those, the skill uses it too. [Lobu.ai](https://lobu.ai) is ours:

```bash
copilot mcp add --transport http lobu https://lobu.ai/mcp
```

This is optional, and everything above works without it.

## License

Apache-2.0
