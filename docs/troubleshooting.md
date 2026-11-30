# 疑難排解

開發環境遇到的問題、原因與解法。

## `pnpm build` 失敗：rustup 下載 toolchain 時 `could not rename downloaded file`

### 症狀

第一次在一台機器上跑 `pnpm build`，或是 `rust-toolchain.toml` 的版本剛升級時，`@share-doc/native#build` 失敗：

```
@share-doc/native:build: info: syncing channel updates for '1.99.1-aarch64-apple-darwin'
@share-doc/native:build: info: downloading component 'rust-docs'
@share-doc/native:build: error: component download failed for rust-docs-aarch64-apple-darwin:
  could not rename downloaded file from '~/.rustup/downloads/<hash>.partial'
  to '~/.rustup/downloads/<hash>': No such file or directory (os error 2)
@share-doc/native:build: Internal Error: Command failed: rustc -vV
    at getSystemDefaultTarget (.../@napi-rs/cli/dist/cli.js)
```

### 原因

1. `rust-toolchain.toml` 鎖定了 Rust 版本（例如 `1.99.1`）。這台機器還沒裝這個版本時，第一次呼叫 `cargo` 或 `rustc`，rustup 就會**自動下載安裝**。
2. `pnpm build` 是 `turbo run build`。turbo 會**平行**執行彼此沒有相依關係的任務，其中有兩個會用到 Rust：
   - `@share-doc/native`（`crates/bindings-napi`）：`napi build`，會先執行 `rustc -vV`
   - `@share-doc/host-wasm`：`cargo build --target wasm32-unknown-unknown`
3. 兩個任務同時觸發 rustup 自動安裝**同一個 toolchain**，而且共用 `~/.rustup/downloads/` 裡同一個暫存檔（檔名是內容的 hash）。其中一個程序把 `.partial` 改名或清掉之後，另一個程序再改名就找不到檔案（`os error 2`）。rustup 的自動安裝沒有防止多個程序同時安裝的鎖，所以會互相衝突。
4. `rustc -vV` 因此失敗，`napi` 拋出 `Internal Error`，整個 build 中止。

這個問題跟 Node、pnpm 或專案程式碼都無關，只有 toolchain 還沒裝好的時候才會出現。

### 解法

先單獨裝好 toolchain，不要平行執行，再跑 build：

```sh
rustup toolchain install   # 在專案根目錄執行，依 rust-toolchain.toml 安裝版本、components 與 targets
fnm use
pnpm build
```

如果還是出現下載錯誤，先清掉殘留的暫存檔再重裝：

```sh
rm -rf ~/.rustup/downloads/* ~/.rustup/tmp/*
rustup toolchain install
```

### 預防

- 新機器設定開發環境，或升級 `rust-toolchain.toml` 之後，**先跑一次 `rustup toolchain install`**，再跑 `pnpm build` 或 `pnpm check`。
- CI 也一樣：在跑 turbo 之前，先用一個步驟安裝 toolchain。

## `pnpm build` 失敗：`wasm-bindgen: command not found`

### 症狀

```
@share-doc/host-wasm:build:     Finished `release` profile [optimized] target(s) in 0.22s
@share-doc/host-wasm:build: sh: wasm-bindgen: command not found
@share-doc/host-wasm:build: [ELIFECYCLE] Command failed with exit code 127.
```

### 原因

`@share-doc/host-wasm` 的 build 分成兩步：先用 `cargo build --target wasm32-unknown-unknown` 編出 `.wasm`，再用 **`wasm-bindgen` CLI** 產生給 JS 用的 binding（`packages/host-wasm/pkg`）。

`wasm-bindgen` CLI 不是 Rust toolchain 的一部分，`rustup toolchain install` 不會裝它，pnpm 也不會裝。本機要另外安裝。CI 在 `.github/workflows/ci.yml` 裡有安裝，所以 CI 會過、本機沒裝就會失敗。

另外，CLI 的版本必須**和 `Cargo.lock` 裡 `wasm-bindgen` crate 的版本完全一樣**（目前是 `0.2.130`）。版本不一致時，wasm-bindgen 會直接報錯，拒絕產生 binding。

### 解法

```sh
cargo binstall -y wasm-bindgen-cli@0.2.130     # 有 cargo-binstall 的話，直接下載預編好的執行檔
# 或
cargo install wasm-bindgen-cli --version 0.2.130 --locked
wasm-bindgen --version                         # 應該顯示 0.2.130
```

### 預防

- 升級 `wasm-bindgen` crate 時，要同時更新 `.github/workflows/ci.yml` 裡的版本、這份文件，以及本機安裝的 CLI。
- 查目前需要的版本：`grep -A1 '^name = "wasm-bindgen"$' Cargo.lock`

## `pnpm build` 失敗：`failed reading '../../target/wasm32-unknown-unknown/release/sd_bindings_wasm.wasm'`

### 症狀

`cargo build` 很快就顯示 `Finished`，接著 `wasm-bindgen` 找不到檔案：

```
@share-doc/host-wasm:build:     Finished `release` profile [optimized] target(s) in 0.17s
@share-doc/host-wasm:build: error: failed reading '../../target/wasm32-unknown-unknown/release/sd_bindings_wasm.wasm'
@share-doc/host-wasm:build:     No such file or directory (os error 2)
```

### 原因

`packages/host-wasm` 的 build script 把 `.wasm` 的位置**寫死成 repo 內的 `target/`**（`../../target/...`）。

但 cargo 的輸出目錄可以被外部設定改掉，例如使用者全域的 `~/.cargo/config.toml`：

```toml
[build]
target-dir = "/tmp/cargo-target"
```

或是環境變數 `CARGO_TARGET_DIR`。這時 cargo 把 `.wasm` 輸出到別的地方，`wasm-bindgen` 去 `target/` 找就找不到了。`@share-doc/native` 不受影響，因為 `napi build` 會向 cargo 查詢實際的輸出目錄。

### 解法（已處理）

專案的 `.cargo/config.toml` 固定設定 `[build] target-dir = "target"`。cargo 讀設定時，越靠近專案目錄的設定優先，所以會蓋掉 `~/.cargo/config.toml` 的設定，這個 repo 的產物一律輸出到 repo 內的 `target/`。

注意：環境變數 `CARGO_TARGET_DIR` 的優先順序**比設定檔高**。如果你有設定它，在這個專案裡請把它取消（`unset CARGO_TARGET_DIR`）。

查目前實際的輸出目錄：

```sh
cargo metadata --format-version 1 --no-deps | python3 -c "import sys,json;print(json.load(sys.stdin)['target_directory'])"
```

應該顯示 `<repo>/target`。
