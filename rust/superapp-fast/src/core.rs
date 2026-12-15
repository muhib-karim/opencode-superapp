use regex::{Regex, RegexSet};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::OnceLock;
use std::thread;

const FORBIDDEN_MERGE_KEYS: &[&str] = &["__proto__", "prototype", "servers", "timeout"];
const RESERVED_IDS: &[&str] = &["servers", "timeout"];

const SECRET_SPECS: &[(&str, &str)] = &[
    ("GitHub token", r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}"),
    ("GitHub fine-grained token", r"\bgithub_pat_[A-Za-z0-9_]{20,}"),
    ("Slack token", r"\bxox[abeoprs]-[A-Za-z0-9-]{10,}"),
    ("AWS access key id", r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b"),
    ("Stripe live key", r"\b(?:sk|rk)_live_[A-Za-z0-9]{10,}"),
    ("sk- API key", r"\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}"),
    ("GitLab token", r"\bglpat-[A-Za-z0-9_-]{20,}"),
    ("private key", r"-----BEGIN [A-Z ]*PRIVATE KEY-----"),
    ("npm token", r"\bnpm_[A-Za-z0-9]{30,}"),
    ("PyPI token", r"\bpypi-[A-Za-z0-9_-]{32,}"),
    ("Google API key", r"\bAIza[0-9A-Za-z_-]{35}\b"),
    ("JWT token", r"\beyJ[A-Za-z0-9_-]{15,}\.eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}\b"),
];

struct CompiledSecrets {
    set: RegexSet,
    regexes: Vec<(&'static str, Regex)>,
}

fn secret_engine() -> &'static CompiledSecrets {
    static ENGINE: OnceLock<CompiledSecrets> = OnceLock::new();
    ENGINE.get_or_init(|| {
        let pats: Vec<&str> = SECRET_SPECS.iter().map(|(_, p)| *p).collect();
        let set = RegexSet::new(&pats).expect("valid static secret regexes");
        let regexes = SECRET_SPECS
            .iter()
            .map(|(label, pat)| (*label, Regex::new(pat).expect("valid regex")))
            .collect();
        CompiledSecrets { set, regexes }
    })
}

fn credential_name_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)TOKEN|KEY|SECRET|PASS|AUTH|CREDENTIAL").unwrap())
}

fn shell_placeholder_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"\$\{[^}]*\}|\$[A-Za-z_][A-Za-z0-9_]*|%[A-Za-z_][A-Za-z0-9_]*%").unwrap()
    })
}

fn env_placeholder_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\{env:([^}]*)\}").unwrap())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SecretFinding {
    pub kind: String,
    pub start: usize,
    pub end: usize,
}

/// Single-pass linear-time DFA secret-leak scanner.
pub fn scan_secrets_kinds(text: &str) -> Vec<&'static str> {
    let eng = secret_engine();
    eng.set
        .matches(text)
        .into_iter()
        .map(|idx| SECRET_SPECS[idx].0)
        .collect()
}

pub fn scan_secrets_detailed(text: &str) -> Vec<SecretFinding> {
    let eng = secret_engine();
    let matched = eng.set.matches(text);
    if !matched.matched_any() {
        return Vec::new();
    }
    let mut findings = Vec::new();
    for idx in matched.into_iter() {
        let (label, re) = &eng.regexes[idx];
        for m in re.find_iter(text) {
            findings.push(SecretFinding {
                kind: (*label).to_string(),
                start: m.start(),
                end: m.end(),
            });
        }
    }
    findings.sort_by_key(|f| (f.start, f.end));
    findings
}

/// Single-pass linear-time redactor: scans once via RegexSet, collects spans, and writes output in one allocation.
pub fn redact_secrets_text(text: &str) -> String {
    let eng = secret_engine();
    let matched = eng.set.matches(text);
    if !matched.matched_any() {
        return text.to_string();
    }
    let mut spans: Vec<(usize, usize, &'static str)> = Vec::new();
    for idx in matched.into_iter() {
        let (label, re) = &eng.regexes[idx];
        for m in re.find_iter(text) {
            spans.push((m.start(), m.end(), *label));
        }
    }
    if spans.is_empty() {
        return text.to_string();
    }
    spans.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| b.1.cmp(&a.1)));

    let mut out = String::with_capacity(text.len());
    let mut cursor = 0usize;
    for (start, end, label) in spans {
        if start < cursor {
            continue;
        }
        out.push_str(&text[cursor..start]);
        out.push_str("[REDACTED:");
        out.push_str(label);
        out.push(']');
        cursor = end;
    }
    out.push_str(&text[cursor..]);
    out
}

/// Canonical order-insensitive JSON string for deterministic deep comparison.
pub fn canonical_json(v: &Value) -> String {
    match v {
        Value::Null => "null".to_string(),
        Value::Bool(b) => if *b { "true" } else { "false" }.to_string(),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                i.to_string()
            } else if let Some(u) = n.as_u64() {
                u.to_string()
            } else if let Some(f) = n.as_f64() {
                if f.fract() == 0.0 && f.abs() < (i64::MAX as f64) {
                    (f as i64).to_string()
                } else {
                    n.to_string()
                }
            } else {
                n.to_string()
            }
        }
        Value::String(s) => serde_json::to_string(s).unwrap_or_default(),
        Value::Array(arr) => {
            let mut out = String::from("[");
            for (i, item) in arr.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&canonical_json(item));
            }
            out.push(']');
            out
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let mut out = String::from("{");
            for (i, k) in keys.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(k).unwrap_or_default());
                out.push(':');
                out.push_str(&canonical_json(&map[*k]));
            }
            out.push('}');
            out
        }
    }
}

