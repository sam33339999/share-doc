//! Database 的值：儲存格、formula 和 rollup 的計算結果都用這個型別。

use std::cmp::Ordering;

/// 日期：以「當地時間」的分鐘數表示（從 1970-01-01 00:00 起算），`time` 代表有沒有時間部分。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct DateValue {
    pub minutes: i64,
    pub time: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Value {
    Empty,
    Text(String),
    Number(f64),
    Bool(bool),
    Date(DateValue),
    List(Vec<Value>),
}

// ── 日期換算（Howard Hinnant 的 civil date 演算法） ──

pub fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m as i64 + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

pub fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn days_in_month(y: i64, m: u32) -> u32 {
    match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        _ if (y % 4 == 0 && y % 100 != 0) || y % 400 == 0 => 29,
        _ => 28,
    }
}

impl DateValue {
    /// 解析 `YYYY-MM-DD` 或 `YYYY-MM-DDTHH:MM`（也接受空白分隔）。
    pub fn parse(s: &str) -> Option<DateValue> {
        let s = s.trim();
        let (date, time) = match s.find(['T', ' ']) {
            Some(i) => (&s[..i], Some(&s[i + 1..])),
            None => (s, None),
        };
        let mut it = date.split('-');
        let y: i64 = it.next()?.parse().ok()?;
        let m: u32 = it.next()?.parse().ok()?;
        let d: u32 = it.next()?.parse().ok()?;
        if it.next().is_some() || !(1..=12).contains(&m) || d == 0 || d > days_in_month(y, m) {
            return None;
        }
        let mut minutes = days_from_civil(y, m, d) * 1440;
        let has_time = match time {
            Some(t) if !t.is_empty() => {
                let mut p = t.split(':');
                let h: i64 = p.next()?.parse().ok()?;
                let mi: i64 = p.next().unwrap_or("0").get(..2).unwrap_or("0").parse().ok()?;
                if !(0..24).contains(&h) || !(0..60).contains(&mi) {
                    return None;
                }
                minutes += h * 60 + mi;
                true
            }
            _ => false,
        };
        Some(DateValue { minutes, time: has_time })
    }

    pub fn ymd(&self) -> (i64, u32, u32) {
        civil_from_days(self.minutes.div_euclid(1440))
    }

    pub fn hm(&self) -> (i64, i64) {
        let m = self.minutes.rem_euclid(1440);
        (m / 60, m % 60)
    }

    pub fn format(&self, fmt: &str) -> String {
        let (y, m, d) = self.ymd();
        let (h, mi) = self.hm();
        fmt.replace("YYYY", &format!("{y:04}"))
            .replace("MM", &format!("{m:02}"))
            .replace("DD", &format!("{d:02}"))
            .replace("HH", &format!("{h:02}"))
            .replace("mm", &format!("{mi:02}"))
    }

    pub fn display(&self) -> String {
        if self.time { self.format("YYYY-MM-DD HH:mm") } else { self.format("YYYY-MM-DD") }
    }

    /// 加上一段時間。月和年會把日期夾在當月最後一天（1/31 + 1 個月 = 2/28 或 2/29）。
    pub fn add(&self, n: i64, unit: &str) -> Option<DateValue> {
        let minutes = match unit {
            "minutes" | "minute" => self.minutes + n,
            "hours" | "hour" => self.minutes + n * 60,
            "days" | "day" => self.minutes + n * 1440,
            "weeks" | "week" => self.minutes + n * 7 * 1440,
            "months" | "month" | "years" | "year" => {
                let months = if unit.starts_with('y') { n * 12 } else { n };
                let (y, m, d) = self.ymd();
                let total = y * 12 + (m as i64 - 1) + months;
                let (ny, nm) = (total.div_euclid(12), (total.rem_euclid(12) + 1) as u32);
                let nd = d.min(days_in_month(ny, nm));
                days_from_civil(ny, nm, nd) * 1440 + self.minutes.rem_euclid(1440)
            }
            _ => return None,
        };
        Some(DateValue { minutes, time: self.time })
    }

    /// `b - a`，以指定單位計算（無條件捨去）。
    pub fn between(a: &DateValue, b: &DateValue, unit: &str) -> Option<f64> {
        let diff = b.minutes - a.minutes;
        Some(match unit {
            "minutes" | "minute" => diff as f64,
            "hours" | "hour" => (diff / 60) as f64,
            "days" | "day" => (diff / 1440) as f64,
            "weeks" | "week" => (diff / (7 * 1440)) as f64,
            "months" | "month" | "years" | "year" => {
                let (ay, am, ad) = a.ymd();
                let (by, bm, bd) = b.ymd();
                let mut months = (by - ay) * 12 + (bm as i64 - am as i64);
                if months > 0 && bd < ad {
                    months -= 1;
                } else if months < 0 && bd > ad {
                    months += 1;
                }
                if unit.starts_with('y') { (months / 12) as f64 } else { months as f64 }
            }
            _ => return None,
        })
    }
}

/// 數字的顯示：整數不帶小數，其他最多 10 位小數並去掉尾端的 0（避免 0.30000000000000004）。
pub fn format_number(x: f64) -> String {
    if !x.is_finite() {
        return if x.is_nan() { "NaN".into() } else if x > 0.0 { "∞".into() } else { "-∞".into() };
    }
    if x.fract() == 0.0 && x.abs() < 1e15 {
        return format!("{}", x as i64);
    }
    let s = format!("{x:.10}");
    let s = s.trim_end_matches('0').trim_end_matches('.');
    if s == "-0" { "0".into() } else { s.into() }
}

