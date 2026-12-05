//! 助手技能：用户自己定义的「名字 + 一段指令」。
//!
//! 在助手里打「/名字」选用，这一问发出去时把指令作为一条用户消息放在问题前面
//! （见 `commands/assistant.rs` 的 `skill_message`）。不进系统提示、不增删工具：
//! 那两样逐字节不变，才不会打断前缀缓存。
//!
//! 存在 assistant_skills 表，作为 AssistantSkill 记录同步到其它设备（整条后写胜）。

use crate::commands::courses::AppState;
use crate::db::Db;
use crate::error::{AppError, AppResult};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::State;

/// 名字就是「/」后面打的那个词：短、不带空白。
pub const NAME_MAX_CHARS: usize = 16;
/// 指令放得下一段像样的要求（格式、口吻、步骤），又不至于每问都塞一大篇。
pub const INSTRUCTION_MAX_CHARS: usize = 2000;
/// 一台设备上最多存这么多（「/」菜单再长就挑不过来了）。
pub const MAX_SKILLS: i64 = 50;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AssistantSkill {
    pub id: String,
    pub name: String,
    pub instruction: String,
    pub created_at: i64,
    pub updated_at: i64,
}

/// 校验并规整名字：去掉首尾空白和打在前面的「/」，不许中间有空白。
pub fn clean_name(name: &str) -> AppResult<String> {
    let name = name.trim().trim_start_matches('/').trim();
    if name.is_empty() {
        return Err(AppError::Other("给技能起个名字".into()));
    }
    if name.chars().count() > NAME_MAX_CHARS {
        return Err(AppError::Other(format!("名字最多 {NAME_MAX_CHARS} 个字")));
    }
    if name.chars().any(char::is_whitespace) {
        return Err(AppError::Other(
            "名字里不能有空格（要在「/」后面直接打）".into(),
        ));
    }
    Ok(name.to_string())
}

/// 校验并规整指令。
pub fn clean_instruction(instruction: &str) -> AppResult<String> {
    let instruction = instruction.trim();
    if instruction.is_empty() {
        return Err(AppError::Other("写一下这个技能要助手怎么做".into()));
    }
    if instruction.chars().count() > INSTRUCTION_MAX_CHARS {
        return Err(AppError::Other(format!(
            "指令最多 {INSTRUCTION_MAX_CHARS} 个字"
        )));
    }
    Ok(instruction.to_string())
}

pub async fn list_skills(db: &Db) -> AppResult<Vec<AssistantSkill>> {
    let rows: Vec<(String, String, String, i64, i64)> = sqlx::query_as(
        "SELECT id, name, instruction, created_at, updated_at FROM assistant_skills ORDER BY created_at, id",
    )
    .fetch_all(&db.pool)
    .await?;
    Ok(rows
        .into_iter()
        .map(
            |(id, name, instruction, created_at, updated_at)| AssistantSkill {
                id,
                name,
                instruction,
                created_at,
                updated_at,
            },
        )
        .collect())
}

/// 新建（id 为空）或改一条。名字在本机不能和别的技能重（不分大小写）。
pub async fn save_skill(
    db: &Db,
    id: Option<&str>,
    name: &str,
    instruction: &str,
) -> AppResult<AssistantSkill> {
    let name = clean_name(name)?;
    let instruction = clean_instruction(instruction)?;
    let id = id.map(str::trim).filter(|id| !id.is_empty());
    let now = chrono::Utc::now().timestamp_millis();
    let mut tx = db.begin_write().await?;
    let clash: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM assistant_skills WHERE lower(name)=lower(?) AND id<>?)",
    )
    .bind(&name)
    .bind(id.unwrap_or_default())
    .fetch_one(&mut *tx)
    .await?;
    if clash {
        return Err(AppError::Other(format!("已经有叫「{name}」的技能了")));
    }
    let skill = match id {
        Some(id) => {
            let created_at: Option<i64> =
                sqlx::query_scalar("SELECT created_at FROM assistant_skills WHERE id=?")
                    .bind(id)
                    .fetch_optional(&mut *tx)
                    .await?;
            let Some(created_at) = created_at else {
                return Err(AppError::NotFound("这个技能已经被删掉了".into()));
            };
            sqlx::query(
                "UPDATE assistant_skills SET name=?, instruction=?, updated_at=? WHERE id=?",
            )
            .bind(&name)
            .bind(&instruction)
            .bind(now)
            .bind(id)
            .execute(&mut *tx)
            .await?;
            AssistantSkill {
                id: id.to_string(),
                name,
                instruction,
                created_at,
                updated_at: now,
            }
        }
        None => {
            let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM assistant_skills")
                .fetch_one(&mut *tx)
                .await?;
            if count >= MAX_SKILLS {
                return Err(AppError::Other(format!("最多存 {MAX_SKILLS} 个技能")));
            }
            let skill = AssistantSkill {
                id: uuid::Uuid::new_v4().to_string(),
                name,
                instruction,
                created_at: now,
                updated_at: now,
            };
            sqlx::query(
                "INSERT INTO assistant_skills(id,name,instruction,created_at,updated_at) VALUES (?,?,?,?,?)",
            )
            .bind(&skill.id)
            .bind(&skill.name)
            .bind(&skill.instruction)
            .bind(skill.created_at)
            .bind(skill.updated_at)
            .execute(&mut *tx)
            .await?;
            skill
        }
    };
    tx.commit().await?;
    Ok(skill)
}

