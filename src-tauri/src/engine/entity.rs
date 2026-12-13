//! 实体抽取与归一。
//!
//! 诊断和归并都靠"这事说的是哪个服务"。之前只抽含 `-`/`_` 的 ASCII 标识，
//! 中文服务名（`订单库`）完全抽不到，于是：
//! - triage 的 `entities` 对中文提问永远是空
//! - incident 归并没有钥匙，跨频道同一件事会被拆成两个任务
//!
//! 这里的口径：
//! 1. **别名优先**：配置 `entityAliases`（`订单库 → order-db`）里出现的直接归到规范名
//! 2. **ASCII 标识**：含 `-`/`_` 的串、或 ≥3 个大写字母的缩写
//! 3. **中文服务名**：`XX库 / XX服务 / XX网关 / XX集群 / XX缓存 / XX数据库 / XX队列 / XX中间件`
//! 4. 全部按 `normalize()` 去重（忽略大小写与 `-`/`_`/空格），
//!    所以 `order-db`、`order_db`、`OrderDB` 是同一个实体。

use std::collections::BTreeMap;

/// 归一化：只保留字母数字并转小写。
pub fn normalize(name: &str) -> String {
    name.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(|c| c.to_lowercase())
        .collect()
}

/// 中文服务名词根。按长度降序，先匹配"数据库"再匹配"库"。
const CN_SUFFIXES: &[&str] = &[
    "数据库",
    "中间件",
    "服务",
    "网关",
    "集群",
    "缓存",
    "队列",
    "库",
];

fn is_cjk(c: char) -> bool {
    ('\u{4e00}'..='\u{9fa5}').contains(&c)
}

/// 中文里常把两个名词连在一起（"另外支付网关"），向左取词干时遇到这些
/// 连接词/副词就停，否则会把前一句的尾巴也吃进来。
fn is_stop_char(c: char) -> bool {
    matches!(
        c,
        '另' | '外' | '也' | '和' | '与' | '及' | '的' | '在' | '是' | '了' | '请' | '帮'
            | '看' | '刚' | '又' | '还' | '但' | '而' | '就' | '都' | '全' | '很' | '太'
            | '这' | '那' | '哪' | '我' | '你' | '他' | '它' | '们' | '个' | '下' | '上'
            | '里' | '中' | '后' | '前' | '时'
    )
}

/// 从文本里抽实体。`aliases` 是 `(别名, 规范名)`，可为空。
pub fn extract(text: &str, aliases: &BTreeMap<String, String>) -> Vec<String> {
    let lower = text.to_lowercase();
    let mut out: Vec<String> = Vec::new();

    let mut push = |name: String| {
        let n = name.trim();
        if n.is_empty() {
            return;
        }
        if !out.iter().any(|e| normalize(e) == normalize(n)) {
            out.push(n.to_string());
        }
    };

    // ① 别名命中（不区分大小写）
    for (alias, canonical) in aliases {
        if !alias.is_empty() && lower.contains(&alias.to_lowercase()) {
            push(canonical.clone());
        }
    }

    // ② ASCII 标识：含 -/_ 的串，或全大写缩写
    for tok in lower.split(|c: char| {
        c.is_whitespace() || ",，。；;：:（）()\"'`/\\[]{}<>".contains(c)
    }) {
        let raw = tok.trim_matches(|c: char| !c.is_alphanumeric() && c != '-' && c != '_');
        if raw.len() < 3 {
            continue;
        }
        let ascii = raw.chars().all(|c| c.is_ascii());
        if !ascii {
            continue;
        }
        let named = raw.contains('-') || raw.contains('_');
        if named {
            push(raw.to_string());
        }
    }
    // 大写缩写要从原文取（lowercase 会丢掉大小写）
    for tok in text.split(|c: char| {
        c.is_whitespace() || ",，。；;：:（）()\"'`/\\[]{}<>".contains(c)
    }) {
        let raw = tok.trim_matches(|c: char| !c.is_alphanumeric());
        let upper = raw.chars().filter(|c| c.is_ascii_uppercase()).count();
        if raw.len() >= 3 && raw.chars().all(|c| c.is_ascii()) && upper >= 3 {
            push(raw.to_string());
        }
    }

    // ③ 中文服务名：向右找后缀，取"后缀前 1~6 个中文/字母数字"作为词干
    let chars: Vec<char> = text.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let mut matched = false;
        for suf in CN_SUFFIXES {
            let sl: Vec<char> = suf.chars().collect();
            if i + sl.len() <= chars.len() && chars[i..i + sl.len()] == sl[..] {
                // 向左取词干，最多 6 个字符，遇到标点/空白停
                let mut start = i;
                let mut taken = 0;
                while start > 0 && taken < 6 {
                    let c = chars[start - 1];
                    if is_stop_char(c) {
                        break;
                    }
                    if is_cjk(c) || c.is_ascii_alphanumeric() {
                        start -= 1;
                        taken += 1;
                    } else {
                        break;
                    }
                }
                if taken >= 2 {
                    let name: String = chars[start..i + sl.len()].iter().collect();
                    push(name);
                    i += sl.len();
                    matched = true;
                    break;
                }
            }
        }
        if !matched {
            i += 1;
        }
    }

    out.truncate(8);
    out
}

/// 两组实体是否有交集（按归一化比较）。
pub fn overlaps(a: &[String], b: &[String]) -> bool {
    a.iter()
        .any(|x| b.iter().any(|y| normalize(x) == normalize(y)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn aliases(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
        pairs
            .iter()
            .map(|(a, c)| (a.to_string(), c.to_string()))
            .collect()
    }

    #[test]
    fn normalization_folds_separators_and_case() {
        assert_eq!(normalize("order-db"), "orderdb");
        assert_eq!(normalize("order_db"), "orderdb");
        assert_eq!(normalize("OrderDB"), "orderdb");
        assert_eq!(normalize("Order DB"), "orderdb");
    }

    #[test]
    fn chinese_service_names_are_extracted() {
        let e = extract("订单库连接池打满，另外支付网关也超时", &aliases(&[]));
        assert!(e.iter().any(|x| x == "订单库"), "{e:?}");
        assert!(e.iter().any(|x| x == "支付网关"), "{e:?}");
    }

    #[test]
    fn aliases_map_to_one_canonical_name() {
        let a = aliases(&[("订单库", "order-db")]);
        let e = extract("订单库报错，订单服务也跟着超时", &a);
        assert!(e.iter().any(|x| x == "order-db"), "{e:?}");
        // 别丢掉中文原名，便于人读
        assert!(e.iter().any(|x| x == "订单库"), "{e:?}");
    }

    #[test]
    fn ascii_identifiers_and_acronyms_are_kept() {
        let e = extract("order-db 和 API_GATEWAY 都 502", &aliases(&[]));
        assert!(e.iter().any(|x| x.contains("order-db")), "{e:?}");
        assert!(e.iter().any(|x| x.contains("api_gateway")), "{e:?}");
    }

    #[test]
    fn overlap_uses_normalized_form() {
        assert!(overlaps(&["order-db".into()], &["Order_DB".into()]));
        assert!(!overlaps(&["order-db".into()], &["pay-svc".into()]));
    }

    #[test]
    fn no_entities_for_plain_text() {
        assert!(extract("你好，随便聊聊", &aliases(&[])).is_empty());
    }
}