pub fn same_json(a: &Value, b: &Value) -> bool {
    canonical_json(a) == canonical_json(b)
}

// ── Compiled Draft-07 Schema Subset Validator (fail-closed) ──────────────────

const ANNOTATIONS: &[&str] = &[
    "$schema",
    "$id",
    "$comment",
    "title",
    "description",
    "default",
    "examples",
];
const KEYWORDS: &[&str] = &[
    "type",
    "enum",
    "const",
    "pattern",
    "minLength",
    "minItems",
    "uniqueItems",
    "items",
    "required",
    "properties",
    "additionalProperties",
    "propertyNames",
    "minProperties",
];
const TYPES: &[&str] = &["null", "boolean", "object", "array", "number", "integer", "string"];

#[derive(Debug)]
pub enum AdditionalProps {
    Any,
    False,
    Schema(Box<CompiledSchema>),
}

#[derive(Debug)]
pub struct CompiledSchema {
    pub types: Option<Vec<String>>,
    pub enum_canon: Option<Vec<(String, Value)>>,
    pub const_canon: Option<(String, Value)>,
    pub min_length: Option<usize>,
    pub pattern: Option<(String, Regex)>,
    pub min_items: Option<usize>,
    pub unique_items: bool,
    pub items: Option<Box<CompiledSchema>>,
    pub required: Vec<String>,
    pub min_properties: Option<usize>,
    pub properties: HashMap<String, CompiledSchema>,
    pub additional_properties: AdditionalProps,
    pub property_names: Option<Box<CompiledSchema>>,
}

impl CompiledSchema {
    pub fn compile(raw: &Value, at: &str) -> Result<Self, Vec<String>> {
        let mut problems = Vec::new();
        let compiled = Self::compile_inner(raw, at, &mut problems);
        if !problems.is_empty() {
            return Err(problems);
        }
        Ok(compiled.expect("compiled without problems"))
    }

    fn compile_inner(raw: &Value, at: &str, problems: &mut Vec<String>) -> Option<Self> {
        let Some(obj) = raw.as_object() else {
            problems.push(format!("{at}: schema must be an object"));
            return None;
        };
        for key in obj.keys() {
            if !KEYWORDS.contains(&key.as_str()) && !ANNOTATIONS.contains(&key.as_str()) {
                problems.push(format!("{at}: unsupported keyword \"{key}\""));
            }
        }
        let mut types = None;
        if let Some(t_val) = obj.get("type") {
            let mut list = Vec::new();
            match t_val {
                Value::String(s) => {
                    if !TYPES.contains(&s.as_str()) {
                        problems.push(format!("{at}/type: unknown type \"{}\"", s));
                    } else {
                        list.push(s.clone());
                    }
                }
                Value::Array(arr) => {
                    for item in arr {
                        match item.as_str() {
                            Some(s) if TYPES.contains(&s) => list.push(s.to_string()),
                            _ => problems.push(format!("{at}/type: unknown type {item}")),
                        }
                    }
                }
                _ => problems.push(format!("{at}/type: unknown type {t_val}")),
            }
            types = Some(list);
        }

        let mut enum_canon = None;
        if let Some(e_val) = obj.get("enum") {
            if let Some(arr) = e_val.as_array() {
                enum_canon = Some(arr.iter().map(|v| (canonical_json(v), v.clone())).collect());
            } else {
                problems.push(format!("{at}/enum: must be an array"));
            }
        }

        let const_canon = obj.get("const").map(|v| (canonical_json(v), v.clone()));
        let min_length = obj.get("minLength").and_then(|v| v.as_u64()).map(|n| n as usize);
        let min_items = obj.get("minItems").and_then(|v| v.as_u64()).map(|n| n as usize);
        let min_properties = obj
            .get("minProperties")
            .and_then(|v| v.as_u64())
            .map(|n| n as usize);
        let unique_items = obj
            .get("uniqueItems")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        let mut pattern = None;
        if let Some(p_val) = obj.get("pattern") {
            if let Some(pat_str) = p_val.as_str() {
                match Regex::new(pat_str) {
                    Ok(re) => pattern = Some((pat_str.to_string(), re)),
                    Err(_) => problems.push(format!("{at}/pattern: invalid regular expression")),
                }
            } else {
                problems.push(format!("{at}/pattern: invalid regular expression"));
            }
        }

        let mut required = Vec::new();
        if let Some(req_val) = obj.get("required") {
            if let Some(arr) = req_val.as_array() {
                if arr.iter().all(|v| v.is_string()) {
                    required = arr
                        .iter()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .collect();
                } else {
                    problems.push(format!("{at}/required: must be an array of strings"));
                }
            } else {
                problems.push(format!("{at}/required: must be an array of strings"));
            }
        }

        let mut properties = HashMap::new();
        if let Some(props_val) = obj.get("properties") {
            if let Some(props_obj) = props_val.as_object() {
                for (k, sub) in props_obj {
                    if let Some(sub_c) = Self::compile_inner(sub, &format!("{at}/properties/{k}"), problems) {
                        properties.insert(k.clone(), sub_c);
                    }
                }
            } else {
                problems.push(format!("{at}/properties: must be an object"));
            }
        }

        let items = obj
            .get("items")
            .and_then(|sub| Self::compile_inner(sub, &format!("{at}/items"), problems))
            .map(Box::new);

        let property_names = obj
            .get("propertyNames")
            .and_then(|sub| Self::compile_inner(sub, &format!("{at}/propertyNames"), problems))
            .map(Box::new);

        let additional_properties = match obj.get("additionalProperties") {
            None | Some(Value::Bool(true)) => AdditionalProps::Any,
            Some(Value::Bool(false)) => AdditionalProps::False,
            Some(sub) => Self::compile_inner(sub, &format!("{at}/additionalProperties"), problems)
                .map(|c| AdditionalProps::Schema(Box::new(c)))
                .unwrap_or(AdditionalProps::Any),
        };

        Some(CompiledSchema {
            types,
            enum_canon,
            const_canon,
            min_length,
            pattern,
            min_items,
            unique_items,
            items,
            required,
            min_properties,
            properties,
            additional_properties,
            property_names,
        })
    }

