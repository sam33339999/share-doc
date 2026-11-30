//! Database 引擎：讀取 CRDT 的資料（唯讀），計算 relation、rollup、formula，再做篩選、排序、分組。
//! 合併和同步完全交給 CRDT；這一層只負責查詢和計算。

pub mod formula;
pub mod model;
pub mod value;

use std::collections::{HashMap, HashSet};

use serde::Serialize;

use crate::{Result, Workspace};
use formula::{Context, Expr, FormulaError};
use model::{fill_people, file_entries, read_database, read_people, relation_ids, stored_value, DatabaseSnapshot, Filter, PropDef, PropKind, RowData};
use value::{DateValue, Value};

/// relation 的目標 Database 最多往下追幾層（rollup 指向另一個 rollup 時）。
const MAX_DEPTH: usize = 3;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct RelationLink {
    pub id: String,
    pub title: String,
}

/// 計算型欄位（relation、rollup、formula）的結果。
#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Computed {
    pub display: String,
    #[cfg_attr(feature = "ts", ts(type = "unknown"))]
    pub value: serde_json::Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub error: Option<String>,
    /// relation 欄位：連到的資料列。
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub links: Option<Vec<RelationLink>>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Group {
    /// select 是 option id，checkbox 是 "true" / "false"，空值是 ""。
    pub key: String,
    pub label: String,
    pub rows: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct ViewResult {
    /// 實際使用的檢視（指定的不存在時，會用第一個檢視）。
    pub view_id: Option<String>,
    /// 篩選、排序後的資料列 ID。
    pub rows: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub groups: Option<Vec<Group>>,
    /// rowId → propId → 計算結果。
    pub computed: HashMap<String, HashMap<String, Computed>>,
    /// propId → 錯誤（例如 formula 語法錯誤、循環引用）。
    pub prop_errors: HashMap<String, String>,
    /// 篩選前的資料列總數。
    pub total: u32,
    /// 相簿檢視：rowId → 封面圖片的 blob ID（沒有封面的列不會出現）。
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub covers: Option<HashMap<String, String>>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct FormulaCheck {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub error: Option<String>,
    /// 錯誤位置（字元索引）。
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub pos: Option<u32>,
}

/// 「現在」的時間：由呼叫端傳入（測試可以固定），單位是毫秒，再加上當地時區的偏移（分鐘，東八區是 480）。
#[derive(Debug, Clone, Copy)]
pub struct Clock {
    pub now_ms: f64,
    pub tz_offset_min: i64,
}

impl Clock {
    fn local(&self) -> DateValue {
        DateValue { minutes: (self.now_ms / 60_000.0).floor() as i64 + self.tz_offset_min, time: true }
    }
}

type Key = (String, String, String);

struct Engine {
    dbs: HashMap<String, DatabaseSnapshot>,
    clock: Clock,
    cache: HashMap<Key, std::result::Result<Value, String>>,
    in_progress: HashSet<Key>,
    parsed: HashMap<(String, String), std::result::Result<Expr, FormulaError>>,
}

/// 讀一個資料庫，person 欄位填好 workspace 的人員清單。
pub fn snapshot(ws: &mut Workspace, id: &str) -> Result<DatabaseSnapshot> {
    let people = read_people(ws.doc(crate::schema::WORKSPACE_DOC)?);
    let mut snap = read_database(id, ws.doc(id)?);
    fill_people(&mut snap, &people);
    Ok(snap)
}

fn load(ws: &mut Workspace, id: &str, depth: usize, out: &mut HashMap<String, DatabaseSnapshot>) -> Result<()> {
    if out.contains_key(id) || depth > MAX_DEPTH {
        return Ok(());
    }
    let snap = snapshot(ws, id)?;
    let targets: Vec<String> = snap.props.iter().filter_map(|p| p.target.clone()).collect();
    out.insert(id.to_string(), snap);
    for t in targets {
        if crate::workspace::is_valid_doc_id(&t) {
            load(ws, &t, depth + 1, out)?;
        }
    }
    Ok(())
}

struct RowCtx<'a> {
    engine: &'a mut Engine,
    db: String,
    row: String,
}

impl Context for RowCtx<'_> {
    fn prop(&mut self, name: &str) -> std::result::Result<Value, FormulaError> {
        let pid = self.engine.dbs[&self.db]
            .prop_by_name(name)
            .map(|p| p.id.clone())
            .ok_or_else(|| FormulaError { message: format!("找不到欄位「{name}」"), pos: None })?;
        self.engine
            .value(&self.db.clone(), &self.row.clone(), &pid)
            .map_err(|message| FormulaError { message, pos: None })
    }
    fn now(&self) -> DateValue {
        self.engine.clock.local()
    }
}

