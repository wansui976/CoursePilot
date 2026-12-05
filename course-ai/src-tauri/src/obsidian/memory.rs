//! 测试用的内存 vault：按路径存全文，读写、按标题改小节都在内存里做。

use super::{
    format, NoteDoc, NoteEntry, ObsidianCapabilities, ObsidianError, ObsidianService, PatchOp,
    SearchHit,
};
use async_trait::async_trait;
use std::collections::BTreeMap;
use std::sync::Mutex;

#[derive(Default)]
pub struct MemoryVault {
    pub files: Mutex<BTreeMap<String, String>>,
}

impl MemoryVault {
    pub fn with(files: &[(&str, &str)]) -> Self {
        Self {
            files: Mutex::new(
                files
                    .iter()
                    .map(|(path, content)| (path.to_string(), content.to_string()))
                    .collect(),
            ),
        }
    }

    pub fn get(&self, path: &str) -> Option<String> {
        self.files.lock().unwrap().get(path).cloned()
    }

    pub fn set(&self, path: &str, content: &str) {
        self.files
            .lock()
            .unwrap()
            .insert(path.to_string(), content.to_string());
    }
}

#[async_trait]
impl ObsidianService for MemoryVault {
    async fn search(
        &self,
        query: &str,
        path_prefix: Option<&str>,
        limit: usize,
    ) -> Result<Vec<SearchHit>, ObsidianError> {
        let files = self.files.lock().unwrap();
        Ok(files
            .iter()
            .filter(|(path, _)| path_prefix.is_none_or(|prefix| path.starts_with(prefix)))
            .filter_map(|(path, content)| {
                let line = content.lines().find(|line| line.contains(query))?;
                Some(SearchHit {
                    path: path.clone(),
                    snippet: line.trim().to_string(),
                    line: None,
                    heading: None,
                })
            })
            .take(limit)
            .collect())
    }

    async fn read(&self, path: &str) -> Result<NoteDoc, ObsidianError> {
        let content = self
            .get(path)
            .ok_or_else(|| ObsidianError::NotFound(path.to_string()))?;
        Ok(NoteDoc {
            path: path.to_string(),
            content,
            version: None,
        })
    }

    async fn list(&self, dir: Option<&str>) -> Result<Vec<NoteEntry>, ObsidianError> {
        let _ = dir;
        Ok(Vec::new())
    }

    async fn create(&self, path: &str, content: &str) -> Result<(), ObsidianError> {
        let mut files = self.files.lock().unwrap();
        if files.contains_key(path) {
            return Err(ObsidianError::Message(format!("{path} 已存在")));
        }
        files.insert(path.to_string(), content.to_string());
        Ok(())
    }

    async fn update_section(
        &self,
        path: &str,
        heading: &str,
        op: PatchOp,
        content: &str,
    ) -> Result<(), ObsidianError> {
        let current = self
            .get(path)
            .ok_or_else(|| ObsidianError::NotFound(path.to_string()))?;
        let next = format::apply_section_patch(&current, heading, op, content)
            .map_err(ObsidianError::Message)?;
        self.set(path, &next);
        Ok(())
    }

    fn capabilities(&self) -> ObsidianCapabilities {
        ObsidianCapabilities {
            search: true,
            read: true,
            list: true,
            create: true,
            update_section: true,
            server: "MemoryVault".into(),
            tool_count: 5,
        }
    }
}
