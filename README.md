# share-doc

離線優先、可以多人即時共編的文件工具（Markdown + Notion 式 Database + 圖片 / GIF）。
目前是 **MVP：只在本地使用（單機、個人用）**。

- 機制設計：[docs/architecture.md](docs/architecture.md)
- MVP 範圍：[docs/mvp.md](docs/mvp.md)
- 授權：[AGPL-3.0](LICENSE)

## 開發環境

- Node：用 [fnm](https://github.com/Schniz/fnm) 管理，版本寫在 `.node-version`（26）。`fnm use` 之後再執行 pnpm。
- pnpm：版本鎖在 `package.json` 的 `packageManager`。
- Rust：版本鎖在 `rust-toolchain.toml`；測試用 `cargo-nextest`（`cargo install cargo-nextest --locked`）。

```sh
fnm use
pnpm install
pnpm build          # napi addon、各套件、Electron
pnpm dev:desktop    # 開發模式啟動桌面版
pnpm check          # 全部測試：Rust、型別檢查、單元／契約測試、Electron E2E
```

## 專案結構

```
crates/      Rust：core（文件模型）、storage（SQLite）、bindings-*（napi / wasm）
packages/    TS：host-api、host-*、ui-kit（shadcn）、editor、i18n、app-shell…
apps/        desktop（Electron）、web
docs/        設計文件
```

套件之間的規則：UI 套件只能透過 `@share-doc/host-api` 跟平台溝通，不能直接 import Electron 或 wasm。

## 測試分層

| 層 | 工具 | 位置 |
|---|---|---|
| Rust core（含 CRDT 收斂 proptest） | cargo-nextest | `crates/*` |
| Host API 契約測試（同一套測試跑在每個 Host 上） | Vitest | `packages/host-api/src/contract.ts` |
| UI 元件 | Vitest | `packages/*/test` |
| Electron E2E | Playwright `_electron` | `apps/desktop/e2e` |

沒有顯示器的 Linux（CI、SSH）上，E2E 會自動改用 `--ozone-platform=headless`。
