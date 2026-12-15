pub mod core;

#[cfg(not(test))]
mod napi_bindings {
    use crate::core;
    use napi_derive::napi;

    #[napi]
    pub fn superapp_fast_version() -> String {
        env!("CARGO_PKG_VERSION").to_string()
    }

    #[napi]
    pub fn validate_kit_fast_json(kit_dir: String) -> napi::Result<String> {
        let out = core::validate_kit_fast(&kit_dir);
        serde_json::to_string(&out)
            .map_err(|e| napi::Error::from_reason(format!("serialize error: {e}")))
    }

    #[napi]
    pub fn validate_registry_bulk_json(
        entries_json: String,
        schema_json: String,
    ) -> napi::Result<String> {
        let errs = core::validate_registry_bulk(&entries_json, &schema_json)
            .map_err(napi::Error::from_reason)?;
        serde_json::to_string(&errs)
            .map_err(|e| napi::Error::from_reason(format!("serialize error: {e}")))
    }

    #[napi]
    pub fn scan_secrets_json(text: String) -> napi::Result<String> {
        let findings = core::scan_secrets_detailed(&text);
        serde_json::to_string(&findings)
            .map_err(|e| napi::Error::from_reason(format!("serialize error: {e}")))
    }

    #[napi]
    pub fn redact_secrets_text(text: String) -> String {
        core::redact_secrets_text(&text)
    }

    #[napi]
    pub fn merge_config_deterministic_json(
        config_json: String,
        entries_json: String,
        force: bool,
    ) -> napi::Result<String> {
        let cfg: serde_json::Value = serde_json::from_str(&config_json)
            .map_err(|e| napi::Error::from_reason(format!("invalid config json: {e}")))?;
        let entries: serde_json::Value = serde_json::from_str(&entries_json)
            .map_err(|e| napi::Error::from_reason(format!("invalid entries json: {e}")))?;
        let res = core::merge_config_deterministic(cfg, entries, force)
            .map_err(napi::Error::from_reason)?;
        serde_json::to_string(&res)
            .map_err(|e| napi::Error::from_reason(format!("serialize error: {e}")))
    }

    #[napi]
    pub fn resolve_stacks_fast_json(
        registry_json: String,
        stacks_json: String,
        requested_json: String,
    ) -> napi::Result<String> {
        let reg: serde_json::Value = serde_json::from_str(&registry_json)
            .map_err(|e| napi::Error::from_reason(format!("invalid registry json: {e}")))?;
        let stacks: serde_json::Value = serde_json::from_str(&stacks_json)
            .map_err(|e| napi::Error::from_reason(format!("invalid stacks json: {e}")))?;
        let req: Vec<String> = serde_json::from_str(&requested_json)
            .map_err(|e| napi::Error::from_reason(format!("invalid requested json: {e}")))?;
        let res = core::resolve_stacks_fast(&reg, &stacks, &req)
            .map_err(napi::Error::from_reason)?;
        serde_json::to_string(&res)
            .map_err(|e| napi::Error::from_reason(format!("serialize error: {e}")))
    }

    #[napi]
    pub fn resolve_stacks_from_kit_json(
        kit_dir: String,
        requested_json: String,
    ) -> napi::Result<String> {
        let req: Vec<String> = serde_json::from_str(&requested_json)
            .map_err(|e| napi::Error::from_reason(format!("invalid requested json: {e}")))?;
        let res = core::resolve_stacks_from_kit(&kit_dir, &req)
            .map_err(napi::Error::from_reason)?;
        serde_json::to_string(&res)
            .map_err(|e| napi::Error::from_reason(format!("serialize error: {e}")))
    }
}
