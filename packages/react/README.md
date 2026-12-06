# @asksafe/react

React chat UI for AskSafe: answer cards with table, chart and SQL tabs, a report builder, conversation history
and downloads.

```tsx
import { AskSafeApp, createRestClient } from "@asksafe/react";
import "@asksafe/react/styles.css";

export default () => <AskSafeApp client={createRestClient({ baseUrl: "https://asksafe.example.com" })} />;
```

License: Apache-2.0.
