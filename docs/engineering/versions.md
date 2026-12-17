# 版本锁定

目标：**同一份代码，在任何机器上装出同样的东西。**

---

## 1. 锁定在四个层次

| 层 | 手段 | 文件 |
|---|---|---|
| Node 自身 | `.nvmrc` + `engines` + `packageManager` | `.nvmrc` `package.json` |
| npm 依赖 | 清单写死 `x.y.z` + `package-lock.json` | `package.json` `apps/ui/package.json` |
| Rust 编译器 | `rust-toolchain.toml` 固定 `1.97.1` | `rust-toolchain.toml` |
| cargo 依赖 | 清单写死 `=x.y.z` + `Cargo.lock` | `src-tauri/Cargo.toml` |

外加 `.npmrc`：

```ini
save-exact=true      # npm install foo → "1.2.3"，不是 "^1.2.3"
engine-strict=true   # Node 版本不符时直接失败，而不是跑到一半报奇怪的错
```

---

## 2. 当前锁定的版本

### 前端运行时

| 包 | 版本 |
|---|---|
| react / react-dom | 19.3.1 |
| react-router-dom | 7.18.7 |
| @tanstack/react-query | 5.108.7 |
| @tauri-apps/api | 2.13.0 |
| @tauri-apps/plugin-notification | 2.8.1 |

### 前端构建

| 包 | 版本 |
|---|---|
| vite | 7.3.8 |
| typescript | 5.9.3 |
| @vitejs/plugin-react | 5.2.0 |
| @types/react | 19.3.3 |
| @types/react-dom | 19.3.0 |
| @tauri-apps/cli | 2.13.0 |

### Rust

| crate | 版本 |
|---|---|
| tauri / tauri-build | 2.13.0 / 2.8.0 |
| tauri-plugin-notification | 2.8.1 |
| axum | 0.8.9 |
| tokio | 1.54.1 |
| tower-http / tower | 0.6.11 / 0.5.3 |
| rusqlite | 0.32.1 |
| serde / serde_json | 1.0.230 / 1.0.157 |
| regex | 1.13.2 |
| rand | 0.8.8 |
| futures | 0.3.34 |

### 工具链

| | 版本 |
|---|---|
| Node | 24.22.1 |
| Rust | 1.97.1（`x86_64-pc-windows-msvc`） |
| npm | 11.19.1 |

---

## 3. 校验脚本

```bash
npm run verify:lock     # 已包含在 npm run check 里
```

它检查 lock 文件管不到的四件事：

```
版本锁定检查
  npm 锁定包  141
  cargo 直接依赖锁定  13
  Rust  1.97.1
  Node  24.22.1

✓ 全部通过：清单精确、与 lock 一致、工具链固定
```

| 检查 | 为什么 |
|---|---|
| 清单里没有 `^` `~` `>=` `*` `latest` | 一个 `^` 就足以让下次安装漂移 |
| 清单版本 == lock 里的解析结果 | 手改版本但没更新 lock，会在 `npm ci` 时才爆 |
| Cargo 直接依赖都用 `=x.y.z` | `"2"` / `"0.8"` 会被 `cargo update` 悄悄抬到新 minor |
| `rust-toolchain.toml` 是精确 `x.y.z` | `stable` 会跟着 rustup 更新漂移 |

---

## 4. 安装要用 `npm ci`，不是 `npm install`

| 命令 | 行为 |
|---|---|
| `npm ci` | **严格按 lock 装**，lock 与清单不一致时直接失败，先删 `node_modules` |
| `npm install` | 允许按清单范围更新 lock |

所以：

```bash
npm ci                          # 复现环境
cargo build --locked            # 拒绝改写 Cargo.lock
```

`--locked` 是关键：cargo 默认会在需要时悄悄改 `Cargo.lock`；`--locked` 让它报错而不是改文件。

---

## 5. 怎么有意升级

锁定不等于永远不升。流程是「一次只动一个，连 lock 一起提交」：

```bash
# 1. 单个包升级
npm install react@19.4.0 --workspace ui     # save-exact 会写成精确版本
npm run verify:lock
npm run typecheck

# 2. Rust 单个 crate
cargo update -p axum --precise 0.8.10       # 只动 axum
# 然后把 Cargo.toml 里的锁定改成 "=0.8.10"
cargo test --locked

# 3. 一起提交：清单 + lock + 版本表
git add package.json package-lock.json apps/ui/package.json src-tauri/Cargo.toml src-tauri/Cargo.lock docs/engineering/versions.md
```

**禁止**：

- `cargo update` 不带 `-p` —— 会重算整棵树
- 手改 `package-lock.json`
- 提交只改了清单没改 lock 的 PR（`verify:lock` 会挡）

---

## 6. CI

```yaml
- run: npm ci
- run: npm run verify:lock
- run: npm run typecheck
- run: cargo test --locked --manifest-path src-tauri/Cargo.toml
```

`npm ci` + `--locked` 两把锁一起上，才能保证 CI 装的东西和你本机一致。

---

## 7. 这个选择的代价（说清楚）

| 代价 | 说明 | 缓解 |
|---|---|---|
| 安全补丁不会自动进 | 锁死 `=2.13.0` 后，`2.13.1` 不会自己来 | 每月跑一次 `npm outdated` / `cargo outdated`，按 §5 升级 |
| `cargo update -p` 容易忘改清单 | 只 update 不改 `=x` 会失败，报错信息不够直白 | `verify:lock` 会指出「锁定 A 但 lock 里是 B」 |
| `rust-toolchain.toml` 触发一次性重编 | 换工具链会让 `target/` 失效 | 只在换编译器时发生 |
| 旧的 `apps/engine` 已移除 | 它是被 Rust 引擎取代的 Node 原型 | 需要时从 commit `28a25ee` 取回 |

最后一条是为了消除 `npm ls` 的 `extraneous` 噪音——一个不在 workspaces 里却有
`package.json` 的目录，会让每次依赖检查都提示不一致。
