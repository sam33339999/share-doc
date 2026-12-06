//! 從 yrs 的 Database Doc 讀出 schema、資料列和檢視。
//!
//! 結構（UI 端的寫入在 packages/model/src/database.ts，兩邊必須一致）：
//! - `schema: Y.Map<propId, Y.Map{ name, type, order, options?, target?, rollup?, formula? }>`
//! - `rows:   Y.Map<rowId, Y.Map{ _order, _created, <propId>: value }>`
//! - `views:  Y.Map<viewId, Y.Map{ name, type, order, filters, filterMode, sorts, groupBy, hidden, cover? }>`
//!
//! 欄位的值都以 propId 為 key，改欄位名稱不會影響資料。
//!
//! person 欄位存人員 ID 的陣列；人員清單是整個 workspace 共用的（Workspace Doc 的
//! `people: Y.Map<personId, Y.Map{ name, color }>`），讀取時用 [`fill_people`] 填進欄位的 options，
//! 之後就跟 multi_select 一樣處理（改名會跟著變）。
//! file 欄位存 `[{ id: blobId, name, mime, size }]`。

use std::collections::HashMap;

use serde::Deserialize;
use yrs::{Any, Doc, Map, MapRef, Out, ReadTxn, Transact};

use super::value::{DateValue, Value};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PropKind {
    Title,
    Text,
    Number,
    Select,
    MultiSelect,
    Date,
    Checkbox,
    Url,
    Relation,
    Rollup,
    Formula,
    Person,
    File,
    /// 只收圖片的 file：存的格式一樣（見 [`file_entries`]），App 在儲存格裡直接顯示縮圖。
    Image,
}