impl Engine {
    fn parsed(&mut self, db: &str, prop: &str) -> std::result::Result<Expr, FormulaError> {
        let key = (db.to_string(), prop.to_string());
        if let Some(p) = self.parsed.get(&key) {
            return p.clone();
        }
        let src = self.dbs[db].prop(prop).and_then(|p| p.formula.clone()).unwrap_or_default();
        let r = formula::parse(&src).and_then(|e| formula::check_functions(&e).map(|_| e));
        self.parsed.insert(key, r.clone());
        r
    }

    fn row<'a>(&'a self, db: &str, row: &str) -> Option<&'a RowData> {
        self.dbs.get(db)?.row(row)
    }

    /// 某一列某個欄位的值（計算型欄位會遞迴計算，並偵測循環引用）。
    fn value(&mut self, db: &str, row: &str, prop: &str) -> std::result::Result<Value, String> {
        let key = (db.to_string(), row.to_string(), prop.to_string());
        if let Some(v) = self.cache.get(&key) {
            return v.clone();
        }
        if !self.in_progress.insert(key.clone()) {
            return Err("循環引用".into());
        }
        let result = self.compute(db, row, prop);
        self.in_progress.remove(&key);
        self.cache.insert(key, result.clone());
        result
    }

    fn compute(&mut self, db: &str, row: &str, prop: &str) -> std::result::Result<Value, String> {
        let Some(def) = self.dbs.get(db).and_then(|d| d.prop(prop)).cloned() else {
            return Err("找不到欄位".into());
        };
        let raw = self.row(db, row).and_then(|r| r.values.get(prop)).cloned();
        match def.kind {
            PropKind::Relation => {
                let links = self.links(&def, raw.as_ref());
                Ok(if links.is_empty() {
                    Value::Empty
                } else {
                    Value::List(links.into_iter().map(|l| Value::Text(l.title)).collect())
                })
            }
            PropKind::Rollup => {
                let r = def.rollup.clone().ok_or("rollup 還沒設定")?;
                let rel = self.dbs[db].prop(&r.relation).cloned().ok_or("rollup 使用的 relation 欄位不存在")?;
                let target = rel.target.clone().ok_or("relation 欄位沒有設定目標資料庫")?;
                if !self.dbs.contains_key(&target) {
                    return Err("目標資料庫不存在".into());
                }
                let ids = self.linked_ids(&rel, self.row(db, row).and_then(|x| x.values.get(&r.relation)));
                let mut vals = Vec::new();
                for id in &ids {
                    vals.push(self.value(&target, id, &r.target)?);
                }
                rollup(&r.func, &ids, vals)
            }
            PropKind::Formula => {
                let expr = self.parsed(db, prop).map_err(|e| e.message)?;
                let mut ctx = RowCtx { engine: self, db: db.to_string(), row: row.to_string() };
                formula::eval(&expr, &mut ctx).map_err(|e| e.message)
            }
            _ => Ok(stored_value(&def, raw.as_ref())),
        }
    }

    /// relation 實際生效的 rowId：去掉重複、去掉目標資料庫裡不存在的列；
    /// 「只能連一筆」時只取第一筆（舊資料可能存了好幾筆，不主動刪除）。
    fn linked_ids(&self, def: &PropDef, raw: Option<&serde_json::Value>) -> Vec<String> {
        let Some(t) = def.target.as_deref().and_then(|t| self.dbs.get(t)) else { return vec![] };
        let mut seen = HashSet::new();
        let ids = relation_ids(raw).into_iter().filter(|id| t.row(id).is_some() && seen.insert(id.clone()));
        match def.limit {
            Some(n) => ids.take(n as usize).collect(),
            None => ids.collect(),
        }
    }

    fn links(&self, def: &PropDef, raw: Option<&serde_json::Value>) -> Vec<RelationLink> {
        let Some(t) = def.target.as_deref().and_then(|t| self.dbs.get(t)) else { return vec![] };
        self.linked_ids(def, raw)
            .into_iter()
            .filter_map(|id| t.row(&id).map(|r| RelationLink { title: t.row_title(r), id }))
            .collect()
    }

    fn matches(&mut self, db: &str, row: &RowData, f: &Filter) -> bool {
        use serde_json::Value as J;
        let Some(def) = self.dbs[db].prop(&f.prop).cloned() else { return true };
        let needs_value = !matches!(f.op.as_str(), "is_empty" | "is_not_empty" | "is_checked" | "is_not_checked");
        let fv_missing = matches!(&f.value, J::Null) || f.value.as_str() == Some("");
        if needs_value && fv_missing {
            return true; // 還沒填完的篩選條件不生效
        }
        let fv_str = f.value.as_str().map(str::to_string).unwrap_or_else(|| f.value.to_string());
        let raw = row.values.get(&f.prop);

        // 以 ID 比對的型別
        match def.kind {
            PropKind::Select | PropKind::MultiSelect | PropKind::Person | PropKind::Relation => {
                let ids: Vec<String> = match raw {
                    Some(J::String(s)) if !s.is_empty() => vec![s.clone()],
                    other => relation_ids(other),
                };
                let ids: Vec<String> = match def.kind {
                    PropKind::Relation => self.linked_ids(&def, raw),
                    _ => ids.into_iter().filter(|id| def.option(id).is_some()).collect(),
                };
                return match f.op.as_str() {
                    "is_empty" => ids.is_empty(),
                    "is_not_empty" => !ids.is_empty(),
                    "is" | "contains" => ids.contains(&fv_str),
                    "is_not" | "not_contains" => !ids.contains(&fv_str),
                    _ => true,
                };
            }
            _ => {}
        }

        let v = self.value(db, &row.id, &f.prop).unwrap_or(Value::Empty);
        let text = v.display().to_lowercase();
        let want = fv_str.to_lowercase();
        let num_cmp = |op: &str| -> bool {
            let (Some(a), Ok(b)) = (v.to_number(), fv_str.trim().parse::<f64>()) else { return false };
            if v.is_empty() {
                return false;
            }
            match op {
                "eq" => a == b,
                "neq" => a != b,
                "gt" => a > b,
                "gte" => a >= b,
                "lt" => a < b,
                _ => a <= b,
            }
        };
        let date_cmp = |op: &str| -> bool {
            let (Value::Date(a), Some(b)) = (&v, DateValue::parse(&fv_str)) else { return false };
            let (da, db_) = (a.minutes.div_euclid(1440), b.minutes.div_euclid(1440));
            match op {
                "is" => da == db_,
                "before" => da < db_,
                "after" => da > db_,
                "on_or_before" => da <= db_,
                _ => da >= db_,
            }
        };
        match f.op.as_str() {
            "is_empty" => v.is_empty() || (def.kind == PropKind::Checkbox && !v.truthy()),
            "is_not_empty" => !v.is_empty(),
            "is_checked" => v.truthy(),
            "is_not_checked" => !v.truthy(),
            "contains" => text.contains(&want),
            "not_contains" => !text.contains(&want),
            "equals" => text == want,
            "not_equals" => text != want,
            "starts_with" => text.starts_with(&want),
            "ends_with" => text.ends_with(&want),
            op @ ("eq" | "neq" | "gt" | "gte" | "lt" | "lte") => num_cmp(op),
            op @ ("is" | "before" | "after" | "on_or_before" | "on_or_after") => date_cmp(op),
            _ => true,
        }
    }

    /// 排序鍵：select 依選項順序；其他依值。空值回傳 None（一律排在最後）。
    fn sort_key(&mut self, db: &str, row: &RowData, prop: &str) -> Option<SortKey> {
        let def = self.dbs[db].prop(prop)?.clone();
        match def.kind {
            PropKind::Select | PropKind::MultiSelect => {
                let first = match row.values.get(prop) {
                    Some(serde_json::Value::String(s)) => Some(s.clone()),
                    other => relation_ids(other).into_iter().find(|id| def.option(id).is_some()),
                }?;
                def.option_index(&first).map(|i| SortKey::Index(i))
            }
            // 人員依名稱（清單本身就是依名稱排序）
            PropKind::Person => {
                let first = relation_ids(row.values.get(prop)).into_iter().find_map(|id| def.option_index(&id))?;
                Some(SortKey::Index(first))
            }
            _ => {
                let v = self.value(db, &row.id, prop).ok()?;
                if v.is_empty() { None } else { Some(SortKey::Value(v)) }
            }
        }
    }
}

