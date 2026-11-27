# dsh-occ-superagent

> **Research prototype for reference only, not an official DeepSeek product.** This code grew out of our team's day-to-day development work, with much of the engineering done by coding agents. Treat it as research code, not production-ready software. It may still contain bugs, and its coding style and engineering practices may be inconsistent. Review and adapt it before using it in your own environment.
>
> We have adapted it for publication, so it is not identical to our internal version or the implementation described in *Exploring Super-agent Design: Towards a More Autonomous Agent System*. Some designs discussed in the article are directions for future development and are not implemented in this prototype.

dsh-occ-superagent is a proactive agent bundle for [DeepSeek Harness](https://www.deepseek.com/en/harness/). Its Sources turn everyday events into work items: a GitHub issue, a Feishu or WeChat message, a note in your Obsidian inbox. When someone allowed asks the agent for work, it opens a ticket, works on it in its own agent session and directory, and answers in the original conversation, for example with a pull request. A web panel shows what needs a person.

It is also a way of working with an agent: **take as little human attention as possible, and give as much value as possible.** An agent that can act for a whole team can also waste a whole team's attention, so it acts only when asked or when a rule the team wrote allows it, and speaks only when someone must act or can use a result. [docs/000-philosophy.md](docs/000-philosophy.md) explains the principle and what it asks of the operator.

## Sources

| Source | Kind id | What it does |
|---|---|---|
| GitHub | `github` | Issues and pull requests become tickets; the agent replies in comments and opens pull requests; a ticket follows its pull request until it merges or closes |
| Feishu | `feishu` | Group and direct messages become tickets, with history recovery and subscribed-thread polling |
| WeChat (ClawBot) | `wechat` | Text messages in WeChat direct chats become tickets; replies go back to the same conversation. Off by default — read the compliance note below |
| WeCom | `wecom` | The intelligent-robot long connection carries single-chat and group messages into tickets |
| Obsidian inbox | `obsidian` | A note in a watched vault folder becomes a ticket (`task: true` or `@superagent` in it); replies are appended next to the note as `<note>.reply.md` |
| Watchdog | `watchdog` | Deterministic stall/failure detection over open tickets; shadow mode records only |

Every Source is **disabled by default**; enable what you need in your profile's `cordis.patch.yml` and configure it on the Source settings page. The Obsidian inbox is the quickest start — three lines of configuration:

```yaml
- id: dsh-occ-superagent-obsidian
  disabled: false
```

…then point the Source at a folder of your vault (`folders: [{ id: 'inbox', path: '<absolute folder path>', listen: 'tasks' }]) and drop a note with `task: true` in its frontmatter.

> [!WARNING]
> The WeChat source automates a personal WeChat account through a bot framework. This may violate WeChat's terms of service and can lead to account restriction. It ships disabled, is not enabled by any default configuration, and you use it at your own risk with an account you own.

## Positioning

- **Official connectors** (dsh 0.2.3+; Feishu, WeCom, DingTalk…) let the agent *call a service inside a chat you started*. This bundle is the other direction: **event-driven Sources that open tickets and work unattended**, under an explicit admission Policy.
- **dsh-obsidian** (community) gives the agent tools to *read and write notes when asked*. The Obsidian Source here makes notes *start work on their own* and keeps the conversation on the note itself. They compose well.

## Setup

Setup has many steps, so an agent does it with you. Ask your coding agent:

> Read SETUP.md in this repository and set up dsh-occ-superagent with me.

It asks one short question at a time, shows the full plan once, and then installs and configures everything. [SETUP.md](SETUP.md) is what it follows.

## Documentation

Read the numbered documents in order; each builds only on the ones before it.

- [000 Philosophy](docs/000-philosophy.md)
- [001 Domain model](docs/001-domain.md)
- [002 Authorization](docs/002-authorization.md)
- [003 Execution](docs/003-execution.md)
- [004 Prompts](docs/004-prompts.md)
- [005 Panel](docs/005-panel.md)
- [006 Deployment](docs/006-deployment.md): manual setup, configuration, upgrades and troubleshooting
- [007 Architecture](docs/007-architecture.md)
- [008 Cookbook](docs/008-cookbook.md): adding a Source

## Development

`pnpm check` runs the typecheck, the tests and the build.

## License

[MIT](LICENSE)
