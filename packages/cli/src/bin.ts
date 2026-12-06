#!/usr/bin/env node
// Entry point. Node 22 marks node:sqlite as experimental and prints a warning on every run;
// hide that one warning (others still show), then start the CLI.
const show = process.listeners("warning");
process.removeAllListeners("warning");
process.on("warning", (w) => {
  if (w.name === "ExperimentalWarning" && /SQLite/i.test(w.message)) return;
  for (const l of show) l.call(process, w);
});
await import("./main.js");
