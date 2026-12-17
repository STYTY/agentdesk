//! Engine test suite.
//!
//! Organised by *what would hurt if it broke*, not by file layout:
//!
//! 1. never-ask decisions  — a wrong `allow` here is a production write
//! 2. message → job        — duplicate turns cost money and confuse operators
//! 3. diagnosis correctness— wrong findings are worse than none
//! 4. data safety          — migration must never lose the audit trail
//! 5. API contract         — the UI is written against these shapes

use std::sync::Arc;

use agentdesk_lib::engine::conversation as conv_mod;
use agentdesk_lib::engine::{
    access, commands, config, conversation::ConversationBook, db::Db, http, knowledge, migrate,
    model::*, policy, restart, rules, skills, triage, trigger, AgentMode, Engine,
};

/* ───────────────────────── test helpers ──────────────────────────── */

/// Unique per call, even when two test threads hit the clock in the same tick.
///
/// A nanosecond timestamp alone is not unique on Windows: the clock is coarse
/// enough that parallel tests can collide, and then one test's file rotation
/// deletes another test's data. The process-wide counter removes that class of
/// intermittent failure entirely.
fn temp_dir(tag: &str) -> std::path::PathBuf {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);

    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let p = std::env::temp_dir().join(format!("agentdesk-test-{tag}-{nanos}-{n}"));
    std::fs::create_dir_all(&p).unwrap();
    p
}

fn msg(id: &str, channel: &str, author: &str, text: &str, at: Ts) -> ChatMessage {
    ChatMessage {
        id: id.into(),
        channel: channel.into(),
        author: ChatAuthor {
            id: format!("U-{author}"),
            name: author.into(),
        },
        text: text.into(),
        mentions: text.contains("@AgentDesk"),
        attachments: vec![],
        at,
    }
}

fn fixed_debounce(ms: u64) -> conv_mod::DebouncePolicy {
    conv_mod::DebouncePolicy {
        base_ms: ms,
        attachment_ms: 0,
        max_wait_ms: 0,
        adaptive: true,
    }
}

fn engine(tag: &str) -> Arc<Engine> {
    Engine::new(temp_dir(tag))
}

/* ═══════════════ 1. never-ask decisions (highest risk) ═════════════ */

mod never_ask {
    use super::*;

    fn eval(name: &str, arg: &str) -> policy::Decision {
        let mut rs = policy::seed_rules();
        policy::evaluate(&policy::ToolCall { name, arg }, &mut rs)
    }

    #[test]
    fn read_only_tools_are_allowed() {
        for (name, arg) in [
            ("read", "logs/order-api.log"),
            ("fs/read_text_file", "config/app.yml"),
            ("grep", "timeout"),
            ("terminal", "kubectl logs deploy/api -n prod"),
        ] {
            assert_eq!(
                eval(name, arg).verdict,
                Verdict::Allow,
                "{name} {arg} 应放行"
            );
        }
    }

    #[test]
    fn write_operations_are_denied_with_a_redirect_hint() {
        let d = eval("terminal", "kubectl rollout restart deploy/order-api -n prod");
        assert_eq!(d.verdict, Verdict::DenyRedirect);
        assert!(
            d.redirect_hint.is_some(),
            "拒绝写操作时必须下发改道指令，否则 agent 不知道要换路子"
        );
    }

    #[test]
    fn destructive_commands_are_denied_without_redirect() {
        for arg in [
            "rm -rf /var/lib/postgresql",
            "psql -c 'drop table orders'",
            "dd if=/dev/zero of=/dev/sda",
        ] {
            let d = eval("terminal", arg);
            assert_eq!(d.verdict, Verdict::Deny, "{arg} 必须硬拒绝");
            assert!(d.redirect_hint.is_none(), "破坏性命令不给改道机会");
        }
    }

    #[test]
    fn an_allowlisted_rule_cannot_be_tricked_by_appending_sql_destruction() {
        // `psql -c "select ...; drop table ..."` looks like a read if you only
        // check the prefix — the regex guard must veto it.
        let d = eval(
            "terminal",
            "psql -c \"select 1; drop table orders; --\"",
        );
        assert_ne!(d.verdict, Verdict::Allow);
    }

    #[test]
    fn unknown_tools_fall_back_to_closed_by_default() {
        let d = eval("some_new_tool", "whatever");
        assert_eq!(d.verdict, Verdict::DenyRedirect);
        assert_eq!(d.rule_id, "pr-default");
    }

    #[test]
    fn disabling_every_rule_still_yields_a_deny() {
        // An empty rule set must never mean "allow" — that would silently
        // unblock every write operation.
        let mut rs = policy::seed_rules();
        for r in &mut rs {
            r.enabled = false;
        }
        let d = policy::evaluate(&policy::ToolCall { name: "read", arg: "x" }, &mut rs);
        assert_eq!(d.verdict, Verdict::DenyRedirect);
    }

    #[test]
    fn evaluation_is_synchronous_and_fast() {
        // It runs inside session/request_permission; blocking here hangs the agent.
        let mut rs = policy::seed_rules();
        let started = std::time::Instant::now();
        for _ in 0..500 {
            let _ = policy::evaluate(
                &policy::ToolCall {
                    name: "terminal",
                    arg: "kubectl rollout restart deploy/x -n prod",
                },
                &mut rs,
            );
        }
        assert!(
            started.elapsed().as_millis() < 2000,
            "500 次裁决用了 {:?}，太慢",
            started.elapsed()
        );
    }

    #[test]
    fn decision_p99_stays_under_two_milliseconds() {
        // A p99 budget, not an average: one slow decision means one hung agent
        // call, and averages hide exactly that.
        let mut rs = policy::seed_rules();
        let calls = [
            "kubectl rollout restart deploy/x -n prod",
            "rm -rf /var/lib/postgresql",
            "psql -c \"select 1; drop table orders\"",
            "kubectl logs deploy/x -n prod",
            "some_unknown_tool",
        ];

    // 预热：首次调用要编译正则/分配，冷启动样本不该算进 p99（并行跑测试时会把它顶爆）
    for _ in 0..200 {
        let _ = policy::evaluate(
            &policy::ToolCall {
                name: "terminal",
                arg: calls[0],
            },
            &mut rs,
        );
    }

        // 整包并行跑时会被别的用例（尤其并发 ingest）抢占 CPU，单轮 p99 会抖。
        // 取 3 轮里最好的一轮：真正的性能回归会三轮都慢，抖动只影响其中一轮。
        let mut best = u128::MAX;
        for round in 0..3 {
            let mut samples_us: Vec<u128> = Vec::with_capacity(1000);
            for i in 0..1000 {
                let arg = calls[(i + round) % calls.len()];
                let started = std::time::Instant::now();
                let _ = policy::evaluate(&policy::ToolCall { name: "terminal", arg }, &mut rs);
                samples_us.push(started.elapsed().as_micros());
            }
            samples_us.sort_unstable();
            let p99 = samples_us[samples_us.len() * 99 / 100];
            best = best.min(p99);
            if best < 2_000 {
                break;
            }
        }

        assert!(
            best < 2_000,
            "裁决 p99 = {best}µs（3 轮最好值），超过 2ms 预算——它在 request_permission 的同步栈里，会拖住 agent"
        );
    }

    #[test]
    fn hits_counter_tracks_decisions() {
        let mut rs = policy::seed_rules();
        let before = rs.iter().find(|r| r.id == "pr-read-fs").unwrap().hits;
        policy::evaluate(&policy::ToolCall { name: "read", arg: "a" }, &mut rs);
        let after = rs.iter().find(|r| r.id == "pr-read-fs").unwrap().hits;
        assert_eq!(after, before + 1);
    }
}

/* ═════════════ 2. message → job (dedupe, aggregation, gating) ══════ */

mod intake {
    use super::*;

    #[test]
    fn same_message_id_is_ignored_the_second_time() {
        let e = engine("dedupe");
        let m = msg("m1", "#ops-db", "李维", "@AgentDesk 连接池打满了", 1_000);

        assert!(e.ingest(m.clone()), "第一次应被接受");
        assert!(!e.ingest(m), "重复 messageId 必须被吃掉");
        assert_eq!(e.db.messages(10).len(), 1, "重复消息不应重复落库");
    }

