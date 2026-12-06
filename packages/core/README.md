# @asksafe/core

The AskSafe engine: a read-only, guarded data agent. Ask a business question; get a summary, rows, a report
definition and the SQL — with a SQL guard, row security, privacy modes, an admin policy and a tamper-evident
audit log built in. Includes the SQLite adapter and the OpenAI-compatible and Anthropic providers.

```ts
import { createDataAgent, loadProject } from "@asksafe/core";

const project = await loadProject("asksafe.yaml");
const agent = await createDataAgent({ pack: project.pack, config: project.config });
const answer = await agent.ask({ question: "What were our sales last month?", userId: "jsmith" });
console.log(answer.summary, answer.rows);
await agent.close();
```

See the [main README](../../README.md) and [docs](../../docs). License: Apache-2.0.
