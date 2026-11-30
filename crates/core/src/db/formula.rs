//! Formula 語言：運算式 → AST → 求值。
//!
//! 語法（類似 Notion）：
//! - 字面值：`12`、`3.5`、`"文字"`、`true`、`false`
//! - 欄位：`prop("欄位名稱")`
//! - 運算：`+ - * / %`、`== != < <= > >=`、`and or not`（也可以寫 `&& || !`）
//! - 函式：`if(條件, 是, 否)`、`concat(...)`、`length(x)`、`round(x, 位數)`… 見 [`call`]
//! - 清單（跟 Notion 2.0 一樣）：`map(清單, current * 2)`、`filter(清單, current > 1)`（裡面用 `current` 是目前的項目、
//!   `index` 是第幾個，從 0 開始）；`let(名稱, 值, 運算式)`、`lets(a, 1, b, 2, 運算式)` 給中間結果取名字；
//!   `at(清單, i)`、`first(清單)`、`last(清單)`
//!
//! 錯誤分兩種：語法錯誤（帶位置，存檔時就能看到）和執行錯誤（某一列算不出來）。

use super::value::{DateValue, Value};

#[derive(Debug, Clone, PartialEq)]
pub struct FormulaError {
    pub message: String,
    /// 錯誤位置（字元索引）；執行錯誤沒有位置。
    pub pos: Option<usize>,
}

impl FormulaError {
    fn at(pos: usize, message: impl Into<String>) -> Self {
        Self { message: message.into(), pos: Some(pos) }
    }
    fn run(message: impl Into<String>) -> Self {
        Self { message: message.into(), pos: None }
    }
}

// ── Lexer ──

#[derive(Debug, Clone, PartialEq)]
enum Tok {
    Num(f64),
    Str(String),
    Ident(String),
    Op(&'static str),
    LParen,
    RParen,
    Comma,
    Eof,
}

fn lex(src: &str) -> Result<Vec<(Tok, usize)>, FormulaError> {
    let chars: Vec<char> = src.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        let start = i;
        if c.is_whitespace() {
            i += 1;
            continue;
        }
        if c.is_ascii_digit() || (c == '.' && chars.get(i + 1).is_some_and(|d| d.is_ascii_digit())) {
            while i < chars.len() && (chars[i].is_ascii_digit() || chars[i] == '.') {
                i += 1;
            }
            let s: String = chars[start..i].iter().collect();
            let n = s.parse().map_err(|_| FormulaError::at(start, format!("無效的數字：{s}")))?;
            out.push((Tok::Num(n), start));
            continue;
        }
        if c == '"' || c == '“' || c == '”' || c == '\'' {
            let close = match c {
                '“' => '”',
                other => other,
            };
            i += 1;
            let mut s = String::new();
            loop {
                match chars.get(i) {
                    None => return Err(FormulaError::at(start, "字串沒有結束的引號")),
                    Some('\\') => {
                        match chars.get(i + 1) {
                            Some('n') => s.push('\n'),
                            Some(&e) => s.push(e),
                            None => return Err(FormulaError::at(start, "字串沒有結束的引號")),
                        }
                        i += 2;
                    }
                    Some(&ch) if ch == close || (close == '"' && ch == '”') => {
                        i += 1;
                        break;
                    }
                    Some(&ch) => {
                        s.push(ch);
                        i += 1;
                    }
                }
            }
            out.push((Tok::Str(s), start));
            continue;
        }
        if c.is_alphabetic() || c == '_' {
            while i < chars.len() && (chars[i].is_alphanumeric() || chars[i] == '_') {
                i += 1;
            }
            out.push((Tok::Ident(chars[start..i].iter().collect()), start));
            continue;
        }
        let two: String = chars[i..(i + 2).min(chars.len())].iter().collect();
        let op2 = match two.as_str() {
            "==" => Some("=="),
            "!=" => Some("!="),
            "<=" => Some("<="),
            ">=" => Some(">="),
            "&&" => Some("and"),
            "||" => Some("or"),
            _ => None,
        };
        if let Some(op) = op2 {
            out.push((Tok::Op(op), start));
            i += 2;
            continue;
        }
        let tok = match c {
            '(' => Tok::LParen,
            ')' => Tok::RParen,
            ',' => Tok::Comma,
            '+' => Tok::Op("+"),
            '-' => Tok::Op("-"),
            '*' => Tok::Op("*"),
            '/' => Tok::Op("/"),
            '%' => Tok::Op("%"),
            '<' => Tok::Op("<"),
            '>' => Tok::Op(">"),
            '!' => Tok::Op("not"),
            '=' => Tok::Op("=="),
            _ => return Err(FormulaError::at(start, format!("無法辨識的字元「{c}」"))),
        };
        out.push((tok, start));
        i += 1;
    }
    out.push((Tok::Eof, chars.len()));
    Ok(out)
}