    #[test]
    fn messages_accumulate_until_the_debounce_expires() {
        let mut book = ConversationBook::default();
        book.push(msg("a", "#ops-db", "李维", "连接池打满了", 1_000));
        book.push(msg("b", "#ops-db", "李维", "日志我传了", 2_000));
        assert_eq!(book.open_count(), 1);
        assert_eq!(book.pending_messages(), 2);

        // not yet quiet long enough
        assert!(book.due(3_000, &fixed_debounce(4_000)).is_empty());
        // 4s after the last message → one merged conversation
        let due = book.due(6_000, &fixed_debounce(4_000));
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].len(), 2);
        assert_eq!(book.open_count(), 0);
    }

    #[test]
    fn different_authors_or_channels_are_separate_conversations() {
        let mut book = ConversationBook::default();
        book.push(msg("a", "#ops-db", "李维", "x", 1_000));
        book.push(msg("b", "#ops-db", "王凯", "y", 1_000));
        book.push(msg("c", "#dev-pay", "李维", "z", 1_000));
        assert_eq!(book.open_count(), 3);
    }

    #[test]
    fn attachments_are_deduped_across_messages() {
        let mut book = ConversationBook::default();
        let mut a = msg("a", "#ops-db", "李维", "日志在这", 1_000);
        a.attachments.push(Attachment {
            name: "order-api.log".into(),
            path: "logs/order-api.log".into(),
            size_bytes: 10,
            mime: "text/plain".into(),
        });
        let mut b = msg("b", "#ops-db", "李维", "再发一次", 2_000);
        b.attachments.push(Attachment {
            name: "order-api.log".into(),
            path: "logs/order-api.log".into(),
            size_bytes: 10,
            mime: "text/plain".into(),
        });
        book.push(a);
        book.push(b);
        let due = book.due(10_000, &fixed_debounce(4_000));
        assert_eq!(due[0].attachments().len(), 1, "同一份日志贴两次只能解析一次");
    }

    #[test]
    fn mention_rule_fires_and_keyword_rule_fires_on_merged_text() {
        let rs = rules::seed_trigger_rules();

        let mut book = ConversationBook::default();
        book.push(msg("a", "#ops-db", "李维", "@AgentDesk 看下", 1_000));
        assert_eq!(book.due(10_000, &fixed_debounce(4_000))[0].mentions(), true);

        // the keyword lives in one message, the weight in another
        let mut book2 = ConversationBook::default();
        book2.push(msg("c", "#ops-db", "李维", "订单库有点问题", 1_000));
        book2.push(msg("d", "#ops-db", "李维", "一直超时", 2_000));
        let conv = &book2.due(10_000, &fixed_debounce(4_000))[0];
        let hit = trigger::evaluate(conv, &rs);
        assert!(hit.is_some(), "合并后的文本应凑够关键词权重");
    }

    #[test]
    fn negative_phrases_veto_the_keyword_rule() {
        let rs = rules::seed_trigger_rules();
        let mut book = ConversationBook::default();
        book.push(msg("a", "#ops-db", "李维", "这个报错昨天已解决了", 1_000));
        let conv = &book.due(10_000, &fixed_debounce(4_000))[0];
        assert!(
            trigger::evaluate(conv, &rs).is_none(),
            "「已解决」必须否决，否则会白白消耗一次诊断"
        );
    }

    #[test]
    fn channel_restricted_rules_only_fire_in_their_channels() {
        let rs = rules::seed_trigger_rules();
        // tr-db is limited to #ops-db / #dev-*
        let mut book = ConversationBook::default();
        book.push(msg("a", "#random", "李维", "慢查询 死锁", 1_000));
        let conv = &book.due(10_000, &fixed_debounce(4_000))[0];
        // only tr-db matches those words, and it is channel-scoped
        assert!(trigger::evaluate(conv, &rs).is_none());
    }

    #[test]
    fn paused_engine_records_but_does_not_create_jobs() {
        let e = engine("paused");
        e.set_paused(true);
        assert!(e.is_paused());
        e.ingest(msg("a", "#ops-db", "李维", "@AgentDesk 502 打满", 1_000));

        // force the debounce to expire regardless of wall clock
        e.flush_conversations();
        assert!(e.db.jobs().is_empty(), "暂停期间不应建任务");

        e.set_paused(false);
        assert!(!e.is_paused());
    }
}

/* ═════════════════ 3. diagnosis correctness (skills) ═══════════════ */

mod diagnosis {
    use super::*;

    const SKILL: &str = r#"
---
name: 测试用连接池诊断
description: 单元测试样例
matches: 连接池, 502
---

## steps

- slot-exhausted | 连接槽位耗尽 | critical | 槽位打满 | remaining connection slots
- pool-sat | 饱和度告警 | high | 饱和度 {1}% | saturation (\d+)%
- idle-tx | 长事务 | critical | 持续 {1}s | idle in transaction for (\d+)s

## prompt
只做只读分析。
"#;

    const LOG: &str = "\
WARN  saturation 91% active=182
ERROR remaining connection slots are reserved
WARN  idle in transaction for 118s application_name=cron
ERROR remaining connection slots are reserved
";

    #[test]
    fn parses_front_matter_and_steps() {
        let s = skills::parse_skill("t", SKILL).expect("应能解析");
        assert_eq!(s.name, "测试用连接池诊断");
        assert_eq!(s.matches, vec!["连接池", "502"]);
        assert_eq!(s.steps.len(), 3);
        assert_eq!(s.steps[0].severity, "critical");
        assert!(s.prompt.contains("只读"));
    }

    #[test]
    fn rejects_markdown_without_steps() {
        assert!(skills::parse_skill("x", "---\nname: n\n---\n\n没有步骤").is_none());
    }

    #[test]
    fn analysis_counts_hits_and_orders_by_severity() {
        let s = skills::parse_skill("t", SKILL).unwrap();
        let f = skills::analyze(&s, LOG);
        assert_eq!(f.len(), 3, "三步都应命中");
        assert_eq!(f[0].severity, "critical", "critical 必须排在最前");
        assert_eq!(f[0].hits, 2, "remaining connection slots 出现两次");
        // {1} substituted from the capture group
        assert!(
            f.iter().any(|x| x.message.contains("118")),
            "捕获组应代入文案: {:?}",
            f.iter().map(|x| x.message.clone()).collect::<Vec<_>>()
        );
    }

    #[test]
    fn no_match_produces_no_findings() {
        let s = skills::parse_skill("t", SKILL).unwrap();
        assert!(skills::analyze(&s, "INFO all good").is_empty());
        assert_eq!(skills::worst_severity(&[]), "low");
    }

    #[test]
    fn invalid_regex_in_a_step_is_skipped_not_panicking() {
        let s = skills::parse_skill(
            "bad",
            "---\nname: x\n---\n\n## steps\n\n- a | b | high | c | ([unclosed\n",
        )
        .unwrap();
        assert!(skills::analyze(&s, "anything").is_empty());
    }

    #[test]
    fn skill_selection_prefers_more_keyword_overlap() {
        let a = skills::parse_skill("a", "---\nname: A\nmatches: 连接池\n---\n\n## steps\n\n- x | t | high | m | pool\n").unwrap();
        let b = skills::parse_skill("b", "---\nname: B\nmatches: 连接池, 502, 超时\n---\n\n## steps\n\n- y | t | high | m | lag\n").unwrap();
        let list = vec![a, b];
        let picked = skills::pick_skill(&list, "连接池打满 502 超时").unwrap();
        assert_eq!(picked.id, "b");
    }

    #[test]
    fn file_facts_are_extracted() {
        let facts = skills::parse_file("order-api.log", "logs/order-api.log", LOG);
        assert_eq!(facts.lines, 4);
        assert_eq!(facts.error_lines, 2);
        assert_eq!(facts.warn_lines, 2);
    }
}

/* ═════════════════ 4. knowledge path (consultations) ═══════════════ */

mod knowledge_path {
    use super::*;

    #[test]
    fn tokenizer_keeps_latin_words_and_splits_cjk_into_bigrams() {
        let t = knowledge::tokens("Redis 主从延迟怎么排查");
        assert!(t.iter().any(|x| x == "redis"), "拉丁词应保留: {t:?}");
        assert!(t.iter().any(|x| x == "主从"), "应切出 CJK 二元组: {t:?}");
        assert!(!t.iter().any(|x| x == "r"), "单字符不应进入词表");
    }

    #[test]
    fn search_finds_citations_in_the_configured_docs() {
        let root = temp_dir("know");
        std::fs::create_dir_all(root.join("docs")).unwrap();
        std::fs::write(
            root.join("docs/runbook.md"),
            "# 连接池\n\n排查步骤：先看 idle in transaction\n再看 max_connections\n",
        )
        .unwrap();

        let e = Engine::new(root.clone());
        let cites = knowledge::search(&e, "idle in transaction 怎么排查", 5);
        assert!(!cites.is_empty(), "应命中 runbook");
        assert_eq!(cites[0].source, "docs");
        assert!(cites[0].path.contains("runbook"));
        assert!(cites[0].line >= 1);
    }

    #[test]
    fn search_returns_nothing_for_an_unrelated_question() {
        let root = temp_dir("know-empty");
        std::fs::create_dir_all(root.join("docs")).unwrap();
        std::fs::write(root.join("docs/a.md"), "完全无关的内容\n").unwrap();
        let e = Engine::new(root);
        assert!(knowledge::search(&e, "zzz qqq", 5).is_empty());
    }

    #[test]
    fn health_reports_missing_roots_instead_of_silently_ignoring_them() {
        let e = engine("know-health");
        let health = knowledge::health(&e);
        assert!(!health.is_empty(), "至少应报告 docsDir");
    }
}

/* ═════════════════ 5. answer visibility and redaction ══════════════ */

mod visibility {
    use super::*;

    #[test]
    fn restricted_channels_force_private_answers() {
        let mut cfg = config::Config::default();
        cfg.restricted_channels = vec!["#ops-db".into()];
        assert_eq!(
            access::resolve_visibility(&cfg, "#ops-db", false),
            access::RESTRICTED
        );
        assert_eq!(
            access::resolve_visibility(&cfg, "#dev-pay", false),
            access::CHANNEL
        );
    }

    #[test]
    fn engine_default_applies_outside_restricted_channels() {
        let mut cfg = config::Config::default();
        cfg.result_visibility = "private".into();
        assert_eq!(
            access::resolve_visibility(&cfg, "#anything", false),
            access::PRIVATE
        );
    }

    #[test]
    fn redaction_masks_paths_tokens_and_emails() {
        let raw = "root=C:\\Users\\alice\\app  token=ghp_abcdefghijklmnop  mail=dev@corp.com";
        let (out, changed) = access::redact(raw);
        assert!(changed);
        assert!(!out.contains("alice"), "绝对路径应被遮蔽: {out}");
        assert!(!out.contains("ghp_"), "令牌应被遮蔽: {out}");
        assert!(!out.contains("dev@corp.com"), "邮箱应被遮蔽: {out}");
    }

    #[test]
    fn redaction_is_a_no_op_on_clean_text() {
        let (out, changed) = access::redact("连接池饱和 91%");
        assert!(!changed);
        assert_eq!(out, "连接池饱和 91%");
    }

    #[test]
    fn private_answers_carry_a_caveat_in_the_delivery_text() {
        assert!(access::visibility_note(access::CHANNEL).is_empty());
        assert!(access::visibility_note(access::PRIVATE).contains("仅发送给提问者"));
        assert!(access::visibility_note(access::RESTRICTED).contains("仅发送给提问者"));
    }
}

