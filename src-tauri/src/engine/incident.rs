//! Incident 归并。
//!
//! 同一起故障经常从多个渠道涌进来（`#ops-db` 值班群、`#dev-pay`、监控告警），
//! 每条都建一个任务就会：重复诊断、重复烧模型、结论互相不知道对方存在。
//!
//! 归并规则很简单，也刻意保持简单：
//! **实体有交集 + 落在时间窗内 → 同一次 incident**。
//! 不做因果推断，也不猜；判断不了就各算各的。
//!
//! 三档开关 `incidentMerge`：
//! - `off`     不归并（默认）
//! - `shadow`  只记录"本应合并到哪个 incident"，不改变任务归属——先看误合并率
//! - `on`      真的归并，任务带上 `incidentId`

use serde::{Deserialize, Serialize};

use super::entity;

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct OpenIncident {
    pub id: String,
    pub entities: Vec<String>,
    /// 最近一次收到相关任务的时间（毫秒）
    pub last_at: i64,
}

/// 纯函数：在打开的 incident 里找能合并的那个。
///
/// 取**最近一次**命中的（`max_by_key(last_at)`）：同时有两件事在滚时，
/// 越新的越可能是当前这次。
pub fn match_incident(
    entities: &[String],
    now: i64,
    window_ms: u64,
    open: &[OpenIncident],
) -> Option<String> {
    if entities.is_empty() {
        return None;
    }
    open.iter()
        .filter(|i| !i.entities.is_empty() && entity::overlaps(&i.entities, entities))
        .filter(|i| now - i.last_at <= window_ms as i64)
        .max_by_key(|i| i.last_at)
        .map(|i| i.id.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn inc(id: &str, ents: &[&str], last_at: i64) -> OpenIncident {
        OpenIncident {
            id: id.into(),
            entities: ents.iter().map(|s| s.to_string()).collect(),
            last_at,
        }
    }

    #[test]
    fn same_entity_within_window_merges() {
        let open = vec![inc("INC-1", &["order-db"], 1_000)];
        let got = match_incident(&["Order_DB".into()], 20_000, 30 * 60 * 1000, &open);
        assert_eq!(got.as_deref(), Some("INC-1"));
    }

    #[test]
    fn different_entity_does_not_merge() {
        let open = vec![inc("INC-1", &["order-db"], 1_000)];
        assert!(match_incident(&["pay-svc".into()], 2_000, 60_000, &open).is_none());
    }

    #[test]
    fn outside_the_window_does_not_merge() {
        let open = vec![inc("INC-1", &["order-db"], 1_000)];
        assert!(match_incident(&["order-db".into()], 2_000_000, 60_000, &open).is_none());
    }

    #[test]
    fn picks_the_most_recent_match() {
        let open = vec![
            inc("INC-old", &["order-db"], 1_000),
            inc("INC-new", &["order-db", "pay-svc"], 5_000),
        ];
        let got = match_incident(&["order-db".into()], 6_000, 60_000, &open);
        assert_eq!(got.as_deref(), Some("INC-new"));
    }

    #[test]
    fn empty_entities_never_merge() {
        let open = vec![inc("INC-1", &["order-db"], 1_000)];
        assert!(match_incident(&[], 1_500, 60_000, &open).is_none());
    }
}