// ── Parser（Pratt） ──

#[derive(Debug, Clone, PartialEq)]
pub enum Expr {
    Lit(Value),
    Prop(String),
    Unary(&'static str, Box<Expr>),
    Binary(&'static str, Box<Expr>, Box<Expr>),
    Call(String, Vec<Expr>, usize),
    /// 變數：`current`、`index`（map / filter 裡面），或 let / lets 取的名字。
    Var(String, usize),
}

struct Parser {
    toks: Vec<(Tok, usize)>,
    i: usize,
}

fn binding(op: &str) -> Option<(u8, u8)> {
    Some(match op {
        "or" => (1, 2),
        "and" => (3, 4),
        "==" | "!=" => (5, 6),
        "<" | "<=" | ">" | ">=" => (7, 8),
        "+" | "-" => (9, 10),
        "*" | "/" | "%" => (11, 12),
        _ => return None,
    })
}

impl Parser {
    fn peek(&self) -> &Tok {
        &self.toks[self.i].0
    }
    fn pos(&self) -> usize {
        self.toks[self.i].1
    }
    fn next(&mut self) -> (Tok, usize) {
        let t = self.toks[self.i].clone();
        if self.i < self.toks.len() - 1 {
            self.i += 1;
        }
        t
    }

    fn expr(&mut self, min_bp: u8) -> Result<Expr, FormulaError> {
        let (tok, pos) = self.next();
        let lhs = match tok {
            Tok::Num(n) => Expr::Lit(Value::Number(n)),
            Tok::Str(s) => Expr::Lit(Value::Text(s)),
            Tok::LParen => {
                let e = self.expr(0)?;
                self.expect_rparen(pos)?;
                e
            }
            Tok::Op("-") => Expr::Unary("-", Box::new(self.expr(13)?)),
            Tok::Op("not") => Expr::Unary("not", Box::new(self.expr(13)?)),
            Tok::Ident(name) => match name.as_str() {
                "true" => Expr::Lit(Value::Bool(true)),
                "false" => Expr::Lit(Value::Bool(false)),
                "not" => Expr::Unary("not", Box::new(self.expr(13)?)),
                _ => {
                    if self.peek() != &Tok::LParen {
                        // 變數：能不能用由 check_functions 依範圍檢查
                        return Ok(self.postfix(Expr::Var(name, pos), min_bp)?);
                    }
                    self.next();
                    let mut args = Vec::new();
                    if self.peek() != &Tok::RParen {
                        loop {
                            args.push(self.expr(0)?);
                            if self.peek() == &Tok::Comma {
                                self.next();
                            } else {
                                break;
                            }
                        }
                    }
                    self.expect_rparen(pos)?;
                    if name == "prop" {
                        match args.as_slice() {
                            [Expr::Lit(Value::Text(p))] => Expr::Prop(p.clone()),
                            _ => return Err(FormulaError::at(pos, "prop() 需要一個欄位名稱字串，例如 prop(\"價格\")")),
                        }
                    } else {
                        Expr::Call(name, args, pos)
                    }
                }
            },
            Tok::Eof => return Err(FormulaError::at(pos, "運算式不完整")),
            other => return Err(FormulaError::at(pos, format!("這裡不應該出現 {}", tok_name(&other)))),
        };
        self.postfix(lhs, min_bp)
    }

    /// 左邊已經有運算元了，接著處理二元運算子。
    fn postfix(&mut self, mut lhs: Expr, min_bp: u8) -> Result<Expr, FormulaError> {
        loop {
            let op = match self.peek() {
                Tok::Op(op) => *op,
                Tok::Ident(w) if w == "and" => "and",
                Tok::Ident(w) if w == "or" => "or",
                _ => break,
            };
            let Some((l, r)) = binding(op) else { break };
            if l < min_bp {
                break;
            }
            self.next();
            let rhs = self.expr(r)?;
            lhs = Expr::Binary(op, Box::new(lhs), Box::new(rhs));
        }
        Ok(lhs)
    }

    fn expect_rparen(&mut self, open: usize) -> Result<(), FormulaError> {
        match self.next() {
            (Tok::RParen, _) => Ok(()),
            (_, p) => Err(FormulaError::at(p.max(open), "缺少右括號「)」")),
        }
    }
}

fn tok_name(t: &Tok) -> String {
    match t {
        Tok::RParen => "「)」".into(),
        Tok::Comma => "「,」".into(),
        Tok::Op(o) => format!("「{o}」"),
        other => format!("{other:?}"),
    }
}

pub fn parse(src: &str) -> Result<Expr, FormulaError> {
    let toks = lex(src)?;
    let mut p = Parser { toks, i: 0 };
    if p.peek() == &Tok::Eof {
        return Err(FormulaError::at(0, "公式是空的"));
    }
    let e = p.expr(0)?;
    if p.peek() != &Tok::Eof {
        return Err(FormulaError::at(p.pos(), format!("多出來的內容：{}", tok_name(p.peek()))));
    }
    Ok(e)
}

/// 運算式裡引用到的欄位名稱（用來排計算順序、偵測循環引用）。
pub fn referenced_props(e: &Expr, out: &mut Vec<String>) {
    match e {
        Expr::Prop(p) => out.push(p.clone()),
        Expr::Unary(_, a) => referenced_props(a, out),
        Expr::Binary(_, a, b) => {
            referenced_props(a, out);
            referenced_props(b, out);
        }
        Expr::Call(_, args, _) => args.iter().for_each(|a| referenced_props(a, out)),
        Expr::Lit(_) | Expr::Var(..) => {}
    }
}

/// 所有內建函式的名稱（給編輯器自動完成，也用來在解析後檢查拼字）。
pub const FUNCTIONS: &[&str] = &[
    "if", "and", "or", "not", "empty", "length", "concat", "join", "lower", "upper", "trim", "contains", "replace",
    "slice", "round", "floor", "ceil", "abs", "sqrt", "pow", "min", "max", "sum", "average", "toNumber", "format",
    "now", "today", "dateAdd", "dateBetween", "formatDate", "year", "month", "day", "parseDate",
    "map", "filter", "let", "lets", "at", "first", "last",
];

/// map / filter 裡面才有的變數。
const LIST_VARS: [&str; 2] = ["current", "index"];

/// 檢查函式名稱、參數個數（特殊形式），以及變數是不是在可以用的範圍裡。
pub fn check_functions(e: &Expr) -> Result<(), FormulaError> {
    check(e, &mut Vec::new())
}

fn check(e: &Expr, scope: &mut Vec<String>) -> Result<(), FormulaError> {
    match e {
        Expr::Var(name, pos) => {
            if scope.iter().any(|s| s == name) {
                Ok(())
            } else if LIST_VARS.contains(&name.as_str()) {
                Err(FormulaError::at(*pos, format!("「{name}」只能用在 map() 或 filter() 的第二個參數裡")))
            } else {
                Err(FormulaError::at(*pos, format!("不認得「{name}」：欄位請寫 prop(\"{name}\")，函式後面要接括號，變數要先用 let() 取名字")))
            }
        }
        Expr::Call(name, args, pos) => {
            if !FUNCTIONS.contains(&name.as_str()) {
                return Err(FormulaError::at(*pos, format!("沒有「{name}」這個函式")));
            }
            match name.as_str() {
                "map" | "filter" => {
                    let [list, body] = args.as_slice() else {
                        return Err(FormulaError::at(*pos, format!("{name}() 需要 2 個參數：{name}(清單, 運算式)")));
                    };
                    check(list, scope)?;
                    let n = scope.len();
                    scope.extend(LIST_VARS.iter().map(|s| s.to_string()));
                    let r = check(body, scope);
                    scope.truncate(n);
                    r
                }
                "let" | "lets" => {
                    if args.len() < 3 || args.len() % 2 == 0 || (name == "let" && args.len() != 3) {
                        let usage = if name == "let" { "let(名稱, 值, 運算式)" } else { "lets(名稱1, 值1, 名稱2, 值2, …, 運算式)" };
                        return Err(FormulaError::at(*pos, format!("{name}() 的寫法是 {usage}")));
                    }
                    let n = scope.len();
                    let (body, pairs) = args.split_last().unwrap();
                    let mut r = Ok(());
                    for pair in pairs.chunks(2) {
                        let Expr::Var(var, vpos) = &pair[0] else {
                            r = Err(FormulaError::at(*pos, format!("{name}() 的名稱要是一個字（不加引號），例如 let(x, 1, x + 1)")));
                            break;
                        };
                        if LIST_VARS.contains(&var.as_str()) || matches!(var.as_str(), "true" | "false" | "and" | "or" | "not") {
                            r = Err(FormulaError::at(*vpos, format!("「{var}」是保留字，請換一個名稱")));
                            break;
                        }
                        r = check(&pair[1], scope);
                        if r.is_err() {
                            break;
                        }
                        scope.push(var.clone());
                    }
                    if r.is_ok() {
                        r = check(body, scope);
                    }
                    scope.truncate(n);
                    r
                }
                _ => args.iter().try_for_each(|a| check(a, scope)),
            }
        }
        Expr::Unary(_, a) => check(a, scope),
        Expr::Binary(_, a, b) => check(a, scope).and_then(|_| check(b, scope)),
        Expr::Lit(_) | Expr::Prop(_) => Ok(()),
    }
}

/// 當成清單：清單本身、空值是空清單、其他值是只有一項的清單。
fn as_list(v: Value) -> Vec<Value> {
    match v {
        Value::List(l) => l,
        Value::Empty => vec![],
        other => vec![other],
    }
}

// ── 求值 ──

pub trait Context {
    fn prop(&mut self, name: &str) -> Result<Value, FormulaError>;
    /// 當地時間的「現在」。
    fn now(&self) -> DateValue;
}

fn num(v: &Value, what: &str) -> Result<f64, FormulaError> {
    match v {
        Value::Empty => Ok(0.0),
        other => other.to_number().ok_or_else(|| FormulaError::run(format!("{what}需要數字，但拿到「{}」", other.to_text()))),
    }
}

fn date(v: &Value) -> Result<Option<DateValue>, FormulaError> {
    match v {
        Value::Date(d) => Ok(Some(*d)),
        Value::Empty => Ok(None),
        Value::Text(s) => DateValue::parse(s).map(Some).ok_or_else(|| FormulaError::run(format!("「{s}」不是日期"))),
        other => Err(FormulaError::run(format!("需要日期，但拿到「{}」", other.to_text()))),
    }
}

fn flatten(args: Vec<Value>) -> Vec<Value> {
    args.into_iter()
        .flat_map(|v| match v {
            Value::List(l) => l,
            other => vec![other],
        })
        .collect()
}

pub fn eval(e: &Expr, ctx: &mut dyn Context) -> Result<Value, FormulaError> {
    ev(e, ctx, &mut Vec::new())
}

/// env：目前可以用的變數（後放的先找到，所以內層的 current 會蓋掉外層的）。
fn ev(e: &Expr, ctx: &mut dyn Context, env: &mut Vec<(String, Value)>) -> Result<Value, FormulaError> {
    match e {
        Expr::Lit(v) => Ok(v.clone()),
        Expr::Prop(name) => ctx.prop(name),
        Expr::Var(name, _) => env
            .iter()
            .rev()
            .find(|(n, _)| n == name)
            .map(|(_, v)| v.clone())
            .ok_or_else(|| FormulaError::run(format!("不認得「{name}」"))),
        Expr::Unary(op, a) => {
            let v = ev(a, ctx, env)?;
            Ok(match *op {
                "-" => Value::Number(-num(&v, "負號")?),
                _ => Value::Bool(!v.truthy()),
            })
        }
        Expr::Binary(op, a, b) => {
            if *op == "and" {
                return Ok(Value::Bool(ev(a, ctx, env)?.truthy() && ev(b, ctx, env)?.truthy()));
            }
            if *op == "or" {
                return Ok(Value::Bool(ev(a, ctx, env)?.truthy() || ev(b, ctx, env)?.truthy()));
            }
            let (l, r) = (ev(a, ctx, env)?, ev(b, ctx, env)?);
            binary(op, l, r)
        }
        Expr::Call(name, args, _) => match name.as_str() {
            "if" => {
                if args.len() != 3 {
                    return Err(FormulaError::run("if() 需要 3 個參數：if(條件, 成立時, 不成立時)"));
                }
                if ev(&args[0], ctx, env)?.truthy() { ev(&args[1], ctx, env) } else { ev(&args[2], ctx, env) }
            }
            "map" | "filter" => {
                let [list, body] = args.as_slice() else {
                    return Err(FormulaError::run(format!("{name}() 需要 2 個參數：{name}(清單, 運算式)")));
                };
                let items = as_list(ev(list, ctx, env)?);
                let mut out = Vec::with_capacity(items.len());
                for (i, item) in items.into_iter().enumerate() {
                    env.push(("current".into(), item.clone()));
                    env.push(("index".into(), Value::Number(i as f64)));
                    let r = ev(body, ctx, env);
                    env.truncate(env.len() - 2);
                    let r = r?;
                    if name == "map" {
                        out.push(r);
                    } else if r.truthy() {
                        out.push(item);
                    }
                }
                Ok(Value::List(out))
            }
            "let" | "lets" => {
                if args.len() < 3 || args.len() % 2 == 0 {
                    return Err(FormulaError::run(format!("{name}() 的參數個數不對")));
                }
                let n = env.len();
                let (body, pairs) = args.split_last().unwrap();
                for pair in pairs.chunks(2) {
                    let Expr::Var(var, _) = &pair[0] else {
                        env.truncate(n);
                        return Err(FormulaError::run(format!("{name}() 的名稱要是一個字")));
                    };
                    match ev(&pair[1], ctx, env) {
                        Ok(v) => env.push((var.clone(), v)),
                        Err(e) => {
                            env.truncate(n);
                            return Err(e);
                        }
                    }
                }
                let r = ev(body, ctx, env);
                env.truncate(n);
                r
            }
            _ => {
                let vals = args.iter().map(|a| ev(a, ctx, env)).collect::<Result<Vec<_>, _>>()?;
                call(name, vals, ctx)
            }
        },
    }
}

fn binary(op: &str, l: Value, r: Value) -> Result<Value, FormulaError> {
    Ok(match op {
        "+" => match (&l, &r) {
            (Value::Text(_), _) | (_, Value::Text(_)) | (Value::List(_), _) | (_, Value::List(_)) => {
                Value::Text(format!("{}{}", l.to_text(), r.to_text()))
            }
            (Value::Date(_), _) | (_, Value::Date(_)) => {
                return Err(FormulaError::run("日期請用 dateAdd() 計算"));
            }
            _ => Value::Number(num(&l, "加法")? + num(&r, "加法")?),
        },
        "-" => Value::Number(num(&l, "減法")? - num(&r, "減法")?),
        "*" => Value::Number(num(&l, "乘法")? * num(&r, "乘法")?),
        "/" => {
            let d = num(&r, "除法")?;
            if d == 0.0 {
                return Err(FormulaError::run("除以 0"));
            }
            Value::Number(num(&l, "除法")? / d)
        }
        "%" => {
            let d = num(&r, "餘數")?;
            if d == 0.0 {
                return Err(FormulaError::run("除以 0"));
            }
            Value::Number(num(&l, "餘數")?.rem_euclid(d))
        }
        "==" => Value::Bool(l.loose_eq(&r)),
        "!=" => Value::Bool(!l.loose_eq(&r)),
        "<" | "<=" | ">" | ">=" => {
            let ord = match (&l, &r) {
                (Value::Text(_), Value::Text(_)) | (Value::Date(_), Value::Date(_)) => l.compare(&r),
                _ => num(&l, "比較")?.partial_cmp(&num(&r, "比較")?).unwrap_or(std::cmp::Ordering::Equal),
            };
            Value::Bool(match op {
                "<" => ord.is_lt(),
                "<=" => ord.is_le(),
                ">" => ord.is_gt(),
                _ => ord.is_ge(),
            })
        }
        _ => unreachable!("未知的運算子 {op}"),
    })
}

fn arity(name: &str, args: &[Value], min: usize, max: usize) -> Result<(), FormulaError> {
    if args.len() < min || args.len() > max {
        let want = if min == max { format!("{min}") } else { format!("{min}～{max}") };
        return Err(FormulaError::run(format!("{name}() 需要 {want} 個參數，但給了 {}", args.len())));
    }
    Ok(())
}

fn call(name: &str, a: Vec<Value>, ctx: &mut dyn Context) -> Result<Value, FormulaError> {
    let text = |i: usize| a.get(i).map(Value::to_text).unwrap_or_default();
    Ok(match name {
        "and" => Value::Bool(a.iter().all(Value::truthy)),
        "or" => Value::Bool(a.iter().any(Value::truthy)),
        "not" => {
            arity(name, &a, 1, 1)?;
            Value::Bool(!a[0].truthy())
        }
        "at" => {
            arity(name, &a, 2, 2)?;
            let mut it = a.into_iter();
            let list = as_list(it.next().unwrap());
            let i = num(&it.next().unwrap(), "at() 的位置")?;
            // 負數從後面數（-1 是最後一個）
            let idx = if i < 0.0 { list.len() as f64 + i } else { i };
            if idx < 0.0 || idx.fract() != 0.0 { Value::Empty } else { list.into_iter().nth(idx as usize).unwrap_or(Value::Empty) }
        }
        "first" | "last" => {
            arity(name, &a, 1, 1)?;
            let list = as_list(a.into_iter().next().unwrap());
            let v = if name == "first" { list.into_iter().next() } else { list.into_iter().last() };
            v.unwrap_or(Value::Empty)
        }
        "empty" => {
            arity(name, &a, 1, 1)?;
            Value::Bool(a[0].is_empty())
        }
        "length" => {
            arity(name, &a, 1, 1)?;
            Value::Number(match &a[0] {
                Value::List(l) => l.len() as f64,
                Value::Empty => 0.0,
                other => other.to_text().chars().count() as f64,
            })
        }
        "concat" => Value::Text(a.iter().map(Value::to_text).collect()),
        "join" => {
            arity(name, &a, 1, 2)?;
            let sep = if a.len() > 1 { text(1) } else { ", ".into() };
            Value::Text(flatten(vec![a[0].clone()]).iter().map(Value::to_text).collect::<Vec<_>>().join(&sep))
        }
        "lower" => Value::Text(text(0).to_lowercase()),
        "upper" => Value::Text(text(0).to_uppercase()),
        "trim" => Value::Text(text(0).trim().to_string()),
        "contains" => {
            arity(name, &a, 2, 2)?;
            match &a[0] {
                Value::List(l) => Value::Bool(l.iter().any(|v| v.loose_eq(&a[1]))),
                other => Value::Bool(other.to_text().contains(&text(1))),
            }
        }
        "replace" => {
            arity(name, &a, 3, 3)?;
            Value::Text(text(0).replace(&text(1), &text(2)))
        }
        "slice" => {
            arity(name, &a, 2, 3)?;
            let chars: Vec<char> = text(0).chars().collect();
            let start = (num(&a[1], "slice")?.max(0.0) as usize).min(chars.len());
            let end = if a.len() > 2 { (num(&a[2], "slice")?.max(0.0) as usize).min(chars.len()) } else { chars.len() };
            Value::Text(chars[start..end.max(start)].iter().collect())
        }
        "round" => {
            arity(name, &a, 1, 2)?;
            let digits = if a.len() > 1 { num(&a[1], "round")? } else { 0.0 };
            let f = 10f64.powi(digits as i32);
            Value::Number((num(&a[0], "round")? * f).round() / f)
        }
        "floor" => Value::Number(num(a.first().unwrap_or(&Value::Empty), "floor")?.floor()),
        "ceil" => Value::Number(num(a.first().unwrap_or(&Value::Empty), "ceil")?.ceil()),
        "abs" => Value::Number(num(a.first().unwrap_or(&Value::Empty), "abs")?.abs()),
        "sqrt" => {
            let x = num(a.first().unwrap_or(&Value::Empty), "sqrt")?;
            if x < 0.0 {
                return Err(FormulaError::run("sqrt() 不能用在負數"));
            }
            Value::Number(x.sqrt())
        }
        "pow" => {
            arity(name, &a, 2, 2)?;
            Value::Number(num(&a[0], "pow")?.powf(num(&a[1], "pow")?))
        }
        "min" | "max" | "sum" | "average" => {
            let nums: Vec<f64> = flatten(a)
                .iter()
                .filter(|v| !v.is_empty())
                .map(|v| num(v, name))
                .collect::<Result<_, _>>()?;
            if nums.is_empty() {
                return Ok(if name == "sum" { Value::Number(0.0) } else { Value::Empty });
            }
            Value::Number(match name {
                "min" => nums.iter().cloned().fold(f64::INFINITY, f64::min),
                "max" => nums.iter().cloned().fold(f64::NEG_INFINITY, f64::max),
                "sum" => nums.iter().sum(),
                _ => nums.iter().sum::<f64>() / nums.len() as f64,
            })
        }
        "toNumber" => {
            arity(name, &a, 1, 1)?;
            a[0].to_number().map(Value::Number).unwrap_or(Value::Empty)
        }
        "format" => {
            arity(name, &a, 1, 1)?;
            Value::Text(a[0].to_text())
        }
        "now" => Value::Date(ctx.now()),
        "today" => {
            let n = ctx.now();
            Value::Date(DateValue { minutes: n.minutes.div_euclid(1440) * 1440, time: false })
        }
        "parseDate" => {
            arity(name, &a, 1, 1)?;
            date(&a[0])?.map(Value::Date).unwrap_or(Value::Empty)
        }
        "dateAdd" => {
            arity(name, &a, 3, 3)?;
            let Some(d) = date(&a[0])? else { return Ok(Value::Empty) };
            let unit = text(2);
            d.add(num(&a[1], "dateAdd")? as i64, &unit)
                .map(Value::Date)
                .ok_or_else(|| FormulaError::run(format!("不支援的時間單位「{unit}」")))?
        }
        "dateBetween" => {
            arity(name, &a, 3, 3)?;
            let (Some(x), Some(y)) = (date(&a[0])?, date(&a[1])?) else { return Ok(Value::Empty) };
            let unit = text(2);
            // 跟 Notion 一樣：dateBetween(a, b) = a - b
            Value::Number(
                DateValue::between(&y, &x, &unit).ok_or_else(|| FormulaError::run(format!("不支援的時間單位「{unit}」")))?,
            )
        }
        "formatDate" => {
            arity(name, &a, 2, 2)?;
            match date(&a[0])? {
                Some(d) => Value::Text(d.format(&text(1))),
                None => Value::Empty,
            }
        }
        "year" | "month" | "day" => {
            arity(name, &a, 1, 1)?;
            let Some(d) = date(&a[0])? else { return Ok(Value::Empty) };
            let (y, m, dd) = d.ymd();
            Value::Number(match name {
                "year" => y as f64,
                "month" => m as f64,
                _ => dd as f64,
            })
        }
        other => return Err(FormulaError::run(format!("沒有「{other}」這個函式"))),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    struct Ctx(HashMap<String, Value>);
    impl Context for Ctx {
        fn prop(&mut self, name: &str) -> Result<Value, FormulaError> {
            self.0.get(name).cloned().ok_or_else(|| FormulaError::run(format!("找不到欄位「{name}」")))
        }
        fn now(&self) -> DateValue {
            DateValue::parse("2026-11-30T10:30").unwrap()
        }
    }

    fn run(src: &str) -> Result<Value, FormulaError> {
        let mut ctx = Ctx(HashMap::from([
            ("價格".to_string(), Value::Number(120.0)),
            ("數量".to_string(), Value::Number(3.0)),
            ("名稱".to_string(), Value::Text("蘋果".into())),
            ("完成".to_string(), Value::Bool(true)),
            ("到期".to_string(), Value::Date(DateValue::parse("2026-12-25").unwrap())),
            ("標籤".to_string(), Value::List(vec![Value::Text("a".into()), Value::Text("b".into())])),
            ("空".to_string(), Value::Empty),
        ]));
        let e = parse(src)?;
        check_functions(&e)?;
        eval(&e, &mut ctx)
    }

    fn show(src: &str) -> String {
        match run(src) {
            Ok(v) => v.display(),
            Err(e) => format!("ERR {}", e.message),
        }
    }

    #[test]
    fn list_functions_map_filter() {
        assert_eq!(show(r#"map(prop("標籤"), upper(current))"#), "A, B");
        assert_eq!(show(r#"map(prop("標籤"), concat(index, ":", current))"#), "0:a, 1:b");
        assert_eq!(show(r#"filter(prop("標籤"), current != "a")"#), "b");
        assert_eq!(show(r#"length(filter(prop("標籤"), current == "z"))"#), "0");
        // 不是清單的值當成一項；空值是空清單
        assert_eq!(show(r#"map(prop("價格"), current * 2)"#), "240");
        assert_eq!(show(r#"length(map(prop("空"), current))"#), "0");
        // 巢狀：內層的 current 蓋掉外層的
        assert_eq!(show(r#"map(prop("標籤"), join(map(prop("標籤"), concat(current, "!")), "+"))"#), "a!+b!, a!+b!");
        assert_eq!(show(r#"sum(map(prop("標籤"), index + 1))"#), "3");
    }

    #[test]
    fn list_functions_let_and_access() {
        assert_eq!(show(r#"let(x, prop("價格") * 2, x + 1)"#), "241");
        assert_eq!(show(r#"lets(a, 2, b, a * 10, a + b)"#), "22");
        assert_eq!(show(r#"let(tags, prop("標籤"), concat(first(tags), last(tags)))"#), "ab");
        assert_eq!(show(r#"at(prop("標籤"), 1)"#), "b");
        assert_eq!(show(r#"at(prop("標籤"), -1)"#), "b");
        assert_eq!(show(r#"at(prop("標籤"), 5)"#), "");
        assert_eq!(show(r#"let(x, 1, map(prop("標籤"), concat(current, x)))"#), "a1, b1");
    }

    #[test]
    fn list_functions_scope_errors() {
        let err = |src: &str| parse(src).and_then(|e| check_functions(&e)).unwrap_err();
        assert!(err("current + 1").message.contains("只能用在 map()"));
        assert!(err("foo + 1").message.contains("不認得「foo」"));
        assert!(err("let(x, 1, y)").message.contains("不認得「y」"));
        assert!(err("let(\"x\", 1, 2)").message.contains("名稱要是一個字"));
        assert!(err("let(current, 1, 2)").message.contains("保留字"));
        assert!(err("let(x, 1)").message.contains("let(名稱, 值, 運算式)"));
        assert!(err("map(prop(\"標籤\"))").message.contains("2 個參數"));
        // let 的名稱只在後面的運算式裡有效
        assert!(err("let(x, x, 1)").message.contains("不認得「x」"));
        assert_eq!(err("1 + foo").pos, Some(4));
    }

    #[test]
    fn arithmetic_and_precedence() {
        assert_eq!(show(r#"prop("價格") * prop("數量")"#), "360");
        assert_eq!(show("1 + 2 * 3"), "7");
        assert_eq!(show("(1 + 2) * 3"), "9");
        assert_eq!(show("-2 + 5"), "3");
        assert_eq!(show("10 / 4"), "2.5");
        assert_eq!(show("7 % 3"), "1");
        assert_eq!(show("0.1 + 0.2"), "0.3");
        assert_eq!(show("1 / 0"), "ERR 除以 0");
    }

    #[test]
    fn logic_and_if() {
        assert_eq!(show(r#"if(prop("價格") > 100, "貴", "便宜")"#), "貴");
        assert_eq!(show(r#"prop("完成") and prop("價格") > 1000"#), "");
        assert_eq!(run(r#"prop("完成") && not false"#).unwrap(), Value::Bool(true));
        assert_eq!(run("1 == 1 or 1 / 0 == 1").unwrap(), Value::Bool(true), "or 會短路");
        assert_eq!(run(r#"!empty(prop("名稱"))"#).unwrap(), Value::Bool(true));
        assert_eq!(run(r#"empty(prop("空"))"#).unwrap(), Value::Bool(true));
    }

    #[test]
    fn text_functions() {
        assert_eq!(show(r#"prop("名稱") + " x" + prop("數量")"#), "蘋果 x3");
        assert_eq!(show(r#"concat("a", 1, true)"#), "a1true");
        assert_eq!(show(r#"length(prop("名稱"))"#), "2");
        assert_eq!(show(r#"length(prop("標籤"))"#), "2");
        assert_eq!(show(r#"upper("abc")"#), "ABC");
        assert_eq!(show(r#"replace("a-b-c", "-", "/")"#), "a/b/c");
        assert_eq!(show(r#"slice("你好世界", 1, 3)"#), "好世");
        assert_eq!(run(r#"contains(prop("標籤"), "b")"#).unwrap(), Value::Bool(true));
        assert_eq!(show(r#"join(prop("標籤"), " / ")"#), "a / b");
    }

    #[test]
    fn number_functions() {
        assert_eq!(show("round(3.14159, 2)"), "3.14");
        assert_eq!(show("max(1, 5, 3)"), "5");
        assert_eq!(show("sum(1, 2, 3)"), "6");
        assert_eq!(show("average(2, 4)"), "3");
        assert_eq!(show(r#"toNumber("42")"#), "42");
        assert_eq!(show("pow(2, 10)"), "1024");
    }

    #[test]
    fn date_functions() {
        assert_eq!(show("today()"), "2026-11-30");
        assert_eq!(show("now()"), "2026-11-30 10:30");
        assert_eq!(show(r#"dateBetween(prop("到期"), today(), "days")"#), "25");
        assert_eq!(show(r#"dateAdd(prop("到期"), 1, "weeks")"#), "2027-01-01");
        assert_eq!(show(r#"formatDate(prop("到期"), "YYYY/MM/DD")"#), "2026/12/25");
        assert_eq!(show(r#"month(prop("到期"))"#), "12");
        assert_eq!(run(r#"prop("到期") > today()"#).unwrap(), Value::Bool(true));
    }

    #[test]
    fn syntax_errors_have_positions() {
        let e = parse("1 + ").unwrap_err();
        assert_eq!(e.message, "運算式不完整");
        let e = parse(r#"if(1, 2"#).unwrap_err();
        assert!(e.message.contains("右括號"), "{e:?}");
        let e = parse(r#""abc"#).unwrap_err();
        assert!(e.message.contains("引號"));
        let e = parse("1 2").unwrap_err();
        assert_eq!(e.pos, Some(2));
        let e = parse("prop(1)").unwrap_err();
        assert!(e.message.contains("欄位名稱"));
        let e = check_functions(&parse("foo(1)").unwrap()).unwrap_err();
        assert!(e.message.contains("foo"));
        assert!(parse("").is_err());
    }

    #[test]
    fn runtime_errors() {
        assert!(show(r#"prop("不存在")"#).starts_with("ERR"));
        assert!(show(r#"prop("名稱") * 2"#).contains("需要數字"));
        assert!(show("if(1, 2)").contains("3 個參數"));
    }

    #[test]
    fn smart_quotes_are_accepted() {
        assert_eq!(show("prop(“價格”) + 1"), "121");
    }

    #[test]
    fn referenced_props_are_collected() {
        let mut out = vec![];
        referenced_props(&parse(r#"prop("a") + if(prop("b"), prop("c"), 1)"#).unwrap(), &mut out);
        assert_eq!(out, vec!["a", "b", "c"]);
    }
}