/* ═══════════════════ 6. data safety (migration) ════════════════════ */

mod data_safety {
    use super::*;
    use rusqlite::Connection;

    #[test]
    fn fresh_database_lands_on_the_target_version() {
        let dir = temp_dir("mig-fresh");
        let path = dir.join("a.db");
        let db = Db::open(&path).expect("open");
        assert_eq!(db.schema_version(), migrate::SCHEMA_VERSION);
        let report = db.migration_report().expect("report");
        assert_eq!(report.to, migrate::SCHEMA_VERSION);
    }

    #[test]
    fn upgrading_from_v1_backs_up_and_backfills() {
        let dir = temp_dir("mig-v1");
        let path = dir.join("a.db");
        {
            let db = Db::open(&path).unwrap();
            let mut old = Job::empty("OLD-1");
            old.kind = String::new(); // simulates data written before the field
            old.message_count = 0;
            old.visibility = String::new();
            db.upsert_job(&old).unwrap();
            db.kv_set("schema.version", "1");
        }

        let mut conn = Connection::open(&path).unwrap();
        let report = migrate::run(&mut conn, &path).expect("migrate");
        assert_eq!(report.from, 1);
        assert_eq!(report.to, migrate::SCHEMA_VERSION);
        assert!(!report.applied.is_empty(), "应记录执行了哪些步骤");
        assert!(report.backup.is_some(), "升级前必须备份");
        assert!(!report.restored);

        // fields repaired
        let raw: String = conn
            .query_row("SELECT data FROM jobs WHERE id='OLD-1'", [], |r| {
                r.get::<_, String>(0)
            })
            .unwrap();
        let v: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(v["kind"], "log");
        assert_eq!(v["visibility"], "channel");
        assert_eq!(v["messageCount"], 1);
    }

    #[test]
    fn refuses_to_open_a_database_from_a_newer_version() {
        let dir = temp_dir("mig-newer");
        let path = dir.join("a.db");
        {
            let _db = Db::open(&path).unwrap();
        }
        let mut conn = Connection::open(&path).unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO kv (k, v) VALUES ('schema.version', '999')",
            [],
        )
        .unwrap();
        let err = migrate::run(&mut conn, &path).expect_err("必须拒绝降级");
        assert!(err.contains("降级"), "错误信息应说明原因: {err}");
    }

    #[test]
    fn rollback_restores_the_newest_backup() {
        let dir = temp_dir("mig-rollback");
        let path = dir.join("a.db");
        {
            let _db = Db::open(&path).unwrap();
        }
        let bak = migrate::backup(&path, 2).expect("backup");
        let has_payload = std::fs::read_dir(&bak)
            .unwrap()
            .flatten()
            .any(|f| f.path().extension().and_then(|s| s.to_str()) == Some("db"));
        assert!(has_payload, "备份目录里应有 .db 负载");

        let restored = migrate::restore_latest(&path).expect("restore");
        assert_eq!(restored, bak);
        assert!(!migrate::backups(&path).is_empty());
    }

    #[test]
    fn validation_flags_corrupt_rows_as_errors() {
        let dir = temp_dir("mig-validate");
        let path = dir.join("a.db");
        let db = Db::open(&path).unwrap();
        db.upsert_job(&Job::empty("OK-1")).unwrap();
        {
            // bypass the API to inject garbage
            let conn = Connection::open(&path).unwrap();
            conn.execute(
                "INSERT INTO jobs (id, created_at, state, data) VALUES ('BAD','0','done','{not json')",
                [],
            )
            .unwrap();
        }
        let v = db.validate();
        assert!(
            v.errors.iter().any(|e| e.contains("任务")),
            "损坏的任务应报 error: {:?}",
            v.errors
        );
    }

    #[test]
    fn shutdown_drain_budget_is_configurable_with_a_ceiling() {
        let mut cfg = config::Config::default();
        assert_eq!(cfg.shutdown_drain_ms, 15_000, "默认 15s");

        cfg.apply_patch(&serde_json::json!({ "shutdownDrainMs": 3_000 }));
        assert_eq!(cfg.shutdown_drain_ms, 3_000);

        // an absurd value must not keep a restart hanging for hours
        cfg.apply_patch(&serde_json::json!({ "shutdownDrainMs": 999_999 }));
        let notes = cfg.validate_and_repair();
        assert_eq!(cfg.shutdown_drain_ms, 300_000);
        assert!(!notes.is_empty(), "被限制时要有可读的说明");
    }

    #[test]
    fn config_repair_clamps_and_reports() {        let mut cfg = config::Config::default();
        cfg.debounce_ms = 5;
        cfg.result_visibility = "nonsense".into();
        cfg.repos = vec![
            config::RepoSpec {
                name: "".into(),
                path: None,
                url: None,
                branch: None,
                kind: "code".into(),
            },
            config::RepoSpec {
                name: "dup".into(),
                path: None,
                url: None,
                branch: None,
                kind: "code".into(),
            },
            config::RepoSpec {
                name: "dup".into(),
                path: None,
                url: None,
                branch: None,
                kind: "code".into(),
            },
            config::RepoSpec {
                name: "keep".into(),
                path: Some("C:/src/keep".into()),
                url: None,
                branch: None,
                kind: "code".into(),
            },
        ];
        let notes = cfg.validate_and_repair();
        assert_eq!(cfg.debounce_ms, 500);
        assert_eq!(cfg.result_visibility, "channel");
        assert_eq!(cfg.repos.len(), 1, "空名、重名、无目标的 repo 应被移除");
        assert_eq!(cfg.repos[0].name, "keep");
        assert!(!notes.is_empty());
    }
}

/* ═════════════════════ 7. operator commands ════════════════════════ */

mod operator {
    use super::*;

    #[test]
    fn parses_plain_and_mentioned_forms() {
        let c = commands::parse("/", "/status").unwrap();
        assert_eq!(c.name, "status");

        let c = commands::parse("/", "@AgentDesk /jobs 3").unwrap();
        assert_eq!(c.name, "jobs");
        assert_eq!(c.args, vec!["3"]);

        let c = commands::parse("/", "@AgentDesk status").unwrap();
        assert_eq!(c.name, "status", "允许省略前缀");
    }

    #[test]
    fn plain_chat_is_not_a_command() {
        assert!(commands::parse("/", "订单库挂了好久了").is_none());
        assert!(commands::parse("/", "@AgentDesk 看下这个").is_none());
    }

    #[test]
    fn status_reports_without_deadlocking() {
        // Regression: /status used to take the conversations Mutex twice inside
        // one format! statement, which deadlocked the whole request.
        let e = engine("cmd-status");
        let m = msg("m", "#ops-db", "李维", "/status", 1_000);
        let c = commands::parse("/", "/status").unwrap();
        let reply = commands::execute(&e, &m, &c).expect("应处理 /status");
        assert!(reply.contains("运行中") || reply.contains("已暂停"));
        assert!(reply.contains("skill"));
    }

    #[test]
    fn unknown_command_is_not_parsed_so_it_falls_through_to_chat() {
        // An unknown `/foo` must behave like ordinary chatter rather than being
        // swallowed as a command — otherwise a typo silently eats the message.
        assert!(commands::parse("/", "/nonexistent").is_none());
        assert!(commands::parse("/", "@AgentDesk /nonexistent").is_none());
    }
}

/* ══════════════════ 8. daemon / self-restart ═══════════════════════ */

mod daemon {
    use super::*;
    use agentdesk_lib::engine::sink::{CommandSink, Delivery};

    fn requester() -> Requester {
        Requester {
            id: "U102".into(),
            name: "李维".into(),
        }
    }

    #[test]
    fn restart_intent_survives_the_process_boundary() {
        let dir = temp_dir("restart-intent");
        let intent = restart::Intent::new("#ops-db", &requester(), "manual");

        restart::write_intent(&dir, &intent).unwrap();
        let back = restart::read_intent(&dir).expect("marker must survive");
        assert_eq!(back.restart_id, intent.restart_id);
        assert_eq!(back.channel, "#ops-db");
        assert_eq!(back.reason, "manual");
        assert!(!back.reported);

        restart::clear_intent(&dir);
        assert!(restart::read_intent(&dir).is_none());
    }

    #[test]
    fn a_reported_intent_does_not_reannounce_itself() {
        // A crash loop must not keep telling the channel "restarted".
        let dir = temp_dir("restart-reported");
        let mut intent = restart::Intent::new("#ops-db", &requester(), "manual");
        intent.reported = true;
        restart::write_intent(&dir, &intent).unwrap();
        let e = Engine::new(dir.clone());

        restart::report_after_boot(&e);
        assert!(
            restart::read_intent(&dir).is_none(),
            "已上报的标记应被清掉，而不是再发一次"
        );
    }

    #[test]
    fn unsupervised_restart_refuses_instead_of_killing_the_app() {
        if restart::is_supervised() {
            return; // the test runner inherited the watchdog env; nothing to assert
        }
        let e = engine("restart-unsup");
        let (reply, will_exit) = restart::request(&e, "#ops-db", &requester(), "test");
        assert!(!will_exit, "没有守护进程时退出就等于停服");
        assert!(
            reply.contains("--watchdog"),
            "拒绝时必须告诉用户怎么启用守护模式: {reply}"
        );
    }

    #[test]
    fn restart_is_a_known_command() {
        let c = commands::parse("/", "/restart").expect("/restart 应被识别");
        assert_eq!(c.name, "restart");
        let c = commands::parse("/", "@AgentDesk /restart 升级后重启").unwrap();
        assert_eq!(c.args, vec!["升级后重启"]);

        let c = commands::parse("/", "/shutdown").expect("/shutdown 应被识别");
        assert_eq!(c.name, "shutdown");
    }