    pub fn validate(&self, value: &Value, path: &str, errors: &mut Vec<String>) {
        if let Some(ref types) = self.types {
            let actual = json_type_of(value);
            let ok = types
                .iter()
                .any(|t| actual == t || (t == "number" && actual == "integer"));
            if !ok {
                errors.push(format!("{path}: expected {}, got {actual}", types.join("|")));
                return;
            }
        }
        if let Some(ref enums) = self.enum_canon {
            let vc = canonical_json(value);
            if !enums.iter().any(|(ec, _)| ec == &vc) {
                let list: Vec<&Value> = enums.iter().map(|(_, v)| v).collect();
                errors.push(format!(
                    "{path}: {} not in {}",
                    serde_json::to_string(value).unwrap_or_default(),
                    serde_json::to_string(&list).unwrap_or_default()
                ));
            }
        }
        if let Some((ref cc, ref cv)) = self.const_canon {
            if canonical_json(value) != *cc {
                errors.push(format!(
                    "{path}: must be {}",
                    serde_json::to_string(cv).unwrap_or_default()
                ));
            }
        }
        if let Some(s) = value.as_str() {
            if let Some(min_len) = self.min_length {
                // JS string.length counts UTF-16 code units
                if s.encode_utf16().count() < min_len {
                    errors.push(format!("{path}: shorter than {min_len}"));
                }
            }
            if let Some((ref pat, ref re)) = self.pattern {
                if !re.is_match(s) {
                    errors.push(format!("{path}: does not match {pat}"));
                }
            }
        }
        if let Some(arr) = value.as_array() {
            if let Some(min_items) = self.min_items {
                if arr.len() < min_items {
                    errors.push(format!("{path}: fewer than {min_items} items"));
                }
            }
            if self.unique_items {
                let mut seen = HashSet::with_capacity(arr.len());
                for (i, item) in arr.iter().enumerate() {
                    let key = canonical_json(item);
                    if !seen.insert(key.clone()) {
                        errors.push(format!("{path}[{i}]: duplicate item {key}"));
                    }
                }
            }
            if let Some(ref item_schema) = self.items {
                for (i, item) in arr.iter().enumerate() {
                    item_schema.validate(item, &format!("{path}[{i}]"), errors);
                }
            }
        }
        if let Some(obj) = value.as_object() {
            for req in &self.required {
                if !obj.contains_key(req) {
                    errors.push(format!("{path}: missing required \"{req}\""));
                }
            }
            if let Some(min_props) = self.min_properties {
                if obj.len() < min_props {
                    errors.push(format!("{path}: fewer than {min_props} properties"));
                }
            }
            for (k, v) in obj {
                if let Some(ref pn) = self.property_names {
                    pn.validate(
                        &Value::String(k.clone()),
                        &format!("{path}{{{}}}", serde_json::to_string(k).unwrap_or_default()),
                        errors,
                    );
                }
                if let Some(sub) = self.properties.get(k) {
                    sub.validate(v, &format!("{path}.{k}"), errors);
                } else {
                    match &self.additional_properties {
                        AdditionalProps::Any => {}
                        AdditionalProps::False => {
                            errors.push(format!("{path}: unexpected property \"{k}\""));
                        }
                        AdditionalProps::Schema(sub) => {
                            sub.validate(v, &format!("{path}.{k}"), errors);
                        }
                    }
                }
            }
        }
    }
}

fn json_type_of(v: &Value) -> &'static str {
    match v {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
        Value::String(_) => "string",
        Value::Number(n) => {
            if n.is_i64() || n.is_u64() || n.as_f64().is_some_and(|f| f.fract() == 0.0) {
                "integer"
            } else {
                "number"
            }
        }
    }
}

pub fn project_entry(r: &Map<String, Value>) -> Value {
    let mut e = Map::new();
    e.insert("enabled".into(), Value::Bool(true));
    let typ = r.get("type").and_then(|v| v.as_str()).unwrap_or("");
    e.insert("type".into(), Value::String(typ.into()));
    if typ == "local" {
        if let Some(cmd) = r.get("command") {
            e.insert("command".into(), cmd.clone());
        }
        if let Some(env_obj) = r.get("environment").and_then(|v| v.as_object()) {
            if !env_obj.is_empty() {
                e.insert("environment".into(), Value::Object(env_obj.clone()));
            }
        }
    } else {
        if let Some(url) = r.get("url") {
            e.insert("url".into(), url.clone());
        }
        if let Some(hdrs) = r.get("headers").and_then(|v| v.as_object()) {
            if !hdrs.is_empty() {
                e.insert("headers".into(), Value::Object(hdrs.clone()));
            }
        }
        if let Some(oauth) = r.get("oauth") {
            e.insert("oauth".into(), oauth.clone());
        }
    }
    Value::Object(e)
}