#[derive(Debug, Clone)]
enum SortKey {
    Index(usize),
    Value(Value),
}

fn cmp_keys(a: &SortKey, b: &SortKey) -> std::cmp::Ordering {
    match (a, b) {
        (SortKey::Index(x), SortKey::Index(y)) => x.cmp(y),
        (SortKey::Value(x), SortKey::Value(y)) => x.compare(y),
        (SortKey::Index(_), _) => std::cmp::Ordering::Less,
        _ => std::cmp::Ordering::Greater,
    }
}

fn rollup(func: &str, ids: &[String], vals: Vec<Value>) -> std::result::Result<Value, String> {
    let flat: Vec<Value> = vals
        .into_iter()
        .flat_map(|v| match v {
            Value::List(l) => l,
            other => vec![other],
        })
        .collect();
    let non_empty: Vec<&Value> = flat.iter().filter(|v| !v.is_empty() && !matches!(v, Value::Bool(false))).collect();
    let nums = || flat.iter().filter_map(|v| if v.is_empty() { None } else { v.to_number() }).collect::<Vec<f64>>();
    let pct = |n: usize| if ids.is_empty() { Value::Empty } else { Value::Number((n as f64 / ids.len() as f64 * 1000.0).round() / 10.0) };
    Ok(match func {
        "count" => Value::Number(ids.len() as f64),
        "count_values" => Value::Number(non_empty.len() as f64),
        "count_unique" => {
            let set: HashSet<String> = non_empty.iter().map(|v| v.display()).collect();
            Value::Number(set.len() as f64)
        }
        "sum" => Value::Number(nums().iter().sum()),
        "average" => {
            let n = nums();
            if n.is_empty() { Value::Empty } else { Value::Number(n.iter().sum::<f64>() / n.len() as f64) }
        }
        "min" => nums().into_iter().reduce(f64::min).map(Value::Number).unwrap_or(Value::Empty),
        "max" => nums().into_iter().reduce(f64::max).map(Value::Number).unwrap_or(Value::Empty),
        "earliest" | "latest" => {
            let mut dates: Vec<DateValue> = flat.iter().filter_map(|v| if let Value::Date(d) = v { Some(*d) } else { None }).collect();
            dates.sort_by_key(|d| d.minutes);
            let pick = if func == "earliest" { dates.first() } else { dates.last() };
            pick.map(|d| Value::Date(*d)).unwrap_or(Value::Empty)
        }
        "percent_checked" => pct(flat.iter().filter(|v| matches!(v, Value::Bool(true))).count()),
        "percent_not_empty" => pct(non_empty.len()),
        "show_unique" => {
            let mut seen = HashSet::new();
            Value::List(flat.into_iter().filter(|v| !v.is_empty() && seen.insert(v.display())).collect())
        }
        "show_original" | "" => Value::List(flat),
        other => return Err(format!("不支援的 rollup 計算方式「{other}」")),
    })
}

