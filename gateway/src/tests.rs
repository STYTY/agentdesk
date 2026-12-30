use super::*;

fn demo() -> Config {
    toml::from_str(include_str!("../gateway.toml")).unwrap()
}

#[test]
fn defaults_are_offline_and_authenticated() {
    let config = demo();
    assert_eq!(config.validate(), Ok(()));
    assert_eq!(config.server.max_data_policy, "local");
    assert!(config
        .channels
        .iter()
        .filter(|c| c.enabled)
        .all(|c| c.protocol == "mock"))
}
#[test]
fn no_anonymous_or_public_listener() {
    let mut config = demo();
    config.server.auth_required = false;
    assert!(config.validate().is_err());
    config.server.auth_required = true;
    config.server.host = "0.0.0.0".parse().unwrap();
    assert!(config.validate().is_err());
}
#[test]
fn invalid_routes_fail_before_start() {
    let mut config = demo();
    config.routes[0].mode = "external-agent".into();
    assert!(config.validate().is_err());
    config.routes[0].mode = "inference".into();
    config.routes[0].targets = vec!["absent/text".into()];
    assert_eq!(config.validate(), Err("unknown_deployment"));
}
#[test]
fn deployment_prefix_is_preserved() {
    let mut cfg = demo();
    let c = &mut cfg.channels[0];
    c.protocol = "openai-chat".into();
    c.connection = Some(config::Connection {
        base_url: "http://127.0.0.1:8080/tenant/v1/".into(),
        path: None,
        method: None,
        connect_timeout_ms: None,
    });
    assert_eq!(
        c.endpoint().unwrap(),
        "http://127.0.0.1:8080/tenant/v1/chat/completions"
    );
    c.connection.as_mut().unwrap().base_url = "https://example.invalid/v1".into();
    assert!(c.endpoint().is_err());
    c.trust = "external".into();
    assert!(c.endpoint().is_ok());
    c.connection.as_mut().unwrap().base_url = "http://example.invalid/v1".into();
    assert!(c.endpoint().is_err());
}
#[test]
fn caller_cannot_route_local_data_off_machine() {
    let mut cfg = demo();
    let c = &mut cfg.channels[0];
    c.trust = "external".into();
    let input: Input =
        serde_json::from_value(json!({"model":"demo","messages":[{"role":"user","content":"hi"}]}))
            .unwrap();
    assert!(!compatible(c, &c.deployments[0], &input))
}

#[test]
fn reject_mock_in_production_fallback() {
    let mut config = demo();
    config.routes[0].targets.push("other/text".into());
    assert_eq!(config.validate(), Err("mock_cannot_be_fallback"));
}
