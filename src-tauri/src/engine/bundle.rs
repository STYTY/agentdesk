//! Read completed parser manifests. No executable or URL is taken from a manifest.
use super::{
    attachment::{self, Loaded},
    gate::Gate,
    model::Attachment,
    site::Profile,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::{Duration, SystemTime},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    version: u32,
    package_id: String,
    parser_version: String,
    status: String,
    files: Vec<Product>,
    #[serde(default)]
    errors: Vec<String>,
}
#[derive(Deserialize)]
struct Product {
    path: String,
    source: String,
}
pub struct Plan {
    pub files: Vec<Attachment>,
    pub sources: HashMap<String, String>,
    pub packages: Vec<Value>,
    pub errors: Vec<String>,
}
pub fn expand(ws: &Path, input: Vec<Attachment>, profile: &Profile) -> Result<Plan, String> {
    let mut plan = Plan {
        files: vec![],
        sources: HashMap::new(),
        packages: vec![],
        errors: vec![],
    };
    let mut seen = HashSet::new();
    for att in input {
        if !att.name.ends_with(".agentdesk.json") {
            if seen.insert(att.name.clone()) {
                plan.files.push(att)
            }
            continue;
        }
        let path = attachment::resolve_log_path(ws, &att.path)?;
        if path.metadata().map_err(|e| e.to_string())?.len() > 1024 * 1024 {
            return Err("日志包清单超过 1 MiB".into());
        }
        let raw = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
        let manifest: Manifest = serde_json::from_str(raw.trim_start_matches('\u{feff}'))
            .map_err(|e| format!("日志包清单无效 {e}"))?;
        if manifest.version != 1
            || !matches!(manifest.status.as_str(), "ready" | "partial")
            || manifest.files.is_empty()
            || manifest.package_id.trim().is_empty()
            || manifest.parser_version.trim().is_empty()
        {
            return Err("日志包未就绪、为空或缺少版本信息".into());
        }
        if manifest.status == "partial" && manifest.errors.is_empty() {
            plan.errors.push(format!("{} 解析不完整", att.name))
        }
        plan.errors.extend(manifest.errors);
        plan.packages.push(json!({"id":manifest.package_id,"parserVersion":manifest.parser_version,"status":manifest.status,"count":manifest.files.len()}));
        let parent = Path::new(&att.name).parent().unwrap_or(Path::new(""));
        for product in manifest.files {
            if !profile.sources.contains_key(&product.source)
                || product.path.contains([':', '\\'])
                || !Path::new(&product.path)
                    .components()
                    .all(|c| matches!(c, std::path::Component::Normal(_)))
                || product.path.is_empty()
                || product.path.ends_with(".agentdesk.json")
            {
                return Err("清单包含未知来源、嵌套清单或无效相对路径".into());
            }
            let name = parent
                .join(product.path)
                .to_string_lossy()
                .replace('\\', "/");
            if !seen.insert(name.clone()) {
                return Err(format!("重复产物 {name}"));
            }
            plan.sources.insert(name.clone(), product.source);
            plan.files.push(Attachment {
                path: format!("logs/{name}"),
                name,
                size_bytes: 0,
                mime: "text/plain".into(),
            });
        }
    }
    if plan.files.len() > 1024 {
        return Err("一次最多 1024 个解析产物，请按设备或时间拆包".into());
    }
    Ok(plan)
}

#[derive(PartialEq)]
struct Key {
    path: PathBuf,
    modified: SystemTime,
    size: u64,
    cap: u64,
    config: String,
    question: String,
}
#[derive(Default)]
pub struct Cache {
    entries: VecDeque<(Key, Loaded)>,
    bytes: usize,
}
impl Cache {
    fn insert(&mut self, key: Key, data: &Loaded) {
        let weight = |x: &Loaded| x.text.len() + x.original.len() * std::mem::size_of::<usize>();
        while self.bytes + weight(data) > 32 * 1024 * 1024 || self.entries.len() >= 128 {
            let Some((_, old)) = self.entries.pop_front() else {
                return;
            };
            self.bytes -= weight(&old);
        }
        self.bytes += weight(data);
        self.entries.push_back((key, data.clone()));
    }
}
pub struct Reader {
    pub slots: Gate,
    pub cache: Mutex<Cache>,
}
impl Reader {
    pub fn new() -> Self {
        Self {
            slots: Gate::new(),
            cache: Mutex::default(),
        }
    }
    pub fn stats(&self) -> Value {
        let cache = self.cache.lock().unwrap();
        json!({"reading":self.slots.running(),"waiting":self.slots.waiting(),"cached":cache.entries.len(),"cacheBytes":cache.bytes})
    }
    pub fn read(
        &self,
        ws: &Path,
        att: &Attachment,
        cap: u64,
        p: &Profile,
        q: &str,
        cancel: &AtomicBool,
        config: &str,
    ) -> Result<(Loaded, bool, u64), String> {
        let _slot = loop {
            if cancel.load(Ordering::Relaxed) {
                return Err("扫描已取消".into());
            }
            if let Some(slot) = self.slots.acquire(4, Duration::from_millis(150)) {
                break slot;
            }
        };
        let path = attachment::resolve_log_path(ws, &att.path)?;
        let meta = path.metadata().map_err(|e| e.to_string())?;
        if !meta.is_file() {
            return Err("需要普通文件".into());
        }
        if config.len() + q.len() > 32768 {
            return attachment::diagnose(&path, cap, p, q, cancel)
                .map(|data| (data, false, meta.len()));
        }
        let key = Key {
            path: path.clone(),
            modified: meta.modified().map_err(|e| e.to_string())?,
            size: meta.len(),
            cap,
            config: config.into(),
            question: q.into(),
        };
        if let Some((_, data)) = self
            .cache
            .lock()
            .unwrap()
            .entries
            .iter()
            .find(|(k, _)| k == &key)
        {
            return Ok((data.clone(), true, meta.len()));
        }
        let data = attachment::diagnose(&path, cap, p, q, cancel)?;
        let after = path.metadata().map_err(|e| e.to_string())?;
        if after.len() == key.size && after.modified().ok() == Some(key.modified) {
            self.cache.lock().unwrap().insert(key, &data);
        }
        Ok((data, false, meta.len()))
    }
}
