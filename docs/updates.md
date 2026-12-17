# 更新检查

分两半：**判断有没有新版本**（已实现、可测）和**装上去**（需要你的签名密钥，未实现）。

---

## 1. 能做的：检查

```bash
curl -X POST localhost:8021/api/config \
     -H 'Content-Type: application/json' \
     -d '{"updateEndpoint":"https://example.com/agentdesk/latest.json"}'

curl localhost:8021/api/update/check
```

```json
{
  "current": "0.3.0",
  "latest": "0.4.0",
  "updateAvailable": true,
  "notes": "修复重启后任务卡在 running 的问题",
  "downloadUrl": "https://…/AgentDesk_0.4.0_x64-setup.exe",
  "endpoint": "https://example.com/agentdesk/latest.json",
  "installSupported": false,
  "installNote": "安装需代码签名私钥 + tauri-plugin-updater，见 docs/updates.md"
}
```

`updateEndpoint` 支持 https 地址（走 curl）和本地路径（直接读文件，便于离线分发和测试）。

清单格式：

```json
{
  "version": "0.4.0",
  "notes": "修复……",
  "url": "https://…/AgentDesk_0.4.0_x64-setup.exe"
}
```

版本比较是**数字比较**，不是字符串：`0.10.0` 比 `0.9.0` 新。有测试守着
（`version_comparison_is_numeric_not_lexical`），这个坑很常见。

---

## 2. 做不了的：安装

`/api/update/check` 固定返回 `"installSupported": false`。这不是没做完，是**故意**的。

原因：Tauri 的 updater 在运行安装包之前会验证签名，签名用的私钥必须由你生成并保管。
没有密钥的情况下，「自动更新」要么是死代码，要么是安全漏洞（跳过签名校验）。
两者我都不做。

### 你补齐需要三步

**① 生成密钥对**

```bash
npx tauri signer generate -w ~/.tauri/agentdesk.key
# 输出：私钥（保密）+ 公钥（写进配置）
```

**② 配置公钥 + 更新源**

```json
// src-tauri/tauri.conf.json
"plugins": {
  "updater": {
    "endpoints": ["https://your-host/latest.json"],
    "pubkey": "<上一步生成的公钥>"
  }
}
```

并在 `Cargo.toml` 加 `tauri-plugin-updater = "=2.x.y"`（记得按 `docs/engineering/versions.md` 锁版本），
`lib.rs` 里 `app.handle().plugin(tauri_plugin_updater::Builder::new().build())`。

**③ 发布流程**

```bash
export TAURI_SIGNING_PRIVATE_KEY="$(cat ~/.tauri/agentdesk.key)"
export TAURI_SIGNING_PRIVATE_KEY_PASSWORD="…"
npm run desktop:build
# 产物里会多一个 *.sig；把 exe + sig + latest.json 传到你的静态托管
```

`latest.json` 里要带 `signature` 字段（sig 文件内容），updater 校验通过才会装。

---

## 3. 为什么先只做检查

| 考虑 | 说明 |
|---|---|
| 密钥是运维决策 | 谁持有私钥，谁就能向所有安装实例推代码。这是信任边界，不该由我代设 |
| 没密钥的自动更新是负资产 | 有了它会让人以为能自动升级，实际每次都失败 |
| 检查本身就有价值 | 「有新版本了」这条信息可以进日志、进 `/status`，也便于你手工升级 |
| 半成品比没有更危险 | 一个能装但校验不严的 updater 是供应链攻击面 |

---

## 4. 手工升级路径（现在就能用）

```bash
# 1. 看有没有新版本
curl localhost:8021/api/update/check | jq '{current,latest,updateAvailable}'

# 2. 升级前打点
curl -X POST localhost:8021/api/schema/backup

# 3. 装新包（currentUser 模式直接覆盖，不动数据目录）
AgentDesk_0.4.0_x64-setup.exe

# 4. 首次启动会自动迁移；起不来就回退
AgentDesk.exe --rollback
AgentDesk.exe --rollback-to <备份目录名>
```

详见 [packaging.md](engineering/packaging.md)。
