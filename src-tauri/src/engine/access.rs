//! Answer visibility and outbound redaction.
//!
//! Two different questions that both decide "who gets to see what":
//!
//! 1. **Visibility** — a diagnosis in a public channel may expose internal paths,
//!    customer ids, or an incident that should not be public yet. Resolved once
//!    per job from config + channel + requester role, then carried on the job and
//!    respected by every sink.
//! 2. **Redaction** — even when the audience is right, raw absolute paths and
//!    tokens should not be pasted into chat.

use regex::Regex;

use super::config::Config;

pub const CHANNEL: &str = "channel";
pub const PRIVATE: &str = "private";
pub const RESTRICTED: &str = "restricted";

/// Decide who may see this answer.
///
/// Precedence: explicit restricted channel > engine default > admin gets the
/// channel answer (admins are allowed to see the public version).
pub fn resolve_visibility(cfg: &Config, channel: &str, is_admin: bool) -> String {
    let _ = is_admin;

    if cfg
        .restricted_channels
        .iter()
        .any(|c| c.eq_ignore_ascii_case(channel))
    {
        return RESTRICTED.into();
    }

    match cfg.result_visibility.as_str() {
        PRIVATE => PRIVATE.into(),
        RESTRICTED => RESTRICTED.into(),
        _ => CHANNEL.into(),
    }
}

/// True when the answer must only be sent to the requester.
pub fn is_private(visibility: &str) -> bool {
    visibility != CHANNEL
}

/// Mask things that should never be pasted into a chat channel.
///
/// Returns the masked text and whether anything changed, so the UI can show a
/// "已脱敏" badge instead of silently altering content.
pub fn redact(text: &str) -> (String, bool) {
    let patterns = [
        // Windows absolute paths
        r#"[A-Za-z]:\\[^\s"'<>|，。；）】]+"#,
        // unix home paths
        r#"/(?:home|Users)/[^\s"'<>|]+"#,
        // common token shapes
        r"\b(?:ghp_|gho_|ghs_|sk-|xox[baprs]-)[A-Za-z0-9_\-]{8,}",
        // emails
        r"[\w.+-]+@[\w-]+\.[\w.]{2,}",
    ];

    let mut out = text.to_string();
    let mut changed = false;
    for p in patterns {
        if let Ok(re) = Regex::new(p) {
            if re.is_match(&out) {
                out = re.replace_all(&out, "«已脱敏»").to_string();
                changed = true;
            }
        }
    }
    (out, changed)
}

/// Mask credentials only.
///
/// For logs we deliberately keep filesystem paths: the path *is* the diagnostic
/// signal ("which file did the agent fail to open"). Tokens and emails must still
/// never reach disk.
pub fn redact_secrets(text: &str) -> (String, bool) {
    let patterns = [
        r"\b(?:ghp_|gho_|ghs_|sk-|xox[baprs]-)[A-Za-z0-9_\-]{8,}",
        r"[\w.+-]+@[\w-]+\.[\w.]{2,}",
        r"(?i)\b(?:password|passwd|secret|token|api[_-]?key)\s*[=:]\s*\S{6,}",
    ];

    let mut out = text.to_string();
    let mut changed = false;
    for p in patterns {
        if let Ok(re) = Regex::new(p) {
            if re.is_match(&out) {
                out = re.replace_all(&out, "«已脱敏»").to_string();
                changed = true;
            }
        }
    }
    (out, changed)
}

/// Apply redaction only when the config asks for it.
pub fn maybe_redact(cfg: &Config, text: &str) -> (String, bool) {
    if cfg.redact_output {
        redact(text)
    } else {
        (text.to_string(), false)
    }
}

/// Suffix appended to deliveries that are not channel-visible.
pub fn visibility_note(visibility: &str) -> &'static str {
    match visibility {
        PRIVATE => "\n（该结论仅发送给提问者）",
        RESTRICTED => "\n（该频道结论受限，仅发送给提问者）",
        _ => "",
    }
}