pub fn entry_rule_errors(r: &Map<String, Value>) -> Vec<String> {
    let mut errors = Vec::new();
    let id = r.get("id").and_then(|v| v.as_str()).unwrap_or("");
    if RESERVED_IDS.contains(&id) {
        errors.push(format!("{id}: id is reserved by OpenCode under \"mcp\""));
    }
    let expected_prefix = format!("{id}_*");
    let got_prefix = r.get("toolsPrefix");
    if got_prefix.and_then(|v| v.as_str()) != Some(expected_prefix.as_str()) {
        errors.push(format!(
            "{id}: toolsPrefix must be \"{expected_prefix}\" (OpenCode names tools <server>_<tool>), got {}",
            got_prefix
                .map(|v| serde_json::to_string(v).unwrap_or_default())
                .unwrap_or_else(|| "undefined".into())
        ));
    }

    let typ = r.get("type").and_then(|v| v.as_str()).unwrap_or("");
    if typ == "local" {
        if !r.get("command").is_some_and(|v| v.is_array()) {
            errors.push(format!("{id}: local needs command[]"));
        }
        for k in ["url", "headers", "oauth"] {
            if r.contains_key(k) {
                errors.push(format!("{id}: local server must not set {k}"));
            }
        }
        if let Some(cmd) = r.get("command").and_then(|v| v.as_array()) {
            if cmd.first().and_then(|v| v.as_str()) == Some("npx") {
                let mut has_yes = false;
                for arg in cmd.iter().skip(1) {
                    let Some(s) = arg.as_str() else { break };
                    if !s.starts_with('-') {
                        break;
                    }
                    if s == "-y" || s == "--yes" {
                        has_yes = true;
                    }
                }
                if !has_yes {
                    errors.push(format!(
                        "{id}: npx must be given -y (or --yes) before the package, or it can hang waiting for \"Ok to proceed?\" in a non-interactive OpenCode session"
                    ));
                }
            }
        }
    }
    if typ == "remote" {
        if !r.get("url").and_then(|v| v.as_str()).is_some_and(|s| !s.is_empty()) {
            errors.push(format!("{id}: remote needs url"));
        }
        for k in ["command", "environment"] {
            if r.contains_key(k) {
                errors.push(format!("{id}: remote server must not set {k}"));
            }
        }
        if r.get("oauth") == Some(&Value::Bool(true)) {
            errors.push(format!(
                "{id}: oauth must be false or an object (OpenCode has no \"oauth\": true)"
            ));
        }
    }

    let mut strings: Vec<(String, &str, Option<&str>)> = Vec::new();
    if let Some(cmd) = r.get("command").and_then(|v| v.as_array()) {
        for (i, v) in cmd.iter().enumerate() {
            if let Some(s) = v.as_str() {
                strings.push((format!("command[{i}]"), s, None));
            }
        }
    }
    if let Some(env_obj) = r.get("environment").and_then(|v| v.as_object()) {
        for (k, v) in env_obj {
            if let Some(s) = v.as_str() {
                strings.push((format!("environment.{k}"), s, Some(k.as_str())));
            }
        }
    }
    if let Some(u) = r.get("url").and_then(|v| v.as_str()) {
        strings.push(("url".into(), u, None));
    }
    if let Some(hdrs) = r.get("headers").and_then(|v| v.as_object()) {
        for (k, v) in hdrs {
            if let Some(s) = v.as_str() {
                strings.push((format!("headers.{k}"), s, Some(k.as_str())));
            }
        }
    }

    let env_vars_arr = r.get("envVars").and_then(|v| v.as_array());
    let mut declared: HashSet<String> = HashSet::new();
    let mut declared_list: Vec<String> = Vec::new();
    if let Some(arr) = env_vars_arr {
        for item in arr {
            if let Some(name) = item
                .as_object()
                .and_then(|o| o.get("name"))
                .and_then(|v| v.as_str())
            {
                if declared.insert(name.to_string()) {
                    declared_list.push(name.to_string());
                }
            }
        }
    }

    let shell_re = shell_placeholder_re();
    let env_re = env_placeholder_re();
    let cred_re = credential_name_re();
    let mut used: HashSet<String> = HashSet::new();

    for (where_str, val, key_opt) in strings {
        if shell_re.is_match(val) {
            errors.push(format!(
                "{id}: {where_str} uses a shell-style placeholder; OpenCode only expands {{env:VAR}}"
            ));
        }
        let mut found_env = false;
        for cap in env_re.captures_iter(val) {
            if let Some(m) = cap.get(1) {
                found_env = true;
                let name = m.as_str();
                used.insert(name.to_string());
                if !declared.contains(name) {
                    errors.push(format!(
                        "{id}: {where_str} references {{env:{name}}}, which is not declared in envVars"
                    ));
                }
            }
        }
        if let Some(k) = key_opt {
            if !found_env && cred_re.is_match(k) {
                errors.push(format!(
                    "{id}: {where_str} holds a literal value; credentials must be {{env:VAR}} placeholders"
                ));
            }
        }
    }

    for name in &declared_list {
        if !used.contains(name) {
            errors.push(format!(
                "{id}: envVars declares {name}, but nothing references {{env:{name}}}"
            ));
        }
    }
    if let Some(arr) = env_vars_arr {
        if declared.len() != arr.len() {
            errors.push(format!("{id}: envVars has duplicate names"));
        }
    }

    errors
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KitStats {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub servers: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub templates: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stacks: Option<BTreeMap<String, usize>>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidateKitOutput {
    pub errors: Vec<String>,
    pub stats: KitStats,
}

fn read_json_file(path: &Path, label: &str, errors: &mut Vec<String>) -> Option<(String, Value)> {
    match fs::read_to_string(path) {
        Err(e) => {
            if e.kind() == std::io::ErrorKind::NotFound {
                errors.push(format!("{label}: file is missing"));
            } else {
                errors.push(format!("{label}: invalid JSON ({e})"));
            }
            None
        }
        Ok(text) => match serde_json::from_str::<Value>(&text) {
            Ok(val) => Some((text, val)),
            Err(e) => {
                errors.push(format!("{label}: invalid JSON ({e})"));
                None
            }
        },
    }
}

fn list_json_files(dir: &Path, label: &str, errors: &mut Vec<String>) -> Vec<String> {
    match fs::read_dir(dir) {
        Err(_) => {
            errors.push(format!("{label}/: directory is missing"));
            Vec::new()
        }
        Ok(rd) => {
            let mut files: Vec<String> = rd
                .flatten()
                .filter_map(|e| e.file_name().into_string().ok())
                .filter(|name| name.ends_with(".json"))
                .collect();
            files.sort();
            files
        }
    }
}

/// Parallel full kit validator matching `scripts/lib/registry.mjs` `validateKit()`.
pub fn validate_kit_fast(kit_dir: &str) -> ValidateKitOutput {
    let kit = Path::new(kit_dir);
    let mut errors = Vec::new();
    let empty_stats = KitStats {
        servers: None,
        local: None,
        remote: None,
        templates: None,
        stacks: None,
    };

    let reg_schema = read_json_file(
        &kit.join("schema").join("registry.schema.json"),
        "schema/registry.schema.json",
        &mut errors,
    )
    .and_then(|(_, v)| CompiledSchema::compile(&v, "#").ok());

    let cfg_schema = read_json_file(
        &kit.join("schema").join("config.schema.json"),
        "schema/config.schema.json",
        &mut errors,
    )
    .and_then(|(_, v)| CompiledSchema::compile(&v, "#").ok());

    let Some((reg_text, reg_val)) = read_json_file(&kit.join("registry.json"), "registry.json", &mut errors) else {
        return ValidateKitOutput {
            errors,
            stats: empty_stats,
        };
    };

    if let Some(ref rs) = reg_schema {
        rs.validate(&reg_val, "registry", &mut errors);
    }
    let Some(reg_arr) = reg_val.as_array() else {
        return ValidateKitOutput {
            errors,
            stats: empty_stats,
        };
    };
    for kind in scan_secrets_kinds(&reg_text) {
        errors.push(format!("registry.json: appears to contain a literal secret ({kind})"));
    }

    let mut by_id: HashMap<String, &Map<String, Value>> = HashMap::with_capacity(reg_arr.len());
    let mut id_order: Vec<String> = Vec::with_capacity(reg_arr.len());
    let mut local_count = 0usize;
    let mut remote_count = 0usize;

    for item in reg_arr {
        if let Some(obj) = item.as_object() {
            if let Some(id) = obj.get("id").and_then(|v| v.as_str()) {
                if by_id.contains_key(id) {
                    errors.push(format!("duplicate id {id}"));
                } else {
                    id_order.push(id.to_string());
                }
                by_id.insert(id.to_string(), obj);
                match obj.get("type").and_then(|v| v.as_str()) {
                    Some("local") => local_count += 1,
                    Some("remote") => remote_count += 1,
                    _ => {}
                }
            }
        }
    }

    // Parallel template reads & checks
    let tpl_results: Vec<(String, Vec<String>, Option<Value>)> = thread::scope(|s| {
        let workers = thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4)
            .clamp(2, 8);
        let chunk_size = id_order.len().div_ceil(workers).max(1);
        let cfg_ref = cfg_schema.as_ref();
        let by_id_ref = &by_id;
        let mut handles = Vec::new();
        for chunk in id_order.chunks(chunk_size) {
            handles.push(s.spawn(move || {
                let mut local_res = Vec::with_capacity(chunk.len());
                for id in chunk {
                    let r = by_id_ref[id];
                    let mut errs = entry_rule_errors(r);
                    let rel = format!("templates/{id}.json");
                    let tpl_path = kit.join("templates").join(format!("{id}.json"));
                    if !tpl_path.exists() {
                        errs.push(format!("{id}: missing {rel}"));
                        local_res.push((id.clone(), errs, None));
                        continue;
                    }
                    let Some((tpl_text, tpl_val)) = read_json_file(&tpl_path, &rel, &mut errs) else {
                        local_res.push((id.clone(), errs, None));
                        continue;
                    };
                    for kind in scan_secrets_kinds(&tpl_text) {
                        errs.push(format!("{rel}: appears to contain a literal secret ({kind})"));
                    }
                    if let Some(cs) = cfg_ref {
                        cs.validate(&tpl_val, &rel, &mut errs);
                    }
                    let mcp = tpl_val
                        .as_object()
                        .and_then(|o| o.get("mcp"))
                        .and_then(|v| v.as_object());
                    let Some(mcp_obj) = mcp else {
                        errs.push(format!("{id}: template missing mcp.{id}"));
                        local_res.push((id.clone(), errs, None));
                        continue;
                    };
                    let Some(entry_val) = mcp_obj.get(id) else {
                        errs.push(format!("{id}: template missing mcp.{id}"));
                        local_res.push((id.clone(), errs, None));
                        continue;
                    };
                    let Some(entry_obj) = entry_val.as_object() else {
                        errs.push(format!("{id}: template missing mcp.{id}"));
                        local_res.push((id.clone(), errs, None));
                        continue;
                    };
                    for other in mcp_obj.keys() {
                        if other != id {
                            errs.push(format!("{rel}: must define only \"{id}\", found \"{other}\""));
                        }
                    }
                    let e_type = entry_obj.get("type").and_then(|v| v.as_str());
                    let r_type = r.get("type").and_then(|v| v.as_str());
                    if e_type != r_type {
                        errs.push(format!(
                            "{id}: template type {} != registry {}",
                            e_type.unwrap_or("undefined"),
                            r_type.unwrap_or("undefined")
                        ));
                        local_res.push((id.clone(), errs, Some(entry_val.clone())));
                        continue;
                    }
                    let want = project_entry(r);
                    let want_obj = want.as_object().unwrap();
                    for field in ["enabled", "command", "environment", "url", "headers", "oauth"] {
                        let got_f = entry_obj.get(field).unwrap_or(&Value::Null);
                        let want_f = want_obj.get(field).unwrap_or(&Value::Null);
                        if !same_json(got_f, want_f) {
                            errs.push(format!("{id}: template {field} differs from registry.json"));
                        }
                    }
                    local_res.push((id.clone(), errs, Some(entry_val.clone())));
                }
                local_res
            }));
        }
        let mut all = Vec::with_capacity(id_order.len());
        for h in handles {
            if let Ok(mut part) = h.join() {
                all.append(&mut part);
            }
        }
        all
    });

    let mut template_entries: HashMap<String, Value> = HashMap::with_capacity(tpl_results.len());
    for (id, mut errs, entry_opt) in tpl_results {
        errors.append(&mut errs);
        if let Some(e) = entry_opt {
            template_entries.insert(id, e);
        }
    }

    let templates = list_json_files(&kit.join("templates"), "templates", &mut errors);
    for f in &templates {
        let stem = &f[..f.len() - 5];
        if !by_id.contains_key(stem) {
            errors.push(format!("templates/{f} has no registry entry"));
        }
    }

    let mut stacks_stats: BTreeMap<String, usize> = BTreeMap::new();
    let mut membership: HashMap<String, Vec<String>> = HashMap::new();
    let stack_files = list_json_files(&kit.join("stacks"), "stacks", &mut errors);
    for f in &stack_files {
        let name = &f[..f.len() - 5];
        let rel = format!("stacks/{f}");
        let Some((st_text, st_val)) = read_json_file(&kit.join("stacks").join(f), &rel, &mut errors) else {
            continue;
        };
        for kind in scan_secrets_kinds(&st_text) {
            errors.push(format!("{rel}: appears to contain a literal secret ({kind})"));
        }
        if let Some(ref cs) = cfg_schema {
            cs.validate(&st_val, &rel, &mut errors);
        }
        let mcp_empty = Map::new();
        let mcp = st_val
            .as_object()
            .and_then(|o| o.get("mcp"))
            .and_then(|v| v.as_object())
            .unwrap_or(&mcp_empty);
        stacks_stats.insert(name.to_string(), mcp.len());
        for (id, entry) in mcp {
            if !by_id.contains_key(id) {
                errors.push(format!("stack {name} references unknown id {id}"));
                continue;
            }
            membership
                .entry(id.clone())
                .or_default()
                .push(name.to_string());
            if let Some(tpl_entry) = template_entries.get(id) {
                if !same_json(entry, tpl_entry) {
                    errors.push(format!("stack {name}: entry {id} differs from templates/{id}.json"));
                }
            }
        }
    }

    for id in &id_order {
        let r = by_id[id];
        let mut listed: Vec<String> = r
            .get("stacks")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();
        listed.sort();
        let mut actual = membership.get(id).cloned().unwrap_or_default();
        actual.sort();
        if listed != actual {
            errors.push(format!(
                "{id}: registry stacks [{}] != stack files [{}]",
                listed.join(", "),
                actual.join(", ")
            ));
        }
    }

    let example_path = kit.join("opencode.example.json");
    if example_path.exists() {
        if let Some((ex_text, ex_val)) =
            read_json_file(&example_path, "opencode.example.json", &mut errors)
        {
            for kind in scan_secrets_kinds(&ex_text) {
                errors.push(format!(
                    "opencode.example.json: appears to contain a literal secret ({kind})"
                ));
            }
            if let Some(mcp) = ex_val
                .as_object()
                .and_then(|o| o.get("mcp"))
                .and_then(|v| v.as_object())
            {
                for (id, entry) in mcp {
                    if let Some(tpl_entry) = template_entries.get(id) {
                        if !same_json(entry, tpl_entry) {
                            errors.push(format!(
                                "opencode.example.json: entry {id} differs from templates/{id}.json"
                            ));
                        }
                    }
                }
            }
        }
    }

    ValidateKitOutput {
        errors,
        stats: KitStats {
            servers: Some(reg_arr.len()),
            local: Some(local_count),
            remote: Some(remote_count),
            templates: Some(templates.len()),
            stacks: Some(stacks_stats),
        },
    }
}

/// Parallel bulk validation for large registries (schema + entry rules).
pub fn validate_registry_bulk(entries_json: &str, schema_json: &str) -> Result<Vec<String>, String> {
    let entries_val: Value =
        serde_json::from_str(entries_json).map_err(|e| format!("invalid entries json: {e}"))?;
    let schema_val: Value =
        serde_json::from_str(schema_json).map_err(|e| format!("invalid schema json: {e}"))?;
    let compiled = CompiledSchema::compile(&schema_val, "#")
        .map_err(|probs| format!("schema error: {}", probs.join("; ")))?;

    let Some(arr) = entries_val.as_array() else {
        let mut errs = Vec::new();
        compiled.validate(&entries_val, "registry", &mut errs);
        return Ok(errs);
    };

    let item_schema = compiled.items.as_deref();
    if arr.len() < 64 || item_schema.is_none() {
        let mut errs = Vec::new();
        compiled.validate(&entries_val, "registry", &mut errs);
        for item in arr {
            if let Some(obj) = item.as_object() {
                errs.extend(entry_rule_errors(obj));
            }
        }
        return Ok(errs);
    }

    let item_s = item_schema.unwrap();
    let workers = thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(2, 8);
    let chunk_size = arr.len().div_ceil(workers);
    let mut all_errors = Vec::new();
    thread::scope(|s| {
        let mut handles = Vec::new();
        for (chunk_idx, chunk) in arr.chunks(chunk_size).enumerate() {
            let base = chunk_idx * chunk_size;
            handles.push(s.spawn(move || {
                let mut errs = Vec::new();
                for (offset, item) in chunk.iter().enumerate() {
                    item_s.validate(item, &format!("registry[{}]", base + offset), &mut errs);
                    if let Some(obj) = item.as_object() {
                        errs.extend(entry_rule_errors(obj));
                    }
                }
                errs
            }));
        }
        for h in handles {
            if let Ok(mut part) = h.join() {
                all_errors.append(&mut part);
            }
        }
    });
    Ok(all_errors)
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeOutput {
    pub config: Value,
    pub added: Vec<String>,
    pub unchanged: Vec<String>,
    pub kept: Vec<String>,
    pub overwritten: Vec<String>,
}

/// Prototype-pollution-safe deterministic JSON config merger matching `mergeServers()`.
pub fn merge_config_deterministic(
    config: Value,
    entries: Value,
    force: bool,
) -> Result<MergeOutput, String> {
    let Value::Object(mut root) = config else {
        return Err("the config root must be a JSON object".into());
    };
    let Value::Object(entries_map) = entries else {
        return Err("entries must be a JSON object".into());
    };
    for k in entries_map.keys() {
        if FORBIDDEN_MERGE_KEYS.contains(&k.as_str()) {
            return Err(format!("forbidden server id '{k}'"));
        }
    }
    let mut mcp = match root.remove("mcp") {
        None => Map::new(),
        Some(Value::Object(m)) => m,
        Some(_) => return Err("\"mcp\" must be a JSON object".into()),
    };
    if mcp.contains_key("servers") {
        return Err(
            "this config uses the newer \"mcp.servers\" layout, which this kit does not write yet; add the servers under mcp.servers by hand (see templates/<id>.json) or with `opencode mcp add`"
                .into(),
        );
    }

    let mut added = Vec::new();
    let mut unchanged = Vec::new();
    let mut kept = Vec::new();
    let mut overwritten = Vec::new();

    for (id, entry) in entries_map {
        match mcp.get(&id) {
            None => {
                added.push(id.clone());
                mcp.insert(id, entry);
            }
            Some(existing) if same_json(existing, &entry) => {
                unchanged.push(id);
            }
            Some(_) if force => {
                overwritten.push(id.clone());
                mcp.insert(id, entry);
            }
            Some(_) => {
                kept.push(id);
            }
        }
    }

    root.insert("mcp".into(), Value::Object(mcp));
    Ok(MergeOutput {
        config: Value::Object(root),
        added,
        unchanged,
        kept,
        overwritten,
    })
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StackResolutionOutput {
    pub server_ids: Vec<String>,
    pub required_env: Vec<(String, String)>,
    pub oauth_ids: Vec<String>,
    pub unknown_stacks: Vec<String>,
}

/// O(1) HashMap stack dependency resolution + env/OAuth aggregation.
pub fn resolve_stacks_fast(
    registry_val: &Value,
    stacks_val: &Value,
    requested_stacks: &[String],
) -> Result<StackResolutionOutput, String> {
    let reg_arr = registry_val
        .as_array()
        .ok_or_else(|| "registry must be an array".to_string())?;
    let stacks_obj = stacks_val
        .as_object()
        .ok_or_else(|| "stacks must be an object".to_string())?;

    let mut by_id: HashMap<&str, &Map<String, Value>> = HashMap::with_capacity(reg_arr.len());
    for item in reg_arr {
        if let Some(obj) = item.as_object() {
            if let Some(id) = obj.get("id").and_then(|v| v.as_str()) {
                by_id.insert(id, obj);
            }
        }
    }

    let mut seen_ids: HashSet<String> = HashSet::new();
    let mut server_ids = Vec::new();
    let mut unknown_stacks = Vec::new();

    for name in requested_stacks {
        match stacks_obj.get(name).and_then(|v| v.as_array()) {
            None => unknown_stacks.push(name.clone()),
            Some(members) => {
                for m in members {
                    if let Some(id) = m.as_str() {
                        if seen_ids.insert(id.to_string()) {
                            server_ids.push(id.to_string());
                        }
                    }
                }
            }
        }
    }

    let mut env_seen: HashMap<String, usize> = HashMap::new();
    let mut required_env: Vec<(String, String)> = Vec::new();
    let mut oauth_ids: Vec<String> = Vec::new();

    for id in &server_ids {
        if let Some(entry) = by_id.get(id.as_str()) {
            if let Some(evs) = entry.get("envVars").and_then(|v| v.as_array()) {
                for ev in evs {
                    if let Some(eo) = ev.as_object() {
                        if eo.get("required") == Some(&Value::Bool(true)) {
                            if let Some(name) = eo.get("name").and_then(|v| v.as_str()) {
                                let desc = eo
                                    .get("desc")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .to_string();
                                if let Some(&idx) = env_seen.get(name) {
                                    required_env[idx].1 = desc;
                                } else {
                                    env_seen.insert(name.to_string(), required_env.len());
                                    required_env.push((name.to_string(), desc));
                                }
                            }
                        }
                    }
                }
            }
            let is_remote = entry.get("type").and_then(|v| v.as_str()) == Some("remote");
            if is_remote && entry.contains_key("oauth") && entry.get("oauth") != Some(&Value::Bool(false)) {
                oauth_ids.push(id.clone());
            }
        }
    }

    Ok(StackResolutionOutput {
        server_ids,
        required_env,
        oauth_ids,
        unknown_stacks,
    })
}


/// Reads registry.json and requested stacks/*.json directly from disk in Rust and resolves
/// deduplicated server IDs, required env vars, and OAuth targets with zero JS JSON parsing.
pub fn resolve_stacks_from_kit(
    kit_dir: &str,
    requested_stacks: &[String],
) -> Result<StackResolutionOutput, String> {
    let kit = Path::new(kit_dir);
    let reg_text = fs::read_to_string(kit.join("registry.json"))
        .map_err(|e| format!("failed reading registry.json: {e}"))?;
    let reg_val: Value =
        serde_json::from_str(&reg_text).map_err(|e| format!("invalid registry.json: {e}"))?;

    let mut stacks_map = Map::new();
    for name in requested_stacks {
        if stacks_map.contains_key(name) {
            continue;
        }
        if !name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
        {
            continue;
        }
        let path = kit.join("stacks").join(format!("{name}.json"));
        if let Ok(raw) = fs::read_to_string(&path) {
            if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                if let Some(mcp) = val
                    .as_object()
                    .and_then(|o| o.get("mcp"))
                    .and_then(|v| v.as_object())
                {
                    let ids: Vec<Value> = mcp.keys().map(|k| Value::String(k.clone())).collect();
                    stacks_map.insert(name.clone(), Value::Array(ids));
                }
            }
        }
    }
    resolve_stacks_fast(&reg_val, &Value::Object(stacks_map), requested_stacks)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scans_and_redacts_secrets_in_linear_time() {
        // Dynamically assembled test tokens (no contiguous token literals in source)
        let gh = format!("{}_{}", "ghp", "a".repeat(36));
        let aws = format!("{}{}", "AKIA", "Z".repeat(16));
        let text = format!("token={gh} key={aws} benign=hello");
        let kinds = scan_secrets_kinds(&text);
        assert!(kinds.contains(&"GitHub token"));
        assert!(kinds.contains(&"AWS access key id"));
        let redacted = redact_secrets_text(&text);
        assert!(!redacted.contains(&gh));
        assert!(!redacted.contains(&aws));
        assert!(redacted.contains("[REDACTED:GitHub token]"));
    }

    #[test]
    fn merge_blocks_prototype_pollution_and_reserved_keys() {
        let cfg = serde_json::json!({"mcp": {"git": {"enabled": true, "type": "local"}}});
        let evil = serde_json::json!({"__proto__": {"polluted": true}});
        assert!(merge_config_deterministic(cfg.clone(), evil, false).is_err());

        let reserved = serde_json::json!({"servers": {}});
        assert!(merge_config_deterministic(cfg.clone(), reserved, false).is_err());

        let good = serde_json::json!({"fetch": {"enabled": true, "type": "local"}});
        let merged = merge_config_deterministic(cfg, good, false).unwrap();
        assert_eq!(merged.added, vec!["fetch".to_string()]);
    }

    #[test]
    fn schema_enforces_canonical_order_insensitive_equality() {
        let schema = serde_json::json!({
            "type": "array",
            "uniqueItems": true
        });
        let compiled = CompiledSchema::compile(&schema, "#").unwrap();
        let val = serde_json::json!([{"a": 1, "b": 2}, {"b": 2, "a": 1}]);
        let mut errs = Vec::new();
        compiled.validate(&val, "$", &mut errs);
        assert_eq!(errs.len(), 1);
    }
}