impl PropKind {
    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "title" => Self::Title,
            "text" => Self::Text,
            "number" => Self::Number,
            "select" => Self::Select,
            "multi_select" => Self::MultiSelect,
            "date" => Self::Date,
            "checkbox" => Self::Checkbox,
            "url" => Self::Url,
            "relation" => Self::Relation,
            "rollup" => Self::Rollup,
            "formula" => Self::Formula,
            "person" => Self::Person,
            "file" => Self::File,
            "image" => Self::Image,
            _ => return None,
        })
    }
    pub fn is_computed(self) -> bool {
        matches!(self, Self::Rollup | Self::Formula)
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct SelectOption {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub color: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RollupDef {
    /// 這個 Database 裡的 relation 欄位。
    pub relation: String,
    /// 目標 Database 的欄位。
    pub target: String,
    #[serde(rename = "fn")]
    pub func: String,
}

#[derive(Debug, Clone)]
pub struct PropDef {
    pub id: String,
    pub name: String,
    pub kind: PropKind,
    pub order: String,
    pub options: Vec<SelectOption>,
    pub target: Option<String>,
    pub rollup: Option<RollupDef>,
    pub formula: Option<String>,
    /// relation 最多能連幾筆；`Some(1)` 是「只能連一筆」。`None` 不限。
    pub limit: Option<u32>,
}

impl PropDef {
    pub fn option(&self, id: &str) -> Option<&SelectOption> {
        self.options.iter().find(|o| o.id == id)
    }
    /// 一列只會有一個值：select，或設定成「只能連一筆」的 relation。
    pub fn single(&self) -> bool {
        self.kind == PropKind::Select || (self.kind == PropKind::Relation && self.limit == Some(1))
    }
    pub fn option_index(&self, id: &str) -> Option<usize> {
        self.options.iter().position(|o| o.id == id)
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct Filter {
    pub prop: String,
    pub op: String,
    #[serde(default)]
    pub value: serde_json::Value,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Sort {
    pub prop: String,
    #[serde(default)]
    pub desc: bool,
}

#[derive(Debug, Clone)]
pub struct ViewDef {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub order: String,
    pub filters: Vec<Filter>,
    /// "and"（預設）或 "or"
    pub filter_mode: String,
    pub sorts: Vec<Sort>,
    pub group_by: Option<String>,
    /// 相簿檢視的封面：`"body"`（正文的第一張圖）或 file 欄位的 ID；None 是不顯示封面。
    pub cover: Option<String>,
}

#[derive(Debug, Clone)]
pub struct RowData {
    pub id: String,
    pub order: String,
    pub created: f64,
    pub values: HashMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, Default)]
pub struct DatabaseSnapshot {
    pub id: String,
    pub props: Vec<PropDef>,
    pub rows: Vec<RowData>,
    pub views: Vec<ViewDef>,
}

impl DatabaseSnapshot {
    pub fn prop(&self, id: &str) -> Option<&PropDef> {
        self.props.iter().find(|p| p.id == id)
    }
    pub fn prop_by_name(&self, name: &str) -> Option<&PropDef> {
        let lower = name.trim().to_lowercase();
        self.props.iter().find(|p| p.name.trim().to_lowercase() == lower)
    }
    pub fn title_prop(&self) -> Option<&PropDef> {
        self.props.iter().find(|p| p.kind == PropKind::Title)
    }
    pub fn row(&self, id: &str) -> Option<&RowData> {
        self.rows.iter().find(|r| r.id == id)
    }
    pub fn row_title(&self, row: &RowData) -> String {
        self.title_prop()
            .and_then(|p| row.values.get(&p.id))
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string()
    }
}

pub fn any_to_json(a: &Any) -> serde_json::Value {
    use serde_json::Value as J;
    match a {
        Any::Null | Any::Undefined => J::Null,
        Any::Bool(b) => J::Bool(*b),
        Any::Number(n) => n.as_f64().and_then(serde_json::Number::from_f64).map(J::Number).unwrap_or(J::Null),
        Any::String(s) => J::String(s.to_string()),
        Any::Buffer(_) => J::Null,
        Any::Array(xs) => J::Array(xs.iter().map(any_to_json).collect()),
        Any::Map(m) => J::Object(m.iter().map(|(k, v)| (k.clone(), any_to_json(v))).collect()),
    }
}

fn out_json<T: ReadTxn>(txn: &T, v: Option<Out>) -> serde_json::Value {
    match v {
        Some(Out::Any(a)) => any_to_json(&a),
        Some(Out::YText(t)) => serde_json::Value::String(yrs::GetString::get_string(&t, txn)),
        _ => serde_json::Value::Null,
    }
}

fn str_of(v: &serde_json::Value) -> String {
    v.as_str().unwrap_or_default().to_string()
}

fn sub_map<T: ReadTxn>(txn: &T, root: &MapRef) -> Vec<(String, MapRef)> {
    root.iter(txn)
        .filter_map(|(k, v)| match v {
            Out::YMap(m) => Some((k.to_string(), m)),
            _ => None,
        })
        .collect()
}

pub fn read_database(id: &str, doc: &Doc) -> DatabaseSnapshot {
    let schema = doc.get_or_insert_map("schema");
    let rows = doc.get_or_insert_map("rows");
    let views = doc.get_or_insert_map("views");
    let txn = doc.transact();

    let mut props: Vec<PropDef> = sub_map(&txn, &schema)
        .into_iter()
        .filter_map(|(pid, m)| {
            let kind = PropKind::parse(&str_of(&out_json(&txn, m.get(&txn, "type"))))?;
            let options = serde_json::from_value(out_json(&txn, m.get(&txn, "options"))).unwrap_or_default();
            let rollup = serde_json::from_value(out_json(&txn, m.get(&txn, "rollup"))).ok();
            let target = out_json(&txn, m.get(&txn, "target")).as_str().map(str::to_string);
            let formula = out_json(&txn, m.get(&txn, "formula")).as_str().map(str::to_string);
            let limit = out_json(&txn, m.get(&txn, "limit")).as_f64().filter(|n| *n >= 1.0).map(|n| n as u32);
            Some(PropDef {
                name: str_of(&out_json(&txn, m.get(&txn, "name"))),
                order: str_of(&out_json(&txn, m.get(&txn, "order"))),
                id: pid,
                kind,
                options,
                target,
                rollup,
                formula,
                limit,
            })
        })
        .collect();
    props.sort_by(|a, b| a.order.cmp(&b.order).then_with(|| a.id.cmp(&b.id)));

    let mut rows: Vec<RowData> = sub_map(&txn, &rows)
        .into_iter()
        .map(|(rid, m)| {
            let mut values = HashMap::new();
            for (k, v) in m.iter(&txn) {
                if !k.starts_with('_') {
                    values.insert(k.to_string(), out_json(&txn, Some(v)));
                }
            }
            RowData {
                order: str_of(&out_json(&txn, m.get(&txn, "_order"))),
                created: out_json(&txn, m.get(&txn, "_created")).as_f64().unwrap_or(0.0),
                id: rid,
                values,
            }
        })
        .collect();
    rows.sort_by(|a, b| a.order.cmp(&b.order).then_with(|| a.id.cmp(&b.id)));

    let mut views: Vec<ViewDef> = sub_map(&txn, &views)
        .into_iter()
        .map(|(vid, m)| {
            let get = |k: &str| out_json(&txn, m.get(&txn, k));
            ViewDef {
                name: str_of(&get("name")),
                kind: get("type").as_str().unwrap_or("table").to_string(),
                order: str_of(&get("order")),
                filters: serde_json::from_value(get("filters")).unwrap_or_default(),
                filter_mode: get("filterMode").as_str().unwrap_or("and").to_string(),
                sorts: serde_json::from_value(get("sorts")).unwrap_or_default(),
                group_by: get("groupBy").as_str().filter(|s| !s.is_empty()).map(str::to_string),
                cover: get("cover").as_str().filter(|s| !s.is_empty()).map(str::to_string),
                id: vid,
            }
        })
        .collect();
    views.sort_by(|a, b| a.order.cmp(&b.order).then_with(|| a.id.cmp(&b.id)));

    DatabaseSnapshot { id: id.to_string(), props, rows, views }
}

/// 把儲存的原始值依欄位型別轉成 [`Value`]（不含 relation、rollup、formula，它們由引擎計算）。
pub fn stored_value(prop: &PropDef, raw: Option<&serde_json::Value>) -> Value {
    use serde_json::Value as J;
    let Some(raw) = raw else { return Value::Empty };
    match prop.kind {
        PropKind::Title | PropKind::Text | PropKind::Url => match raw {
            J::String(s) if !s.is_empty() => Value::Text(s.clone()),
            J::Number(n) => Value::Text(n.to_string()),
            _ => Value::Empty,
        },
        PropKind::Number => match raw {
            J::Number(n) => n.as_f64().map(Value::Number).unwrap_or(Value::Empty),
            // 欄位型別從文字改成數字時，舊的文字值在讀取時才轉型；轉不了就當成空值。
            J::String(s) => s.trim().parse().map(Value::Number).unwrap_or(Value::Empty),
            _ => Value::Empty,
        },
        PropKind::Checkbox => match raw {
            J::Bool(b) => Value::Bool(*b),
            J::String(s) => Value::Bool(matches!(s.as_str(), "true" | "yes" | "1" | "✓")),
            _ => Value::Bool(false),
        },
        PropKind::Date => raw.as_str().and_then(DateValue::parse).map(Value::Date).unwrap_or(Value::Empty),
        PropKind::Select => match raw {
            J::String(id) => prop.option(id).map(|o| Value::Text(o.name.clone())).unwrap_or(Value::Empty),
            J::Array(a) => a
                .first()
                .and_then(|v| v.as_str())
                .and_then(|id| prop.option(id))
                .map(|o| Value::Text(o.name.clone()))
                .unwrap_or(Value::Empty),
            _ => Value::Empty,
        },
        PropKind::MultiSelect | PropKind::Person => {
            let mut ids: Vec<&str> = match raw {
                J::Array(a) => a.iter().filter_map(|v| v.as_str()).collect(),
                J::String(s) => vec![s.as_str()],
                _ => vec![],
            };
            // multi_select 是集合：重複的選項只算一次
            let mut seen = std::collections::HashSet::new();
            ids.retain(|id| seen.insert(*id));
            let names: Vec<Value> =
                ids.iter().filter_map(|id| prop.option(id)).map(|o| Value::Text(o.name.clone())).collect();
            if names.is_empty() { Value::Empty } else { Value::List(names) }
        }
        PropKind::File | PropKind::Image => {
            let names: Vec<Value> = file_entries(Some(raw)).into_iter().map(|f| Value::Text(f.name)).collect();
            if names.is_empty() { Value::Empty } else { Value::List(names) }
        }
        PropKind::Relation | PropKind::Rollup | PropKind::Formula => Value::Empty,
    }
}

/// file 欄位裡的一個檔案。
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct FileEntry {
    /// blob ID（內容的 SHA-256）。
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub mime: String,
    #[serde(default)]
    pub size: f64,
}

/// file 欄位存的檔案（格式不對、blob ID 不合法的跳過）。
pub fn file_entries(raw: Option<&serde_json::Value>) -> Vec<FileEntry> {
    match raw {
        Some(serde_json::Value::Array(a)) => a
            .iter()
            .filter_map(|v| serde_json::from_value::<FileEntry>(v.clone()).ok())
            .filter(|f| crate::blob::is_valid_blob_id(&f.id))
            .collect(),
        _ => vec![],
    }
}

/// Workspace Doc 裡的人員清單（依名稱排序；名稱是空的跳過）。
pub fn read_people(ws_doc: &Doc) -> Vec<SelectOption> {
    let people = ws_doc.get_or_insert_map("people");
    let txn = ws_doc.transact();
    let mut out: Vec<SelectOption> = sub_map(&txn, &people)
        .into_iter()
        .filter_map(|(id, m)| {
            let name = str_of(&out_json(&txn, m.get(&txn, "name")));
            (!name.trim().is_empty()).then(|| SelectOption { id, name, color: str_of(&out_json(&txn, m.get(&txn, "color"))) })
        })
        .collect();
    out.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.id.cmp(&b.id)));
    out
}

/// 把人員清單填進 person 欄位的 options（之後就跟 multi_select 一樣處理）。
pub fn fill_people(snap: &mut DatabaseSnapshot, people: &[SelectOption]) {
    for p in snap.props.iter_mut().filter(|p| p.kind == PropKind::Person) {
        p.options = people.to_vec();
    }
}

/// relation 欄位存的 rowId 清單。
pub fn relation_ids(raw: Option<&serde_json::Value>) -> Vec<String> {
    match raw {
        Some(serde_json::Value::Array(a)) => a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect(),
        _ => vec![],
    }
}
