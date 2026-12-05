//! OpenCode's Go gateway refuses any inference request that does not carry an
//! `x-opencode-session` header: it answers 400 `MissingSessionID` before it
//! routes the call. The value only has to be stable for one client, so one id
//! per app run is enough -- it is not a secret and never means anything
//! outside that request.

use std::sync::OnceLock;

const HOST: &str = "opencode.ai";
const GO_PATH: &str = "/zen/go/";
const HEADER: &str = "x-opencode-session";

/// True when `base_url` names the Go gateway. The paid Zen endpoint shares the
/// host and does not want this header, so the path has to match too.
pub(super) fn is_go_gateway(base_url: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(base_url) else {
        return false;
    };
    let host_matches = url.host_str().is_some_and(|host| {
        let host = host.trim_end_matches('.').to_ascii_lowercase();
        host == HOST || host.ends_with(&format!(".{HOST}"))
    });
    host_matches && url.path().contains(GO_PATH)
}

/// Add the session header when the request is headed for the Go gateway.
pub(super) fn apply(
    request: reqwest::RequestBuilder,
    base_url: &str,
) -> reqwest::RequestBuilder {
    if is_go_gateway(base_url) {
        request.header(HEADER, session_id())
    } else {
        request
    }
}

fn session_id() -> &'static str {
    static ID: OnceLock<String> = OnceLock::new();
    ID.get_or_init(|| uuid::Uuid::new_v4().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognises_go_gateway_urls() {
        assert!(is_go_gateway("https://opencode.ai/zen/go/v1"));
        assert!(is_go_gateway("https://opencode.ai/zen/go/v1/chat/completions"));
        assert!(is_go_gateway("https://OpenCode.ai./zen/go/v1"));
    }

    #[test]
    fn leaves_other_endpoints_alone() {
        assert!(!is_go_gateway("https://opencode.ai/zen/v1"));
        assert!(!is_go_gateway("https://api.openai.com/v1"));
        assert!(!is_go_gateway("https://notopencode.ai/zen/go/v1"));
        assert!(!is_go_gateway("not a url"));
    }

    #[test]
    fn session_id_is_stable_and_unique_platform_id() {
        assert_eq!(session_id(), session_id());
        assert_eq!(session_id().len(), 36);
    }
}