/// 檢查 formula 語法（給編輯器即時提示用）。也會檢查引用的欄位是否存在。
pub fn check_formula(ws: &mut Workspace, db_id: &str, expression: &str) -> Result<FormulaCheck> {
    let snap = snapshot(ws, db_id)?;
    let r = formula::parse(expression).and_then(|e| {
        formula::check_functions(&e)?;
        let mut refs = vec![];
        formula::referenced_props(&e, &mut refs);
        for name in refs {
            if snap.prop_by_name(&name).is_none() {
                return Err(FormulaError { message: format!("找不到欄位「{name}」"), pos: None });
            }
        }
        Ok(())
    });
    Ok(match r {
        Ok(()) => FormulaCheck { ok: true, error: None, pos: None },
        Err(e) => FormulaCheck { ok: false, error: Some(e.message), pos: e.pos.map(|p| p as u32) },
    })
}

/// 執行一個檢視：篩選 → 排序 → 分組，並計算所有計算型欄位。
pub fn query_view(ws: &mut Workspace, db_id: &str, view_id: &str, clock: Clock) -> Result<ViewResult> {
    let mut dbs = HashMap::new();
    load(ws, db_id, 0, &mut dbs)?;
    let mut e = Engine { dbs, clock, cache: HashMap::new(), in_progress: HashSet::new(), parsed: HashMap::new() };
    let snap = e.dbs[db_id].clone();
    let view = snap.views.iter().find(|v| v.id == view_id).or(snap.views.first()).cloned();

    // 篩選
    let mut rows: Vec<RowData> = snap.rows.clone();
    if let Some(v) = &view {
        if !v.filters.is_empty() {
            let any = v.filter_mode == "or";
            rows.retain(|r| {
                let mut results = v.filters.iter().map(|f| e.matches(db_id, r, f));
                if any { results.any(|x| x) } else { results.all(|x| x) }
            });
        }
    }

    // 排序（穩定排序；沒有排序條件時依手動順序）
    if let Some(v) = &view {
        for s in v.sorts.iter().rev() {
            let mut keyed: Vec<(Option<SortKey>, RowData)> =
                rows.into_iter().map(|r| (e.sort_key(db_id, &r, &s.prop), r)).collect();
            keyed.sort_by(|(a, _), (b, _)| match (a, b) {
                (None, None) => std::cmp::Ordering::Equal,
                (None, Some(_)) => std::cmp::Ordering::Greater,
                (Some(_), None) => std::cmp::Ordering::Less,
                (Some(x), Some(y)) => {
                    let o = cmp_keys(x, y);
                    if s.desc { o.reverse() } else { o }
                }
            });
            rows = keyed.into_iter().map(|(_, r)| r).collect();
        }
    }

    // 分組
    let groups = view.as_ref().and_then(|v| v.group_by.as_ref()).and_then(|gp| snap.prop(gp).cloned()).map(|gp| {
        let mut groups: Vec<Group> = match gp.kind {
            PropKind::Select | PropKind::MultiSelect | PropKind::Person => gp
                .options
                .iter()
                .map(|o| Group { key: o.id.clone(), label: o.name.clone(), rows: vec![] })
                .chain([Group { key: String::new(), label: String::new(), rows: vec![] }])
                .collect(),
            PropKind::Checkbox => vec![
                Group { key: "false".into(), label: "false".into(), rows: vec![] },
                Group { key: "true".into(), label: "true".into(), rows: vec![] },
            ],
            // 目標資料庫的每一列各一組（照那邊的列順序），沒有連結的放在最後
            PropKind::Relation => gp
                .target
                .as_deref()
                .and_then(|t| e.dbs.get(t))
                .map(|t| t.rows.iter().map(|r| Group { key: r.id.clone(), label: t.row_title(r), rows: vec![] }).collect::<Vec<_>>())
                .unwrap_or_default()
                .into_iter()
                .chain([Group { key: String::new(), label: String::new(), rows: vec![] }])
                .collect(),
            _ => vec![],
        };
        for r in &rows {
            let keys: Vec<(String, String)> = match gp.kind {
                PropKind::Select | PropKind::MultiSelect | PropKind::Person => {
                    let ids: Vec<String> = match r.values.get(&gp.id) {
                        Some(serde_json::Value::String(s)) => vec![s.clone()],
                        other => relation_ids(other),
                    };
                    // 重複的選項只算一次，不然同一列會在同一欄出現兩次
                    let mut seen = HashSet::new();
                    let ids: Vec<(String, String)> = ids
                        .into_iter()
                        .filter(|id| gp.option(id).is_some() && seen.insert(id.clone()))
                        .take(if gp.single() { 1 } else { usize::MAX })
                        .map(|id| (id, String::new()))
                        .collect();
                    if ids.is_empty() { vec![(String::new(), String::new())] } else { ids }
                }
                PropKind::Relation => {
                    let ids: Vec<(String, String)> =
                        e.linked_ids(&gp, r.values.get(&gp.id)).into_iter().map(|id| (id, String::new())).collect();
                    if ids.is_empty() { vec![(String::new(), String::new())] } else { ids }
                }
                PropKind::Checkbox => {
                    let v = e.value(db_id, &r.id, &gp.id).unwrap_or(Value::Empty);
                    vec![(v.truthy().to_string(), String::new())]
                }
                _ => {
                    let d = e.value(db_id, &r.id, &gp.id).map(|v| v.display()).unwrap_or_default();
                    vec![(d.clone(), d)]
                }
            };
            for (k, label) in keys {
                match groups.iter_mut().find(|g| g.key == k) {
                    Some(g) => g.rows.push(r.id.clone()),
                    None => groups.push(Group { key: k, label, rows: vec![r.id.clone()] }),
                }
            }
        }
        if !matches!(gp.kind, PropKind::Select | PropKind::MultiSelect | PropKind::Person | PropKind::Checkbox | PropKind::Relation) {
            groups.sort_by(|a, b| (a.key.is_empty(), &a.key).cmp(&(b.key.is_empty(), &b.key)));
        }
        groups
    });

    // 計算型欄位
    let mut prop_errors = HashMap::new();
    for p in &snap.props {
        if p.kind == PropKind::Formula {
            if let Err(err) = e.parsed(db_id, &p.id) {
                prop_errors.insert(p.id.clone(), err.message);
            }
        }
    }
    let mut computed: HashMap<String, HashMap<String, Computed>> = HashMap::new();
    for r in &rows {
        let mut cells = HashMap::new();
        for p in snap.props.iter().filter(|p| p.kind.is_computed() || p.kind == PropKind::Relation) {
            let c = match e.value(db_id, &r.id, &p.id) {
                Ok(v) => Computed {
                    display: v.display(),
                    value: v.to_json(),
                    error: None,
                    links: (p.kind == PropKind::Relation).then(|| e.links(p, r.values.get(&p.id))),
                },
                Err(err) => Computed { display: String::new(), value: serde_json::Value::Null, error: Some(err), links: None },
            };
            cells.insert(p.id.clone(), c);
        }
        if !cells.is_empty() {
            computed.insert(r.id.clone(), cells);
        }
    }

    // 相簿的封面
    let covers = match view.as_ref().filter(|v| v.kind == "gallery").and_then(|v| v.cover.clone()) {
        None => None,
        Some(cover) => {
            let mut out = HashMap::new();
            for r in &rows {
                let id = if cover == "body" {
                    first_image(&crate::schema::note_body(ws.doc(&r.id)?))
                } else {
                    file_entries(r.values.get(&cover)).into_iter().find(|f| f.mime.starts_with("image/")).map(|f| f.id)
                };
                if let Some(id) = id {
                    out.insert(r.id.clone(), id);
                }
            }
            Some(out)
        }
    };

    Ok(ViewResult {
        view_id: view.map(|v| v.id),
        rows: rows.into_iter().map(|r| r.id).collect(),
        groups,
        computed,
        prop_errors,
        total: snap.rows.len() as u32,
        covers,
    })
}