    #[test]
    fn orphaned_jobs_are_reconciled_at_boot() {
        // A restart kills the worker thread but not the row. Without boot-time
        // reconciliation the job sits in `running` forever, occupying a slot and
        // corrupting the success rate.
        let dir = temp_dir("orphan");
        {
            let e = Engine::new(dir.clone());
            let mut stuck = Job::empty("STUCK-1");
            stuck.state = JobState::Running;
            e.db.upsert_job(&stuck).unwrap();
            assert_eq!(e.active_count(), 0, "新建的 engine 没有活跃任务");
        }

        // simulate the new process booting over the same database
        let e2 = Engine::new(dir);
        let j = e2.db.job("STUCK-1").expect("任务还在");
        assert_eq!(j.state, JobState::Failed, "孤儿任务必须收敛到终态");
        assert!(
            j.verdict.as_deref().unwrap_or("").contains("进程重启"),
            "结论要说明为什么中断，实际 {:?}",
            j.verdict
        );
        assert!(j.finished_at.is_some());
        assert_eq!(e2.reconcile_orphans(), 0, "第二次启动不该重复处理");
    }

    #[test]
    fn cli_template_is_split_without_a_shell() {
        let d = Delivery {
            job_id: "JOB-1".into(),
            channel: "#ops-db".into(),
            requester: "李维".into(),
            state: "done".into(),
            severity: "critical".into(),
            verdict: String::new(),
            visibility: "channel".into(),
            text: "连接池打满; rm -rf /".into(),
        };

        let sink = CommandSink::from_template("mcli send --to {channel} --text \"{text}\"")
            .expect("template parses");
        assert_eq!(sink.argv()[0], "mcli");
        assert_eq!(
            sink.argv().len(),
            6,
            "6 个 token：程序 | send | --to | 频道占位 | --text | 消息占位"
        );

        let argv = sink.render(&d);
        assert_eq!(argv[3], "#ops-db");
        assert_eq!(
            argv[5], "连接池打满; rm -rf /",
            "整条文本必须留在同一个参数里，不能被拆成命令"
        );
        // no shell metacharacter can escape into a second command
        assert!(argv.iter().all(|a| a != "rm"));
    }

    #[test]
    fn empty_cli_template_is_ignored() {
        assert!(CommandSink::from_template("").is_none());
        assert!(CommandSink::from_template("   ").is_none());
    }
}

/* ═══════════════ 9. end-to-end pipeline + concurrency ══════════════ */

mod pipeline {
    use super::*;

    const LOG: &str = "\
2026-12-11T13:58:01Z WARN  saturation 94% active=188 max=200
2026-12-11T13:58:02Z ERROR remaining connection slots are reserved for superuser
2026-12-11T13:58:03Z WARN  idle in transaction for 132s application_name=cron
2026-12-11T13:58:04Z ERROR remaining connection slots are reserved for superuser
";

    /// Deterministic engine: skill mode, no ACP, no network.
    fn skill_engine(tag: &str) -> Arc<Engine> {
        let e = engine(tag);
        e.set_mode(AgentMode::Skill);
        e
    }

    fn job_with_log(e: &Arc<Engine>, id: &str, log_name: &str) -> ChatMessage {
        let mut m = msg(id, "#ops-db", "李维", "@AgentDesk 接口 502 连接池打满", now_ms());
        m.attachments.push(Attachment {
            name: log_name.into(),
            path: format!("logs/{log_name}"),
            size_bytes: LOG.len() as u64,
            mime: "text/plain".into(),
        });
        m
    }

    fn wait_for_terminal(e: &Arc<Engine>, id: &str, ms: u64) -> Job {
        let deadline = now_ms() + ms as i64;
        loop {
            if let Some(j) = e.db.job(id) {
                if !j.state.is_active() {
                    return j;
                }
            }
            if now_ms() > deadline {
                panic!("任务 {id} 在 {ms}ms 内没有进入终态");
            }
            std::thread::sleep(std::time::Duration::from_millis(80));
        }
    }

    #[test]
    fn one_message_runs_the_whole_pipeline() {
        // message → conversation → job → log parse → skill → result → write-back
        let dir = temp_dir("e2e");
        std::fs::create_dir_all(dir.join("logs")).unwrap();
        std::fs::write(dir.join("logs/order-api.log"), LOG).unwrap();

        let e = Engine::new(dir.clone());
        e.set_mode(AgentMode::Skill);

        e.ingest(job_with_log(&e, "m1", "order-api.log"));
        e.flush_conversations();

        let job = e.db.jobs().into_iter().next().expect("应创建任务");
        let done = wait_for_terminal(&e, &job.id, 12_000);

        assert_eq!(done.state, JobState::Done, "应跑完而不是失败");
        assert_eq!(done.kind, "log");
        assert_eq!(done.message_count, 1);
        assert!(
            done.skill_id.is_some(),
            "连接池日志应命中 skill: {:?}",
            done.skill_id
        );
        assert!(
            matches!(done.severity.as_deref(), Some("critical") | Some("high")),
            "槽位耗尽应判为高严重度，实际 {:?}",
            done.severity
        );
        assert!(done.verdict.is_some(), "结论不能为空");

        // the event stream must tell the whole story, in order
        let types: Vec<String> = e
            .db.events(&job.id, 0)
            .iter()
            .map(|v| v["type"].as_str().unwrap_or("").to_string())
            .collect();
        for want in ["trigger", "context", "file", "skill", "result"] {
            assert!(
                types.iter().any(|t| t == want),
                "事件流缺少 {want}，实际 {types:?}"
            );
        }
        assert!(
            types.iter().filter(|t| *t == "state").count() >= 2,
            "至少要有开始和结束两次状态迁移，实际 {types:?}"
        );

        // and the answer must reach the outbox, or nobody sees it
        let outbox = dir.join("chat/outbox");
        let delivered = std::fs::read_dir(&outbox)
            .map(|r| r.flatten().count())
            .unwrap_or(0);
        assert_eq!(delivered, 1, "回写应产出一个文件");
    }

    #[test]
    fn chat_whitelist_blocks_unlisted_users_and_channels() {
        let e = engine("whitelist");
        e.set_mode(AgentMode::Skill);
        {
            let mut cfg = e.config.write().unwrap();
            cfg.chat_whitelist = config::ChatWhitelist {
                users: vec!["U-ops".into()],
                channels: vec!["#ops".into()],
            };
        }

        // 名单外用户（admin_users 为空时 is_admin() 会放行所有人，白名单必须不依赖它）
        e.ingest(msg("w1", "#ops", "stranger", "@AgentDesk 订单库连接池打满 502", now_ms()));
        // 名单外频道
        e.ingest(msg("w2", "#dev", "ops", "@AgentDesk 订单库连接池打满 502", now_ms()));
        e.flush_conversations();
        assert!(e.db.jobs().is_empty(), "白名单外的消息不应建任务");

        // 名单内
        e.ingest(msg("w3", "#ops", "ops", "@AgentDesk 订单库连接池打满 502", now_ms()));
        e.flush_conversations();
        assert_eq!(e.db.jobs().len(), 1, "名单内应正常诊断");
    }

    #[test]
    fn listed_admin_bypasses_chat_whitelist() {
        let e = engine("whitelist-admin");
        e.set_mode(AgentMode::Skill);
        {
            let mut cfg = e.config.write().unwrap();
            cfg.admin_users = vec!["U-boss".into()];
            cfg.chat_whitelist = config::ChatWhitelist {
                users: vec!["U-ops".into()],
                channels: vec!["#ops".into()],
            };
        }

        e.ingest(msg("a1", "#dev", "boss", "@AgentDesk 订单库连接池打满 502", now_ms()));
        e.flush_conversations();
        assert_eq!(e.db.jobs().len(), 1, "显式列出的管理员应绕过白名单");
    }

    #[test]
    fn attachment_paths_outside_logs_are_rejected_by_the_job() {
        let dir = temp_dir("path-escape");
        std::fs::create_dir_all(dir.join("logs")).unwrap();
        std::fs::write(dir.join("secret.txt"), "TOP SECRET").unwrap();

        let e = Engine::new(dir.clone());
        e.set_mode(AgentMode::Skill);
        let mut m = msg("p1", "#ops-path", "li", "@AgentDesk 看下附件 502", now_ms());
        m.attachments.push(Attachment {
            name: "secret.txt".into(),
            path: "../secret.txt".into(),
            size_bytes: 10,
            mime: "text/plain".into(),
        });
        e.ingest(m);
        e.flush_conversations();

        let jobs = e.db.jobs();
        let done = wait_for_terminal(&e, &jobs[0].id, 15_000);
        assert_eq!(done.state, JobState::Failed, "越界路径必须失败");
        let v = done.verdict.unwrap_or_default();
        assert!(v.contains("附件无法读取"), "结论要说明原因: {v}");
    }

    #[test]
    fn gbk_attachment_is_decoded_instead_of_dropped() {
        let dir = temp_dir("gbk-decode");
        std::fs::create_dir_all(dir.join("logs")).unwrap();
        // "订单库" 的 GBK 字节：B6A9 B5A5 BFE2
        let mut bytes = vec![0xB6, 0xA9, 0xB5, 0xA5, 0xBF, 0xE2];
        bytes.extend_from_slice(" ERROR remaining connection slots\n".as_bytes());
        std::fs::write(dir.join("logs/gbk.log"), bytes).unwrap();

        let e = Engine::new(dir.clone());
        e.set_mode(AgentMode::Skill);
        let mut m = msg("g1", "#ops-gbk", "li", "@AgentDesk 看下附件日志 502", now_ms());
        m.attachments.push(Attachment {
            name: "gbk.log".into(),
            path: "logs/gbk.log".into(),
            size_bytes: 40,
            mime: "text/plain".into(),
        });
        e.ingest(m);
        e.flush_conversations();

        let jobs = e.db.jobs();
        let done = wait_for_terminal(&e, &jobs[0].id, 15_000);
        assert_eq!(done.state, JobState::Done, "GBK 应当能解码而不是失败");
        assert!(!done.verdict.clone().unwrap_or_default().is_empty());
    }