pub async fn delete_skill(db: &Db, id: &str) -> AppResult<()> {
    sqlx::query("DELETE FROM assistant_skills WHERE id=?")
        .bind(id)
        .execute(&db.pool)
        .await?;
    Ok(())
}

/// 同步收进来的技能：别的设备（或旧版本）送来的同样不可信，按本机的规矩再校验一遍。
/// 名字重了不拒：两台设备各自起了同名技能，两条都留着，用户自己删一条。
pub fn validate_synced(payload: &Value) -> Option<(String, String, i64)> {
    let name = clean_name(payload.get("name")?.as_str()?).ok()?;
    let instruction = clean_instruction(payload.get("instruction")?.as_str()?).ok()?;
    let created_at = payload
        .get("createdAt")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    Some((name, instruction, created_at))
}

#[tauri::command]
pub async fn cmd_assistant_skills(state: State<'_, AppState>) -> AppResult<Vec<AssistantSkill>> {
    list_skills(&state.db).await
}

#[tauri::command]
pub async fn cmd_save_assistant_skill(
    state: State<'_, AppState>,
    id: Option<String>,
    name: String,
    instruction: String,
) -> AppResult<AssistantSkill> {
    save_skill(&state.db, id.as_deref(), &name, &instruction).await
}

#[tauri::command]
pub async fn cmd_delete_assistant_skill(state: State<'_, AppState>, id: String) -> AppResult<()> {
    delete_skill(&state.db, &id).await
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn fresh_db() -> Db {
        Db::connect_and_migrate(&crate::db::test_db_path("assistant_skills"))
            .await
            .unwrap()
    }

    #[test]
    fn names_are_one_short_word() {
        assert_eq!(clean_name(" /费曼 ").unwrap(), "费曼");
        assert!(clean_name("费曼 讲解").is_err());
        assert!(clean_name("   ").is_err());
        assert!(clean_name(&"长".repeat(NAME_MAX_CHARS + 1)).is_err());
        assert!(clean_instruction(&"字".repeat(INSTRUCTION_MAX_CHARS + 1)).is_err());
    }

    #[tokio::test]
    async fn create_edit_delete_round_trip() {
        let db = fresh_db().await;
        let skill = save_skill(&db, None, "费曼", "用费曼法讲给我听")
            .await
            .unwrap();
        let edited = save_skill(&db, Some(&skill.id), "费曼讲解", "  先打比方，再讲定义 ")
            .await
            .unwrap();
        assert_eq!(edited.created_at, skill.created_at);
        assert_eq!(edited.instruction, "先打比方，再讲定义");
        assert_eq!(list_skills(&db).await.unwrap(), vec![edited.clone()]);

        delete_skill(&db, &skill.id).await.unwrap();
        assert!(list_skills(&db).await.unwrap().is_empty());
        assert!(save_skill(&db, Some(&skill.id), "费曼", "x").await.is_err());
    }

    #[tokio::test]
    async fn names_do_not_clash_on_one_device() {
        let db = fresh_db().await;
        let first = save_skill(&db, None, "Quiz", "出 5 道选择题")
            .await
            .unwrap();
        assert!(save_skill(&db, None, "quiz", "别的").await.is_err());
        // 改自己（名字不变）不算重名。
        save_skill(&db, Some(&first.id), "Quiz", "出 3 道")
            .await
            .unwrap();
    }
}
