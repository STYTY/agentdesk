//! Update *checking*.
//!
//! Full auto-update needs a code-signing keypair: the installer is only applied
//! if its signature verifies, and generating that key is an operator decision.
//! So this module does the half that can be built and tested without a key —
//! fetch the release manifest and answer "is there something newer" — and stops
//! short of pretending the install half works.
//!
//! Manifest shape (a static JSON file you host anywhere):
//!
//! ```json
//! { "version": "0.4.0", "notes": "…", "url": "https://…/AgentDesk_0.4.0_x64-setup.exe" }
//! ```

/// Fetch the manifest from a URL (via curl, same as the webhook sink) or a path.
pub fn fetch(endpoint: &str) -> Result<String, String> {
    if endpoint.starts_with("http://") || endpoint.starts_with("https://") {
        let out = std::process::Command::new("curl")
            .args(["-sS", "-L", "-m", "15", endpoint])
            .output()
            .map_err(|e| format!("curl unavailable: {e}"))?;
        if !out.status.success() {
            return Err(format!(
                "curl failed ({}) for {endpoint}",
                out.status.code().unwrap_or(-1)
            ));
        }
        String::from_utf8(out.stdout).map_err(|e| e.to_string())
    } else {
        std::fs::read_to_string(endpoint).map_err(|e| format!("read {endpoint}: {e}"))
    }
}

fn parse(version: &str) -> (u32, u32, u32) {
    let mut it = version
        .trim()
        .trim_start_matches('v')
        .split(['.', '-', '+'])
        .map(|p| p.parse::<u32>().unwrap_or(0));
    (
        it.next().unwrap_or(0),
        it.next().unwrap_or(0),
        it.next().unwrap_or(0),
    )
}

/// Strictly newer, ignoring pre-release suffixes.
pub fn is_newer(latest: &str, current: &str) -> bool {
    parse(latest) > parse(current)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_comparison_is_numeric_not_lexical() {
        assert!(is_newer("0.10.0", "0.9.0"), "0.10 比 0.9 新（字符串比较会错）");
        assert!(is_newer("1.0.0", "0.9.9"));
        assert!(is_newer("v0.4.0", "0.3.1"), "接受 v 前缀");
        assert!(!is_newer("0.3.1", "0.3.1"), "相同版本不算更新");
        assert!(!is_newer("0.3.0", "0.3.1"), "旧版本不算更新");
        assert!(!is_newer("", "0.3.1"));
        assert!(is_newer("0.3.2-beta.1", "0.3.1"), "预发布后缀不影响主版本比较");
    }

    #[test]
    fn reads_a_manifest_from_a_file() {
        let dir = std::env::temp_dir().join(format!(
            "agentdesk-update-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("latest.json");
        std::fs::write(&path, r#"{"version":"9.9.9","notes":"x"}"#).unwrap();

        let raw = fetch(path.to_str().unwrap()).expect("应能读到本地清单");
        let v: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(v["version"], "9.9.9");
        assert!(is_newer(v["version"].as_str().unwrap(), "0.3.1"));
    }

    #[test]
    fn missing_manifest_is_an_error_not_a_crash() {
        assert!(fetch("C:/definitely/not/here/latest.json").is_err());
    }
}