/// 正文裡第一張圖片 `![…](blob:<id>)` 的 blob ID（程式碼區塊裡的不算）。
pub fn first_image(body: &str) -> Option<String> {
    let mut fence: Option<&str> = None;
    for line in body.lines() {
        let t = line.trim_start();
        let marker = if t.starts_with("```") { Some("```") } else if t.starts_with("~~~") { Some("~~~") } else { None };
        match (fence, marker) {
            (None, Some(m)) => {
                fence = Some(m);
                continue;
            }
            (Some(f), Some(m)) if f == m => {
                fence = None;
                continue;
            }
            (Some(_), _) => continue,
            _ => {}
        }
        let mut rest = line;
        while let Some(i) = rest.find("](blob:") {
            let before = &rest[..i];
            let after = &rest[i + 7..];
            // 這個 ]( 對應的 [ 前面要是 !（圖片），不是一般的連結
            let is_image = before.rfind('[').is_some_and(|j| j > 0 && before.as_bytes()[j - 1] == b'!' && !before[j..].contains(']'));
            if is_image && after.len() >= 65 && after.as_bytes()[64] == b')' {
                let id = &after[..64];
                if crate::blob::is_valid_blob_id(id) {
                    return Some(id.to_string());
                }
            }
            rest = &rest[i + 7..];
        }
    }
    None
}