impl Value {
    pub fn is_empty(&self) -> bool {
        match self {
            Value::Empty => true,
            Value::Text(s) => s.is_empty(),
            Value::List(l) => l.iter().all(Value::is_empty),
            _ => false,
        }
    }

    pub fn display(&self) -> String {
        match self {
            Value::Empty => String::new(),
            Value::Text(s) => s.clone(),
            Value::Number(n) => format_number(*n),
            Value::Bool(b) => if *b { "✓".into() } else { String::new() },
            Value::Date(d) => d.display(),
            Value::List(l) => l.iter().map(Value::display).filter(|s| !s.is_empty()).collect::<Vec<_>>().join(", "),
        }
    }

    /// 給 formula 用的「轉成文字」（布林值顯示成 true / false）。
    pub fn to_text(&self) -> String {
        match self {
            Value::Bool(b) => b.to_string(),
            other => other.display(),
        }
    }

    pub fn to_number(&self) -> Option<f64> {
        match self {
            Value::Number(n) => Some(*n),
            Value::Bool(b) => Some(if *b { 1.0 } else { 0.0 }),
            Value::Text(s) => s.trim().replace(',', "").parse().ok(),
            Value::Date(d) => Some(d.minutes as f64),
            _ => None,
        }
    }

    pub fn truthy(&self) -> bool {
        match self {
            Value::Bool(b) => *b,
            Value::Number(n) => *n != 0.0,
            Value::Empty => false,
            other => !other.is_empty(),
        }
    }

    pub fn to_json(&self) -> serde_json::Value {
        use serde_json::Value as J;
        match self {
            Value::Empty => J::Null,
            Value::Text(s) => J::String(s.clone()),
            Value::Number(n) => serde_json::Number::from_f64(*n).map(J::Number).unwrap_or(J::Null),
            Value::Bool(b) => J::Bool(*b),
            Value::Date(d) => J::String(if d.time { d.format("YYYY-MM-DDTHH:mm") } else { d.format("YYYY-MM-DD") }),
            Value::List(l) => J::Array(l.iter().map(Value::to_json).collect()),
        }
    }

    /// 排序用的比較。空值一律排在最後（不論升冪或降冪，由呼叫端處理）。
    pub fn compare(&self, other: &Value) -> Ordering {
        match (self, other) {
            (Value::Number(a), Value::Number(b)) => a.partial_cmp(b).unwrap_or(Ordering::Equal),
            (Value::Date(a), Value::Date(b)) => a.minutes.cmp(&b.minutes),
            (Value::Bool(a), Value::Bool(b)) => a.cmp(b),
            (a, b) => a.display().to_lowercase().cmp(&b.display().to_lowercase()),
        }
    }

    pub fn loose_eq(&self, other: &Value) -> bool {
        match (self, other) {
            (Value::Number(a), Value::Number(b)) => a == b,
            (Value::Date(a), Value::Date(b)) => a.minutes == b.minutes,
            (Value::Bool(a), Value::Bool(b)) => a == b,
            (Value::Empty, b) | (b, Value::Empty) => b.is_empty(),
            (a, b) => a.to_text() == b.to_text(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn civil_roundtrip() {
        for z in [-800_000, -1, 0, 1, 19_000, 20_422, 2_000_000] {
            let (y, m, d) = civil_from_days(z);
            assert_eq!(days_from_civil(y, m, d), z);
        }
        assert_eq!(days_from_civil(1970, 1, 1), 0);
        assert_eq!(civil_from_days(days_from_civil(2024, 2, 29)), (2024, 2, 29));
    }

    #[test]
    fn parse_and_format_dates() {
        let d = DateValue::parse("2026-11-30").unwrap();
        assert_eq!(d.display(), "2026-11-30");
        let t = DateValue::parse("2026-11-30T09:05").unwrap();
        assert_eq!(t.display(), "2026-11-30 09:05");
        assert!(DateValue::parse("2026-02-30").is_none());
        assert!(DateValue::parse("2026-13-01").is_none());
        assert!(DateValue::parse("hello").is_none());
        assert_eq!(DateValue::parse("2025-02-28").is_some(), true);
    }

    #[test]
    fn date_math() {
        let d = DateValue::parse("2026-01-31").unwrap();
        assert_eq!(d.add(1, "months").unwrap().display(), "2026-02-28");
        assert_eq!(d.add(-1, "years").unwrap().display(), "2025-01-31");
        assert_eq!(d.add(10, "days").unwrap().display(), "2026-02-10");
        let a = DateValue::parse("2026-01-15").unwrap();
        let b = DateValue::parse("2026-03-14").unwrap();
        assert_eq!(DateValue::between(&a, &b, "months"), Some(1.0));
        assert_eq!(DateValue::between(&a, &b, "days"), Some(58.0));
        assert_eq!(DateValue::between(&b, &a, "days"), Some(-58.0));
    }

    #[test]
    fn number_format() {
        assert_eq!(format_number(3.0), "3");
        assert_eq!(format_number(0.1 + 0.2), "0.3");
        assert_eq!(format_number(-2.5), "-2.5");
        assert_eq!(format_number(1.0 / 3.0), "0.3333333333");
    }
}
