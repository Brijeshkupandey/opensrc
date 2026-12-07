# AskSafe desktop template

An Electron app that shows the AskSafe chat for one project. It starts the AskSafe REST server inside the app on
127.0.0.1 with a random per-launch token that the main process adds to the window's requests — the page never
sees it and other programs cannot call the API.

```bash
pnpm build                                    # from the repository root (builds the chat UI)
pnpm --filter @asksafe/desktop-example start -- --project /path/to/asksafe.yaml
xvfb-run -a pnpm --filter @asksafe/desktop-example test   # end-to-end test (Linux needs a display)
pnpm --filter @asksafe/desktop-example dist   # installer for this OS (bundles the app with esbuild first)
pnpm --filter @asksafe/desktop-example dist:dir && xvfb-run -a pnpm --filter @asksafe/desktop-example test   # test the packaged app
```

Change `productName`, `appId` and icons in `package.json` for your own app.

`app.mjs` is the app; `main.mjs` runs it from source; `build.mjs` bundles it (with the @asksafe packages) into
`dist/main.mjs` for installers. Installers for macOS, Windows and Linux are built on GitHub by the
**Desktop installers** workflow (Actions → Desktop installers → Run workflow, or push a `v*` tag). They are
not signed with a developer certificate; sign them with your own before distributing widely.

Opening the unsigned installers the first time:

- **macOS** (`AskSafe-0.1.0-arm64.dmg`, Apple silicon): open the .dmg and drag AskSafe to Applications. The first
  time, right-click AskSafe → **Open** → **Open**. If macOS says the app is damaged, run
  `xattr -cr /Applications/AskSafe.app` once in Terminal (it removes the download quarantine flag).
- **Windows** (`AskSafe Setup 0.1.0.exe`): if SmartScreen appears, click **More info** → **Run anyway**.