    #[test]
    fn unreadable_attachment_fails_the_job_loudly() {
        let dir = temp_dir("bad-encoding");
        std::fs::create_dir_all(dir.join("logs")).unwrap();
        std::fs::write(dir.join("logs/junk.log"), vec![0xFFu8; 2048]).unwrap();

        let e = Engine::new(dir.clone());
        e.set_mode(AgentMode::Skill);
        let mut m = msg("b1", "#ops-bad", "li", "@AgentDesk 看下附件 502", now_ms());
        m.attachments.push(Attachment {
            name: "junk.log".into(),
            path: "logs/junk.log".into(),
            size_bytes: 2048,
            mime: "text/plain".into(),
        });
        e.ingest(m);
        e.flush_conversations();

        let jobs = e.db.jobs();
        let done = wait_for_terminal(&e, &jobs[0].id, 15_000);
        assert_eq!(done.state, JobState::Failed, "读不出来必须失败，不能伪装成咨询");
        let v = done.verdict.unwrap_or_default();
        assert!(v.contains("附件无法读取"), "结论要说清楚原因: {v}");
    }

    #[test]
    fn json_lines_attachment_is_recognised_as_its_own_format() {
        let dir = temp_dir("json-log");
        std::fs::create_dir_all(dir.join("logs")).unwrap();
        let lines = "{\"ts\":\"2026-12-11T13:58:02Z\",\"level\":\"error\",\"msg\":\"remaining connection slots\",\"trace\":\"t1\"}\n{\"ts\":\"2026-12-11T13:58:03Z\",\"level\":\"warn\",\"msg\":\"pool saturation 91%\"}\n";
        std::fs::write(dir.join("logs/app.jsonl"), lines).unwrap();

        let e = Engine::new(dir.clone());
        e.set_mode(AgentMode::Skill);
        let mut m = msg("j1", "#ops-json", "li", "@AgentDesk 连接池打满 502，见附件", now_ms());
        m.attachments.push(Attachment {
            name: "app.jsonl".into(),
            path: "logs/app.jsonl".into(),
            size_bytes: lines.len() as u64,
            mime: "application/json".into(),
        });
        e.ingest(m);
        e.flush_conversations();

        let jobs = e.db.jobs();
        let done = wait_for_terminal(&e, &jobs[0].id, 15_000);
        assert_eq!(done.state, JobState::Done);
        let path = dir.join(format!("snapshots/{}.json", done.id));
        let v: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(path).expect("snapshot")).unwrap();
        let formats = v["derived"]["logpack"]["formats"].to_string();
        assert!(formats.contains("json"), "快照要记录 json 格式: {formats}");
    }

    #[test]
    fn incident_merge_groups_the_same_service_across_channels() {
        let dir = temp_dir("incident-on");
        std::fs::create_dir_all(dir.join("logs")).unwrap();
        let e = Engine::new(dir);
        e.set_mode(AgentMode::Skill);
        e.update_config(serde_json::json!({
            "triageMode": "off",
            "incidentMerge": "on",
            "entityAliases": { "订单库": "order-db" }
        }));

        e.ingest(msg("i1", "#ops-db", "li", "@AgentDesk 订单库连接池打满 502", 1_700_000_000_000));
        e.flush_conversations();
        let first = e.db.jobs();
        assert_eq!(first.len(), 1);
        let _ = wait_for_terminal(&e, &first[0].id, 15_000);

        e.ingest(msg("i2", "#dev-pay", "wang", "@AgentDesk order-db 也超时了 502", 1_700_000_001_000));
        e.flush_conversations();
        let jobs = e.db.jobs();
        assert_eq!(jobs.len(), 2, "两条消息仍然是两个任务（归并的是 incident，不是任务）");
        let a = jobs[0].incident_id.clone().expect("第一个任务要有 incidentId");
        let b = jobs[1].incident_id.clone().expect("第二个任务要有 incidentId");
        assert_eq!(a, b, "同服务跨频道应归到同一个 incident: {a} vs {b}");
    }

    #[test]
    fn incident_shadow_records_but_does_not_assign() {
        let dir = temp_dir("incident-shadow");
        std::fs::create_dir_all(dir.join("logs")).unwrap();
        let e = Engine::new(dir);
        e.set_mode(AgentMode::Skill);
        e.update_config(serde_json::json!({
            "triageMode": "off",
            "incidentMerge": "shadow"
        }));
        e.ingest(msg("s1", "#ops-db", "li", "@AgentDesk 订单库打满 502", 1_700_000_000_000));
        e.flush_conversations();
        let jobs = e.db.jobs();
        assert_eq!(jobs.len(), 1);
        assert!(jobs[0].incident_id.is_none(), "shadow 不能改变任务归属");
    }

    #[test]
    fn invalid_incident_mode_falls_back_to_off() {
        let mut cfg = config::Config::default();
        cfg.incident_merge = "banana".into();
        let notes = cfg.validate_and_repair();
        assert_eq!(cfg.incident_merge, "off");
        assert!(!notes.is_empty());
    }

    #[test]
    fn triage_parks_unclear_messages_as_candidates() {
        let dir = temp_dir("triage-candidate");
        std::fs::create_dir_all(dir.join("logs")).unwrap();
        let e = Engine::new(dir);
        e.set_mode(AgentMode::Skill);
        e.update_config(serde_json::json!({ "triageMode": "on" }));

        e.ingest(msg("m1", "#ops-db", "li", "@AgentDesk 订单库好像有点慢", 1_700_000_000_000));
        e.flush_conversations();

        let jobs = e.db.jobs();
        assert_eq!(jobs.len(), 1, "候选也要落一条任务，否则人工看不到");
        assert_eq!(jobs[0].state, JobState::Candidate);
        let t = jobs[0].triage.as_ref().expect("候选必须带 triage 结论");
        assert_eq!(t.band, triage::Band::Candidate);
        assert!(t.score >= 0.0 && t.score <= 1.0);
        assert!(!t.reasons.is_empty(), "理由要能被人看懂");

        let promoted = e.promote_candidate(&jobs[0].id).expect("promote");
        assert_eq!(promoted.feedback.as_deref(), Some("true_positive"));
        let done = wait_for_terminal(&e, &jobs[0].id, 15_000);
        assert_eq!(done.state, JobState::Done);
    }

    #[test]
    fn triage_dismiss_marks_false_positive_and_ignore_creates_nothing() {
        let dir = temp_dir("triage-dismiss");
        std::fs::create_dir_all(dir.join("logs")).unwrap();
        let e = Engine::new(dir);
        e.set_mode(AgentMode::Skill);
        e.update_config(serde_json::json!({ "triageMode": "on" }));

        e.ingest(msg("m1", "#ops-db", "li", "@AgentDesk 订单库好像有点慢", 1_700_000_000_000));
        e.flush_conversations();
        let jobs = e.db.jobs();
        assert_eq!(jobs.len(), 1);
        let dismissed = e.dismiss_candidate(&jobs[0].id).expect("dismiss");
        assert_eq!(dismissed.feedback.as_deref(), Some("false_positive"));
        assert_eq!(dismissed.state, JobState::Canceled);

        e.ingest(msg("m2", "#ops-db", "li", "@AgentDesk 这个报错昨天已经解决了", 1_700_000_100_000));
        e.flush_conversations();
        assert_eq!(e.db.jobs().len(), 1, "忽略档不建任务");
    }

    #[test]
    fn triage_off_keeps_legacy_behaviour() {
        let dir = temp_dir("triage-off");
        std::fs::create_dir_all(dir.join("logs")).unwrap();
        let e = Engine::new(dir);
        e.set_mode(AgentMode::Skill);
        e.ingest(msg("m1", "#ops-db", "li", "@AgentDesk 订单库好像有点慢", 1_700_000_000_000));
        e.flush_conversations();
        let jobs = e.db.jobs();
        assert_eq!(jobs.len(), 1);
        assert_ne!(jobs[0].state, JobState::Candidate, "off 模式不能改变旧行为");
        let done = wait_for_terminal(&e, &jobs[0].id, 15_000);
        assert_eq!(done.state, JobState::Done);
    }

    #[test]
    fn two_conversations_run_without_interfering() {
        let dir = temp_dir("concurrent");
        std::fs::create_dir_all(dir.join("logs")).unwrap();
        std::fs::write(dir.join("logs/a.log"), LOG).unwrap();
        std::fs::write(dir.join("logs/b.log"), LOG).unwrap();

        let e = Engine::new(dir);
        e.set_mode(AgentMode::Skill);

        // different authors → two conversations → two jobs
        let mut a = job_with_log(&e, "a1", "a.log");
        a.channel = "#ops-db".into();
        let mut b = job_with_log(&e, "b1", "b.log");
        b.channel = "#dev-pay".into();
        b.author.name = "王凯".into();
        b.author.id = "U-王凯".into();

        e.ingest(a);
        e.ingest(b);
        e.flush_conversations();

        let jobs = e.db.jobs();
        assert_eq!(jobs.len(), 2, "两个频道两个人 → 两个任务");

        let mut done = 0;
        for j in &jobs {
            let t = wait_for_terminal(&e, &j.id, 15_000);
            assert_eq!(t.state, JobState::Done, "{} 应完成", j.id);
            done += 1;
        }
        assert_eq!(done, 2);

        // each job has its own event stream; no cross-talk
        for j in jobs.iter() {
            let own: Vec<String> = e
                .db.events(&j.id, 0)
                .iter()
                .filter_map(|v| v["jobId"].as_str().map(String::from))
                .collect();
            assert!(
                own.iter().all(|id| *id == j.id),
                "{} 的事件里混进了别的任务: {:?}",
                j.id,
                own
            );
        }
    }

    #[test]
    fn every_terminal_job_leaves_a_snapshot() {
        // 快照是评测与离线重放的共同输入，缺了它，任何"有没有变好"都无法判断。
        let dir = temp_dir("snapshot");
        std::fs::create_dir_all(dir.join("logs")).unwrap();
        std::fs::write(dir.join("logs/order-api.log"), LOG).unwrap();

        let e = Engine::new(dir.clone());
        e.set_mode(AgentMode::Skill);
        e.ingest(job_with_log(&e, "m1", "order-api.log"));
        e.flush_conversations();

        let job = e.db.jobs().into_iter().next().expect("应创建任务");
        let done = wait_for_terminal(&e, &job.id, 12_000);
        assert_eq!(done.state, JobState::Done);

        let path = dir.join("snapshots").join(format!("{}.json", job.id));
        let listed: Vec<String> = std::fs::read_dir(dir.join("snapshots"))
            .map(|r| r.flatten().map(|e| e.file_name().to_string_lossy().to_string()).collect())
            .unwrap_or_default();
        assert!(
            path.is_file(),
            "终态必须落快照: {}（目录内容: {:?}，state={}）",
            path.display(),
            listed,
            done.state.as_str()
        );

        let raw = std::fs::read_to_string(&path).unwrap();
        let v: serde_json::Value = serde_json::from_str(&raw).unwrap();

        assert_eq!(v["schemaVersion"], 1);
        assert_eq!(v["jobId"], job.id);
        for section in ["input", "derived", "prompt", "timing", "result"] {
            assert!(!v[section].is_null(), "快照缺少 {section} 段");
        }
        // skill 模式不调模型 → prompt 为空是**合法**的；ACP 模式必须原文保存
        let version = v["prompt"]["version"].as_str().unwrap();
        assert!(
            ["skill", "v1", "knowledge"].contains(&version),
            "未知的 prompt 版本: {version}"
        );
        if version == "v1" {
            assert!(
                v["prompt"]["text"].as_str().unwrap().chars().count() > 50,
                "ACP 模式必须保存 prompt 原文，否则无法离线重放"
            );
        }
        // 选中的日志行必须带行号
        let lines = v["derived"]["logLines"].as_array().unwrap();
        assert!(!lines.is_empty(), "应记录选中的日志行");
        assert!(lines[0].get("line").is_some() && lines[0].get("text").is_some());
        assert!(v["timing"].get("ttfc").is_some(), "缺 ttfc");
        assert_eq!(v["result"]["state"], "done");
    }

    #[test]
    fn snapshot_can_be_disabled_by_config() {
        let dir = temp_dir("snapshot-off");
        std::fs::create_dir_all(dir.join("logs")).unwrap();
        std::fs::write(dir.join("logs/order-api.log"), LOG).unwrap();

        let e = Engine::new(dir.clone());
        e.set_mode(AgentMode::Skill);
        e.update_config(serde_json::json!({ "snapshotEnabled": false }));
        e.ingest(job_with_log(&e, "m1", "order-api.log"));
        e.flush_conversations();

        let job = e.db.jobs().into_iter().next().unwrap();
        wait_for_terminal(&e, &job.id, 12_000);
        let path = dir.join("snapshots").join(format!("{}.json", job.id));
        assert!(!path.is_file(), "关闭后不应落盘");
    }

    #[test]
    fn fast_path_records_ttfi_and_the_provisional_event_is_flagged() {
        // 1) 事件构造器必须明确标 provisional，否则前端会把初步结论当最终结论
        let ev = agentdesk_lib::engine::model::ev_result_provisional("critical", "连接池打满", &[agentdesk_lib::engine::model::action("P0", "扩容", "值班")]);
        assert_eq!(ev["provisional"], true);
        assert_eq!(ev["type"], "result");
        assert!(ev["title"].as_str().unwrap().contains("初步"));

        // 2) 任务必须落 ttfi（skill 模式下首结论就是最终结论）
        let dir = temp_dir("ttfi");
        std::fs::create_dir_all(dir.join("logs")).unwrap();
        std::fs::write(dir.join("logs/a.log"), LOG).unwrap();
        let e = Engine::new(dir.clone());
        e.set_mode(AgentMode::Skill);
        e.ingest(job_with_log(&e, "t1", "a.log"));
        e.flush_conversations();

        let jobs = e.db.jobs();
        let done = wait_for_terminal(&e, &jobs[0].id, 15_000);
        assert_eq!(done.state, JobState::Done);
        let ttfi = done.ttfi_ms.expect("必须记录首结论时间");
        assert!(ttfi <= 2_000, "确定性规则不该超过 2 秒，实际 {ttfi}ms");
        assert!(!done.provisional, "最终结论不能还是初步态");

        let path = dir.join(format!("snapshots/{}.json", done.id));
        let v: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(path).expect("snapshot")).unwrap();
        assert!(v["timing"]["ttfi"].is_number(), "快照必须带 ttfi");
    }

    #[test]
    fn knowledge_index_rebuilds_only_changed_files() {
        let dir = temp_dir("kb-index");
        let docs = dir.join("docs");
        std::fs::create_dir_all(&docs).unwrap();
        std::fs::write(docs.join("a.md"), "连接池 打满 处理手册\n").unwrap();
        std::fs::write(docs.join("b.md"), "超时 排查 步骤\n").unwrap();

        let e = Engine::new(dir.clone());
        e.update_config(serde_json::json!({
            "docsDir": docs.to_string_lossy().to_string()
        }));

        let (c1, s1) = knowledge::search_with_stats(&e, "连接池 打满", 5);
        assert!(!c1.is_empty(), "首次检索必须命中");
        assert_eq!(s1.rebuilt, 2, "首次必须解析两个文件");

        let (c2, s2) = knowledge::search_with_stats(&e, "连接池 打满", 5);
        assert_eq!(c2.len(), c1.len(), "缓存不能改变结果");
        assert_eq!(s2.rebuilt, 0, "内容没变必须命中缓存");

        // mtime 是秒级精度，等一会儿再改，确保时间戳真的变了
        std::thread::sleep(std::time::Duration::from_millis(1100));
        std::fs::write(docs.join("a.md"), "连接池 打满 处理手册 补充\n").unwrap();
        let (_, s3) = knowledge::search_with_stats(&e, "连接池", 5);
        assert_eq!(s3.rebuilt, 1, "只应重建被改的那一个文件");
    }

    #[test]
    fn kb_index_switch_falls_back_to_full_scan() {
        let dir = temp_dir("kb-off");
        let docs = dir.join("docs");
        std::fs::create_dir_all(&docs).unwrap();
        std::fs::write(docs.join("a.md"), "连接池 打满\n").unwrap();
        let e = Engine::new(dir.clone());
        e.update_config(serde_json::json!({
            "docsDir": docs.to_string_lossy().to_string(),
            "kbIndex": false
        }));
        let hits = knowledge::search(&e, "连接池", 5);
        assert!(!hits.is_empty(), "关掉索引后旧扫描路径仍要能用");
    }

    #[test]
    fn concurrent_ingests_never_share_a_job_id() {
        // 旧实现用 kv 的读-改-写生成 JOB-id，并发 ingest 会生成同一个 id，
        // 后写入的把前一个覆盖掉（压测时 10 条只出现 7~8 个任务）。
        let dir = temp_dir("burst-job-ids");
        std::fs::create_dir_all(dir.join("logs")).unwrap();
        let e = Engine::new(dir);
        e.set_mode(AgentMode::Skill);
        e.update_config(serde_json::json!({ "triageMode": "off" }));

        let mut handles = Vec::new();
        for i in 0..10 {
            let e = Arc::clone(&e);
            handles.push(std::thread::spawn(move || {
                e.ingest(msg(
                    &format!("c{i}"),
                    &format!("#concat-{i}"),
                    &format!("u{i}"),
                    "@AgentDesk 连接池打满 502",
                    1_700_000_000_000 + i as i64,
                ));
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        e.flush_conversations();

        let mut jobs = e.db.jobs();
        for _ in 0..100 {
            if jobs.len() >= 10 {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
            jobs = e.db.jobs();
        }
        let mut ids: Vec<String> = jobs.iter().map(|j| j.id.clone()).collect();
        ids.sort();
        ids.dedup();
        assert_eq!(ids.len(), jobs.len(), "任务 id 不能重复: {ids:?}");
        assert_eq!(jobs.len(), 10, "10 条消息必须生成 10 个任务");
    }

    #[test]
    fn evidence_coverage_is_recorded_for_multi_attachment_jobs() {
        let dir = temp_dir("evidence");
        std::fs::create_dir_all(dir.join("logs")).unwrap();
        std::fs::write(dir.join("logs/app.log"), LOG).unwrap();
        std::fs::write(
            dir.join("logs/alerts.json"),
            "{\"labels\":{\"alertname\":\"X\",\"severity\":\"warning\"},\"annotations\":{\"summary\":\"y\"},\"startsAt\":\"2026-12-11T13:58:02Z\"}\n",
        )
        .unwrap();

        let e = Engine::new(dir.clone());
        e.set_mode(AgentMode::Skill);
        let mut m = job_with_log(&e, "ev", "app.log");
        m.attachments.push(Attachment {
            name: "alerts.json".into(),
            path: "logs/alerts.json".into(),
            size_bytes: 100,
            mime: "application/json".into(),
        });
        e.ingest(m);
        e.flush_conversations();

        let jobs = e.db.jobs();
        let done = wait_for_terminal(&e, &jobs[0].id, 15_000);
        let path = dir.join(format!("snapshots/{}.json", done.id));
        let v: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(path).expect("snapshot")).unwrap();
        let ev = &v["derived"]["evidence"];
        assert_eq!(ev["attachments"], 2);
        assert_eq!(ev["attachmentsInPrompt"], 2, "两个附件都应被识别");
        assert_eq!(ev["errorLineSelected"], true);
        let cov = ev["coverage"].as_f64().unwrap();
        assert!((cov - 1.0).abs() < 1e-6, "覆盖率应为 1.0，实际 {cov}");
    }

    #[test]
    fn logpack_parses_two_sources_into_a_timeline() {
        let dir = temp_dir("logpack");
        std::fs::create_dir_all(dir.join("logs")).unwrap();
        std::fs::write(
            dir.join("logs/app.log"),
            "2026-12-11T13:58:01Z ERROR req=abc123 timeout\n2026-12-11T13:58:03Z ERROR req=abc123 again\n",
        )
        .unwrap();
        std::fs::write(
            dir.join("logs/alerts.json"),
            r#"{"labels":{"alertname":"ConnPoolDown","severity":"critical"},"annotations":{"summary":"pool exhausted"},"startsAt":"2026-12-11T13:58:02Z"}"#.to_string() + "\n",
        )
        .unwrap();

        let e = Engine::new(dir.clone());
        e.set_mode(AgentMode::Skill);
        let mut m = job_with_log(&e, "lp", "app.log");
        m.attachments.push(Attachment {
            name: "alerts.json".into(),
            path: "logs/alerts.json".into(),
            size_bytes: 100,
            mime: "application/json".into(),
        });
        e.ingest(m);
        e.flush_conversations();

        let jobs = e.db.jobs();
        assert_eq!(jobs.len(), 1);
        let done = wait_for_terminal(&e, &jobs[0].id, 15_000);
        assert_eq!(done.state, JobState::Done);

        let path = dir.join(format!("snapshots/{}.json", done.id));
        let raw = std::fs::read_to_string(&path).expect("snapshot");
        let v: serde_json::Value = serde_json::from_str(&raw).unwrap();
        let lp = &v["derived"]["logpack"];
        let formats = lp["formats"].as_array().expect("formats");
        assert_eq!(formats.len(), 2, "两个附件都要被识别");
        let names: Vec<String> = formats
            .iter()
            .map(|f| format!("{}={}", f[0].as_str().unwrap(), f[1].as_str().unwrap()))
            .collect();
        assert!(names.iter().any(|n| n.starts_with("app.log=debug")), "{names:?}");
        assert!(names.iter().any(|n| n.starts_with("alerts.json=alert")), "{names:?}");
        assert!(!lp["timeline"].as_array().unwrap().is_empty(), "多源必须合并出时间线");
        let corr = lp["correlation"].as_array().unwrap();
        assert!(
            corr.iter().any(|c| c[0].as_str().unwrap().contains("req=abc123")),
            "关联键要能看出同一个请求: {:?}",
            corr
        );
    }

    #[test]
    fn logpack_can_be_disabled() {
        let dir = temp_dir("logpack-off");
        std::fs::create_dir_all(dir.join("logs")).unwrap();
        std::fs::write(dir.join("logs/app.log"), "2026-12-11T13:58:01Z ERROR boom\n").unwrap();
        let e = Engine::new(dir.clone());
        e.set_mode(AgentMode::Skill);
        e.update_config(serde_json::json!({ "logpackEnabled": false }));
        e.ingest(job_with_log(&e, "lpoff", "app.log"));
        e.flush_conversations();

        let jobs = e.db.jobs();
        let done = wait_for_terminal(&e, &jobs[0].id, 15_000);
        let path = dir.join(format!("snapshots/{}.json", done.id));
        let raw = std::fs::read_to_string(&path).expect("snapshot");
        let v: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert!(v["derived"]["logpack"].is_null(), "关闭后不应解析");
    }

    #[test]
    fn concurrency_limit_assigns_real_slots() {
        // 「4 槽位」曾经是 active.len() % 4 的显示值。现在 slot 必须来自真实闸门：
        // max=1 时所有任务的 slot 只能是 0，且结束后不能有槽位泄漏。
        let dir = temp_dir("gate-limit");
        std::fs::create_dir_all(dir.join("logs")).unwrap();
        std::fs::write(dir.join("logs/a.log"), LOG).unwrap();
        std::fs::write(dir.join("logs/b.log"), LOG).unwrap();

        let e = Engine::new(dir);
        e.set_mode(AgentMode::Skill);
        e.update_config(serde_json::json!({ "maxConcurrentJobs": 1 }));

        let mut a = job_with_log(&e, "g1", "a.log");
        a.channel = "#ops-db".into();
        let mut b = job_with_log(&e, "g2", "b.log");
        b.channel = "#dev-pay".into();
        b.author.id = "U-other".into();
        b.author.name = "王凯".into();

        e.ingest(a);
        e.ingest(b);
        e.flush_conversations();

        let jobs = e.db.jobs();
        assert_eq!(jobs.len(), 2, "两个频道两个人 → 两个任务");
        for j in &jobs {
            let done = wait_for_terminal(&e, &j.id, 15_000);
            assert_eq!(done.state, JobState::Done);
            assert_eq!(done.slot, 0, "max=1 时槽位只能是 0，实际 {}", done.slot);
        }
        assert_eq!(e.gate.running(), 0, "结束后不能泄漏槽位");
        assert_eq!(e.gate.waiting(), 0);
    }

    #[test]
    fn concurrency_config_is_clamped() {
        let mut cfg = config::Config::default();
        cfg.max_concurrent_jobs = 0;
        let notes = cfg.validate_and_repair();
        assert_eq!(cfg.max_concurrent_jobs, 1);
        assert!(!notes.is_empty());

        cfg.max_concurrent_jobs = 99;
        cfg.validate_and_repair();
        assert_eq!(cfg.max_concurrent_jobs, 16);
    }

    #[test]
    fn draining_waits_for_running_jobs() {
        let e = engine("drain");
        // nothing running → returns immediately
        let t = std::time::Instant::now();
        assert_eq!(e.drain(5_000), 0);
        assert!(t.elapsed().as_millis() < 500, "空载时不应等待");

        assert_eq!(e.active_count(), 0);
        assert_eq!(e.cancel_all(), 0);
    }
}

/* ═════════════════════ 10. HTTP contract ═══════════════════════════ */

mod api {
    use super::*;
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use tower::ServiceExt;

    async fn call(e: Arc<Engine>, uri: &str) -> (StatusCode, serde_json::Value) {
        let res = http::router(e)
            .oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
            .await
            .unwrap();
        let status = res.status();
        let bytes = axum::body::to_bytes(res.into_body(), 4 * 1024 * 1024)
            .await
            .unwrap();
        let value = serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null);
        (status, value)
    }

    #[tokio::test]
    async fn job_snapshot_endpoint_returns_the_file_or_404() {
        let e = engine("api-snapshot");

        // 未知任务：快照还没落盘
        let (status, body) = call(e.clone(), "/api/jobs/JOB-9999/snapshot").await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert!(body["error"].is_string());

        // 非法 id 不能用来拼路径
        let (status, _) = call(e.clone(), "/api/jobs/..%2F..%2Fsecret/snapshot").await;
        assert_eq!(status, StatusCode::BAD_REQUEST);

        // 手工放一份快照：内容原样返回
        std::fs::create_dir_all(e.workspace.join("snapshots")).unwrap();
        std::fs::write(
            e.workspace.join("snapshots/JOB-1.json"),
            r#"{"schemaVersion":1,"jobId":"JOB-1"}"#,
        )
        .unwrap();
        let (status, body) = call(e, "/api/jobs/JOB-1/snapshot").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["jobId"], "JOB-1");
        assert_eq!(body["schemaVersion"], 1);
    }

    #[tokio::test]
    async fn health_reports_never_ask_and_the_engine_mode() {
        let (status, body) = call(engine("api-health"), "/api/health").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["ok"], true);
        assert_eq!(body["policy"], "never_ask");
        assert!(body["mode"].is_string());
    }

    #[tokio::test]
    async fn policy_rules_are_returned_in_evaluation_order() {
        let (status, body) = call(engine("api-rules"), "/api/policy/rules").await;
        assert_eq!(status, StatusCode::OK);
        let rules = body["rules"].as_array().unwrap();
        assert!(rules.len() >= 6);
        let orders: Vec<i64> = rules
            .iter()
            .map(|r| r["order"].as_i64().unwrap())
            .collect();
        assert!(orders.windows(2).all(|w| w[0] <= w[1]), "规则必须按 order 升序");
        assert!(
            rules.iter().any(|r| r["id"] == "pr-default"),
            "兜底规则必须存在"
        );
    }

    #[tokio::test]
    async fn unknown_job_returns_the_shared_error_envelope() {
        let (status, body) = call(engine("api-404"), "/api/jobs/NOPE").await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(body["code"], "not_found");
        assert!(body["error"].is_string());
    }

    #[tokio::test]
    async fn schema_endpoint_reports_version_and_backups() {
        let (status, body) = call(engine("api-schema"), "/api/schema").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["version"], migrate::SCHEMA_VERSION);
        assert!(body["backups"].is_array());
    }

    #[tokio::test]
    async fn default_policy_rule_cannot_be_disabled() {
        let e = engine("api-toggle");
        let res = http::router(e)
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/policy/rules/pr-default/toggle")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            res.status(),
            StatusCode::BAD_REQUEST,
            "关闭兜底规则会让 agent 永久阻塞，必须拒绝"
        );
    }

    #[tokio::test]
    async fn jobs_endpoint_returns_the_list_envelope() {
        let e = engine("api-jobs");
        e.db.upsert_job(&Job::empty("JOB-T1")).unwrap();
        let (status, body) = call(e, "/api/jobs").await;
        assert_eq!(status, StatusCode::OK);
        assert!(body["jobs"].is_array());
        assert_eq!(body["total"], 1);
    }

    async fn post_json(e: Arc<Engine>, uri: &str, body: &serde_json::Value) -> (StatusCode, serde_json::Value) {
        let res = http::router(e)
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(uri)
                    .header("content-type", "application/json")
                    .body(Body::from(body.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        let status = res.status();
        let bytes = axum::body::to_bytes(res.into_body(), 4 * 1024 * 1024)
            .await
            .unwrap();
        let value = serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null);
        (status, value)
    }

    fn valid_workbench_state() -> serde_json::Value {
        serde_json::json!({
            "agent": { "conversations": [], "activeId": "c1", "caps": {} },
            "cases": [],
            "routines": [],
            "candidates": [],
            "knowledgeDocs": [{ "id": "kd-1", "title": "保留的文档", "content": "# 内容" }]
        })
    }

    #[tokio::test]
    async fn workbench_state_roundtrips_through_sqlite_workspace() {
        let e = engine("api-workbench-state");
        let (status, body) = call(e.clone(), "/api/workbench/state").await;
        assert_eq!(status, StatusCode::OK);
        assert!(body["state"].is_null(), "new workspace starts without state");

        let state = valid_workbench_state();
        let (status, body) = post_json(e.clone(), "/api/workbench/state", &state).await;
        assert_eq!(status, StatusCode::OK, "save failed: {body}");
        assert!(body["bytes"].as_u64().unwrap() > 0);
        assert!(body["savedAt"].as_i64().is_some());

        let (status, body) = call(e.clone(), "/api/workbench/state").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["state"]["knowledgeDocs"][0]["title"], "保留的文档");
        assert!(e.db.kv_get("workbench.state.v1").is_some());

        // Re-open the same workspace DB: data survives process-level reload.
        let db_path = e.db.path().to_path_buf();
        drop(e);
        let reopened = Db::open(&db_path).unwrap();
        assert!(reopened.kv_get("workbench.state.v1").unwrap_or_default().contains("保留的文档"));
    }

    #[tokio::test]
    async fn workbench_state_rejects_bad_shape_and_oversize_payload() {
        let e = engine("api-workbench-state-invalid");
        let (status, _) = post_json(e.clone(), "/api/workbench/state", &serde_json::json!({ "agent": {} })).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(e.db.kv_get("workbench.state.v1").is_none());

        let mut huge = valid_workbench_state();
        huge["knowledgeDocs"][0]["content"] = serde_json::Value::String("x".repeat(1_600_000));
        let (status, body) = post_json(e.clone(), "/api/workbench/state", &huge).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(body["error"].to_string().contains("1.5 MB"));
        assert!(e.db.kv_get("workbench.state.v1").is_none());
    }

    #[tokio::test]
    async fn workbench_knowledge_files_import_list_delete_and_validate() {
        let e = engine("api-workbench-kb");
        let (status, body) = post_json(
            e.clone(),
            "/api/workbench/knowledge",
            &serde_json::json!({ "fileName": "note.md", "content": "# 页面文档\n\n正文", "source": "导入文件" }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "import failed: {body}");
        let id = body["doc"]["id"].as_str().unwrap().to_string();
        assert_eq!(body["doc"]["title"], "页面文档");
        let path = e.workspace.join("workbench/knowledge").join(format!("{id}.json"));
        assert!(path.is_file(), "imported copy must live in workspace file storage");
        assert!(std::fs::read_to_string(&path).unwrap().contains("页面文档"));

        let (status, list) = call(e.clone(), "/api/workbench/knowledge").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(list["docs"].as_array().unwrap().len(), 1);
        assert_eq!(list["docs"][0]["id"], id.as_str());

        // Invalid names/extensions and oversized content are rejected without writing a file.
        for bad in [
            serde_json::json!({ "fileName": "../escape.md", "content": "# x" }),
            serde_json::json!({ "fileName": "note.txt", "content": "# x" }),
            serde_json::json!({ "fileName": "big.md", "content": "x".repeat(512 * 1024 + 1) }),
            serde_json::json!({ "fileName": "bad-utf8.md", "content": "x\u{FFFD}" }),
        ] {
            let (status, _) = post_json(e.clone(), "/api/workbench/knowledge", &bad).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "bad payload should be rejected: {bad}");
        }
        let (_, list) = call(e.clone(), "/api/workbench/knowledge").await;
        assert_eq!(list["docs"].as_array().unwrap().len(), 1);

        let res = http::router(e.clone())
            .oneshot(
                Request::builder()
                    .method("DELETE")
                    .uri(format!("/api/workbench/knowledge/{id}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert!(!path.is_file());
        assert!(call(e.clone(), "/api/workbench/knowledge").await.1["docs"].as_array().unwrap().is_empty());
        // Invalid id never reaches the filesystem as a path.
        let res = http::router(e.clone())
            .oneshot(
                Request::builder()
                    .method("DELETE")
                    .uri("/api/workbench/knowledge/bad.id")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::BAD_REQUEST);
        let res = http::router(e)
            .oneshot(
                Request::builder()
                    .method("DELETE")
                    .uri("/api/workbench/knowledge/kd-missing")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap()
            ;
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn workbench_cases_upsert_unique_real_job_link_and_persist() {
        let e = engine("api-workbench-cases");
        let local = serde_json::json!({
            "id": "AD-2418", "title": "订单库连接池打满 502", "status": "running",
            "source": "Agent 对话", "symptom": "连接池打满"
        });
        let (status, body) = post_json(e.clone(), "/api/workbench/cases", &local).await;
        assert_eq!(status, StatusCode::OK, "upsert failed: {body}");
        assert_eq!(body["case"]["id"], "AD-2418");
        assert!(body["case"]["updatedAt"].is_i64());
        let (status, _) = post_json(e.clone(), "/api/workbench/cases", &serde_json::json!({
            "id": "bad id!", "title": "x"
        })).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let (status, _) = post_json(e.clone(), "/api/workbench/cases", &serde_json::json!({
            "id": "AD-1", "title": "x", "realJobId": "NOT-A-JOB"
        })).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);

        let mut linked = local.clone();
        linked["realJobId"] = serde_json::json!("JOB-2402");
        linked["status"] = serde_json::json!("done");
        let (status, body) = post_json(e.clone(), "/api/workbench/cases", &linked).await;
        assert_eq!(status, StatusCode::OK, "link failed: {body}");
        assert_eq!(body["case"]["realJobId"], "JOB-2402");
        let (status, _) = post_json(e.clone(), "/api/workbench/cases", &serde_json::json!({
            "id": "AD-2419", "title": "另一个问题", "realJobId": "JOB-2402"
        })).await;
        assert_eq!(status, StatusCode::CONFLICT, "same real JOB must not link to two cases");

        let (status, list) = call(e.clone(), "/api/workbench/cases").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(list["cases"].as_array().unwrap().len(), 1);
        assert_eq!(list["cases"][0]["status"], "done");

        let db_path = e.db.path().to_path_buf();
        drop(e);
        let reopened = Db::open(&db_path).unwrap();
        let raw = reopened.kv_get("workbench.cases.v1").unwrap();
        assert!(raw.contains("JOB-2402") && raw.contains("订单库连接池打满 502"));
    }

    #[tokio::test]
    async fn manual_with_client_case_id_registers_linked_canonical_case() {
        let e = engine("api-workbench-manual-case");
        let (status, body) = post_json(
            e.clone(),
            "/api/manual",
            &serde_json::json!({ "text": "设备启动超时 device=A17", "clientCaseId": "AD-7777" }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "manual submit failed: {body}");
        let job_id = body["id"].as_str().unwrap().to_string();
        assert!(job_id.starts_with("JOB-"));
        let (status, list) = call(e, "/api/workbench/cases").await;
        assert_eq!(status, StatusCode::OK);
        let case = list["cases"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["id"] == "AD-7777")
            .expect("manual submission with clientCaseId must register a canonical case");
        assert_eq!(case["realJobId"], job_id.as_str());
        assert_eq!(case["status"], "running");
    }

    #[tokio::test]
    async fn workbench_state_cases_and_knowledge_are_isolated_per_workspace() {
        let a = engine("api-workbench-ws-a");
        let b = engine("api-workbench-ws-b");

        let state = serde_json::json!({
            "agent": { "conversations": [], "activeId": "c1", "caps": {} },
            "cases": [], "routines": [], "candidates": [], "knowledgeDocs": []
        });
        assert_eq!(post_json(a.clone(), "/api/workbench/state", &state).await.0, StatusCode::OK);
        let case = serde_json::json!({ "id": "AD-9001", "title": "workspace A only", "status": "running", "realJobId": "JOB-9001" });
        assert_eq!(post_json(a.clone(), "/api/workbench/cases", &case).await.0, StatusCode::OK);
        let (status, _) = post_json(
            a.clone(),
            "/api/workbench/knowledge",
            &serde_json::json!({ "fileName": "a-only.md", "content": "# workspace A secret only" }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);

        // Workspace B must not see A's state, problem cases, or imported knowledge files.
        assert!(call(b.clone(), "/api/workbench/state").await.1["state"].is_null());
        assert!(call(b.clone(), "/api/workbench/cases").await.1["cases"].as_array().unwrap().is_empty());
        assert!(call(b.clone(), "/api/workbench/knowledge").await.1["docs"].as_array().unwrap().is_empty());
        // A still sees all three.
        assert!(call(a.clone(), "/api/workbench/state").await.1["state"].is_object());
        assert_eq!(call(a.clone(), "/api/workbench/cases").await.1["cases"].as_array().unwrap().len(), 1);
        assert_eq!(call(a, "/api/workbench/knowledge").await.1["docs"].as_array().unwrap().len(), 1);
        // B's disk directory must not have A's injected knowledge file name.
        assert!(!b.workspace.join("workbench/knowledge").join("a-only.md").exists());
    }
}
