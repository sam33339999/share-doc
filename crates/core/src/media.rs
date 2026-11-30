//! GIF 時間軸：解碼、計算每一格的時間、任意跳轉、縮圖條。
//!
//! 記憶體策略：每一格只存「調色盤索引」（1 byte / 像素），另外每隔 [`KEYFRAME_EVERY`] 格存一張
//! 完整的 RGBA 畫布當跳轉點。跳到第 i 格時，從最近的跳轉點往後疊加，最多疊 KEYFRAME_EVERY - 1 格。
//! 播放時是一格接一格要：記住上一次畫到哪裡（cursor），下一格只要再疊一格。
//!
//! [`Gif`] 和 [`GifSlot`] 都可以跨執行緒使用：桌面版在 libuv 的背景執行緒解碼、畫格，不卡住 main process。

use std::collections::VecDeque;
use std::io::Cursor;
use std::num::NonZeroU64;
use std::sync::{Arc, Mutex, OnceLock};

use gif::{ColorOutput, DecodeOptions, DisposalMethod, MemoryLimit};
use serde::Serialize;

use crate::{Error, Result};

pub const KEYFRAME_EVERY: usize = 20;
/// 解碼後的索引資料總量上限（超過就拒絕，避免解壓縮炸彈）。
pub const MAX_DECODED_BYTES: usize = 256 * 1024 * 1024;
/// 單一畫布的像素上限（4096 × 4096）。
pub const MAX_CANVAS_PIXELS: usize = 4096 * 4096;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct GifInfo {
    pub width: u32,
    pub height: u32,
    pub frame_count: u32,
    /// 每一格的停留時間（毫秒；≤ 10ms 的格子當成 100ms，跟瀏覽器的播放行為一致）。
    pub delays: Vec<u32>,
    /// 每一格的開始時間（毫秒）。
    pub starts: Vec<u32>,
    pub duration: u32,
    /// 重播次數；None 代表無限重播。
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub loop_count: Option<u32>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct GifThumbsMeta {
    /// 縮圖對應的格數（依時間平均分布）。
    pub frames: Vec<u32>,
    pub thumb_width: u32,
    pub thumb_height: u32,
}

struct FrameRec {
    left: usize,
    top: usize,
    width: usize,
    height: usize,
    indices: Vec<u8>,
    palette: Option<Arc<[u8]>>,
    transparent: Option<u8>,
    dispose: DisposalMethod,
}

pub struct Gif {
    width: usize,
    height: usize,
    global_palette: Option<Arc<[u8]>>,
    frames: Vec<FrameRec>,
    /// keyframes[k] = 畫第 k * KEYFRAME_EVERY 格「之前」的畫布狀態（前一格已經處理完 disposal）。
    keyframes: Vec<Vec<u8>>,
    info: GifInfo,
    /// 上一次 [`Gif::frame`] 停下來的位置：(下一格的 index, 畫那一格「之前」的畫布)。
    cursor: Mutex<Option<(usize, Vec<u8>)>>,
}

fn effective_delay(centis: u16) -> u32 {
    let ms = centis as u32 * 10;
    if ms <= 10 { 100 } else { ms }
}

impl Gif {
    pub fn decode(data: &[u8]) -> Result<Gif> {
        let bad = |e: gif::DecodingError| Error::Invalid(format!("無法解碼 GIF：{e}"));
        let mut opts = DecodeOptions::new();
        opts.set_color_output(ColorOutput::Indexed);
        opts.set_memory_limit(MemoryLimit::Bytes(NonZeroU64::new(64 * 1024 * 1024).unwrap()));
        let mut dec = opts.read_info(Cursor::new(data)).map_err(bad)?;
        let (width, height) = (dec.width() as usize, dec.height() as usize);
        if width == 0 || height == 0 || width * height > MAX_CANVAS_PIXELS {
            return Err(Error::Invalid(format!("GIF 尺寸不支援：{width}×{height}")));
        }
        let global_palette: Option<Arc<[u8]>> = dec.global_palette().map(Arc::from);
        let loop_count = match dec.repeat() {
            gif::Repeat::Infinite => None,
            gif::Repeat::Finite(n) => Some(n as u32),
        };
        let mut frames = Vec::new();
        let mut delays = Vec::new();
        let mut total = 0usize;
        while let Some(f) = dec.read_next_frame().map_err(bad)? {
            total += f.buffer.len();
            if total > MAX_DECODED_BYTES {
                return Err(Error::Invalid("GIF 太大，無法建立時間軸".into()));
            }
            delays.push(effective_delay(f.delay));
            frames.push(FrameRec {
                left: f.left as usize,
                top: f.top as usize,
                width: f.width as usize,
                height: f.height as usize,
                indices: f.buffer.to_vec(),
                palette: f.palette.as_deref().map(Arc::from),
                transparent: f.transparent,
                dispose: f.dispose,
            });
        }
        if frames.is_empty() {
            return Err(Error::Invalid("GIF 沒有任何畫面".into()));
        }
        let mut starts = Vec::with_capacity(delays.len());
        let mut t = 0u32;
        for d in &delays {
            starts.push(t);
            t = t.saturating_add(*d);
        }
        let info = GifInfo {
            width: width as u32,
            height: height as u32,
            frame_count: frames.len() as u32,
            delays,
            starts,
            duration: t,
            loop_count,
        };
        let mut gif = Gif { width, height, global_palette, frames, keyframes: vec![], info, cursor: Mutex::new(None) };
        gif.build_keyframes();
        Ok(gif)
    }

    pub fn info(&self) -> &GifInfo {
        &self.info
    }

    fn draw(&self, canvas: &mut [u8], f: &FrameRec) {
        let Some(pal) = f.palette.as_ref().or(self.global_palette.as_ref()) else { return };
        for y in 0..f.height {
            let cy = f.top + y;
            if cy >= self.height {
                break;
            }
            for x in 0..f.width {
                let cx = f.left + x;
                if cx >= self.width {
                    break;
                }
                let Some(&idx) = f.indices.get(y * f.width + x) else { return };
                if Some(idx) == f.transparent {
                    continue;
                }
                let p = idx as usize * 3;
                if p + 2 >= pal.len() {
                    continue;
                }
                let o = (cy * self.width + cx) * 4;
                canvas[o..o + 4].copy_from_slice(&[pal[p], pal[p + 1], pal[p + 2], 255]);
            }
        }
    }

    fn clear_rect(&self, canvas: &mut [u8], f: &FrameRec) {
        for y in f.top..(f.top + f.height).min(self.height) {
            let a = (y * self.width + f.left.min(self.width)) * 4;
            let b = (y * self.width + (f.left + f.width).min(self.width)) * 4;
            canvas[a..b].fill(0);
        }
    }

    /// 畫第 i 格；`want` 時回傳畫完之後（disposal 之前）的畫面。canvas 會變成「畫第 i+1 格之前」的狀態。
    /// 只在需要時複製畫布（大張 GIF 一張畫布就有好幾 MB）。
    fn step(&self, canvas: &mut Vec<u8>, i: usize, want: bool) -> Option<Vec<u8>> {
        let f = &self.frames[i];
        let saved = (f.dispose == DisposalMethod::Previous).then(|| canvas.clone());
        self.draw(canvas, f);
        let out = want.then(|| canvas.clone());
        match f.dispose {
            DisposalMethod::Background => self.clear_rect(canvas, f),
            DisposalMethod::Previous => *canvas = saved.unwrap(),
            _ => {}
        }
        out
    }

    fn build_keyframes(&mut self) {
        let mut canvas = vec![0u8; self.width * self.height * 4];
        let mut keys = Vec::new();
        for i in 0..self.frames.len() {
            if i % KEYFRAME_EVERY == 0 {
                keys.push(canvas.clone());
            }
            self.step(&mut canvas, i, false);
        }
        self.keyframes = keys;
    }

    /// 第 index 格的完整畫面（RGBA，width × height × 4）。
    /// 從上一次停下的位置接著畫（播放時只要疊一格）；接不上就從最近的跳轉點開始。
    pub fn frame(&self, index: usize) -> Result<Vec<u8>> {
        if index >= self.frames.len() {
            return Err(Error::Invalid(format!("沒有第 {index} 格")));
        }
        let start = index / KEYFRAME_EVERY * KEYFRAME_EVERY;
        let mut cursor = self.cursor.lock().unwrap_or_else(|p| p.into_inner());
        let (mut i, mut canvas) = match cursor.take() {
            Some((next, canvas)) if (start..=index).contains(&next) => (next, canvas),
            old => {
                let key = &self.keyframes[index / KEYFRAME_EVERY];
                let mut canvas = old.map(|(_, c)| c).unwrap_or_default();
                canvas.clear();
                canvas.extend_from_slice(key);
                (start, canvas)
            }
        };
        while i < index {
            self.step(&mut canvas, i, false);
            i += 1;
        }
        let out = self.step(&mut canvas, index, true).unwrap();
        *cursor = Some((index + 1, canvas));
        Ok(out)
    }

    /// 依時間平均挑最多 `max` 格，縮成高度 `thumb_height` 的縮圖，橫向拼成一張 RGBA sprite。
    pub fn thumbnails(&self, max: usize, thumb_height: usize) -> (GifThumbsMeta, Vec<u8>) {
        let n = self.frames.len();
        let count = max.clamp(1, n);
        let duration = self.info.duration.max(1) as u64;
        let mut picks: Vec<usize> = (0..count)
            .map(|j| {
                let t = (duration * j as u64 / count as u64) as u32;
                self.info.starts.partition_point(|&s| s <= t).saturating_sub(1)
            })
            .collect();
        picks.dedup();
        let th = thumb_height.clamp(1, self.height); // 不放大
        let tw = ((self.width * th) as f64 / self.height as f64).round().max(1.0) as usize;
        let sprite_w = tw * picks.len();
        let mut sprite = vec![0u8; sprite_w * th * 4];
        // 依序往前算比每次都從跳轉點開始快
        let mut canvas = vec![0u8; self.width * self.height * 4];
        let mut next = 0usize;
        for (slot, &fi) in picks.iter().enumerate() {
            let mut out = None;
            while next <= fi {
                out = self.step(&mut canvas, next, next == fi);
                next += 1;
            }
            let Some(out) = out.or_else(|| self.frame(fi).ok()) else { continue };
            for y in 0..th {
                let sy = y * self.height / th;
                for x in 0..tw {
                    let sx = x * self.width / tw;
                    let s = (sy * self.width + sx) * 4;
                    let d = (y * sprite_w + slot * tw + x) * 4;
                    sprite[d..d + 4].copy_from_slice(&out[s..s + 4]);
                }
            }
        }
        (GifThumbsMeta { frames: picks.iter().map(|&f| f as u32).collect(), thumb_width: tw as u32, thumb_height: th as u32 }, sprite)
    }
}

/// 一個 GIF 的解碼結果。第一次用到時才解碼，而且可以在別的執行緒解碼（見 [`GifHandle`]）。
#[derive(Default)]
pub struct GifSlot {
    gif: OnceLock<Arc<Gif>>,
    /// 同一個 GIF 同時只解碼一次：後到的等前一個解完直接拿結果。
    decoding: Mutex<()>,
}

impl GifSlot {
    pub fn get(&self) -> Option<Arc<Gif>> {
        self.gif.get().cloned()
    }

    fn decode(&self, bytes: &[u8]) -> Result<Arc<Gif>> {
        let _lock = self.decoding.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(g) = self.gif.get() {
            return Ok(g.clone());
        }
        let g = Arc::new(Gif::decode(bytes)?);
        Ok(self.gif.get_or_init(|| g).clone())
    }
}

/// 拿到 GIF 需要的東西：已經解碼好的，或是「原始檔 + 解完要放哪裡」。
/// 在持有 Workspace 的執行緒取得（只讀快取和儲存層，很快），[`GifHandle::resolve`] 可以搬到別的執行緒做。
pub struct GifHandle {
    slot: Arc<GifSlot>,
    /// 還沒解碼時的原始檔。
    bytes: Option<Vec<u8>>,
}

impl GifHandle {
    pub fn resolve(&self) -> Result<Arc<Gif>> {
        match self.slot.get() {
            Some(g) => Ok(g),
            None => self.slot.decode(self.bytes.as_deref().unwrap_or_default()),
        }
    }
}

/// 最近用過的幾個 GIF（解碼結果），避免每次跳轉都重新解碼。
pub struct GifCache {
    entries: VecDeque<(String, Arc<GifSlot>)>,
    capacity: usize,
}

impl GifCache {
    pub fn new(capacity: usize) -> Self {
        Self { entries: VecDeque::new(), capacity }
    }

    /// 已經解碼好了。
    pub fn contains(&self, id: &str) -> bool {
        self.entries.iter().any(|(k, s)| k == id && s.get().is_some())
    }

    /// 取得 id 的 GIF；還沒解碼的話用 `load` 讀出原始檔，交給 [`GifHandle::resolve`] 解碼。
    pub fn handle(&mut self, id: &str, load: impl FnOnce() -> Result<Vec<u8>>) -> Result<GifHandle> {
        if let Some(pos) = self.entries.iter().position(|(k, _)| k == id) {
            let e = self.entries.remove(pos).unwrap();
            let slot = e.1.clone();
            self.entries.push_front(e);
            let bytes = if slot.get().is_some() { None } else { Some(load()?) };
            return Ok(GifHandle { slot, bytes });
        }
        // 讀不到原始檔（例如還沒從 Relay 下載）就不佔快取的位置
        let bytes = load()?;
        let slot = Arc::new(GifSlot::default());
        self.entries.push_front((id.to_string(), slot.clone()));
        self.entries.truncate(self.capacity);
        Ok(GifHandle { slot, bytes: Some(bytes) })
    }

    pub fn get_or_load(&mut self, id: &str, load: impl FnOnce() -> Result<Vec<u8>>) -> Result<Arc<Gif>> {
        self.handle(id, load)?.resolve()
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use gif::{Encoder, Frame, Repeat};

    /// 測試用的 GIF：調色盤 0=黑 1=紅 2=綠 3=藍，透明色是 0。
    pub fn make_gif(w: u16, h: u16, frames: &[(u16, u16, u16, u16, u8, u16, DisposalMethod)]) -> Vec<u8> {
        let palette = [0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255];
        let mut out = Vec::new();
        {
            let mut enc = Encoder::new(&mut out, w, h, &palette).unwrap();
            enc.set_repeat(Repeat::Infinite).unwrap();
            for &(left, top, fw, fh, color, delay, dispose) in frames {
                let mut f = Frame::from_indexed_pixels(fw, fh, vec![color; fw as usize * fh as usize], Some(0));
                f.left = left;
                f.top = top;
                f.delay = delay;
                f.dispose = dispose;
                enc.write_frame(&f).unwrap();
            }
        }
        out
    }

    fn px(img: &[u8], w: usize, x: usize, y: usize) -> [u8; 4] {
        let o = (y * w + x) * 4;
        [img[o], img[o + 1], img[o + 2], img[o + 3]]
    }

    const RED: [u8; 4] = [255, 0, 0, 255];
    const GREEN: [u8; 4] = [0, 255, 0, 255];
    const CLEAR: [u8; 4] = [0, 0, 0, 0];

    #[test]
    fn delays_and_timeline() {
        let g = Gif::decode(&make_gif(4, 4, &[
            (0, 0, 4, 4, 1, 5, DisposalMethod::Keep),  // 50ms
            (0, 0, 4, 4, 2, 0, DisposalMethod::Keep),  // 0 → 100ms
            (0, 0, 4, 4, 3, 1, DisposalMethod::Keep),  // 10ms → 100ms
        ])).unwrap();
        let i = g.info();
        assert_eq!(i.delays, vec![50, 100, 100]);
        assert_eq!(i.starts, vec![0, 50, 150]);
        assert_eq!(i.duration, 250);
        assert_eq!(i.loop_count, None);
    }

    #[test]
    fn disposal_methods() {
        // 1：整張紅；2：左上 2×2 綠，結束後清除（Background）；3：右下 1×1 綠，結束後還原（Previous）；4：什麼都不畫（透明）
        let g = Gif::decode(&make_gif(4, 4, &[
            (0, 0, 4, 4, 1, 10, DisposalMethod::Keep),
            (0, 0, 2, 2, 2, 10, DisposalMethod::Background),
            (3, 3, 1, 1, 2, 10, DisposalMethod::Previous),
            (0, 0, 1, 1, 0, 10, DisposalMethod::Keep),
        ])).unwrap();
        let f1 = g.frame(1).unwrap();
        assert_eq!(px(&f1, 4, 0, 0), GREEN);
        assert_eq!(px(&f1, 4, 3, 3), RED);
        let f2 = g.frame(2).unwrap();
        assert_eq!(px(&f2, 4, 0, 0), CLEAR, "上一格是 Background：左上被清成透明");
        assert_eq!(px(&f2, 4, 3, 3), GREEN);
        let f3 = g.frame(3).unwrap();
        assert_eq!(px(&f3, 4, 3, 3), RED, "上一格是 Previous：還原成紅色");
        assert_eq!(px(&f3, 4, 2, 2), RED);
    }

    #[test]
    fn seeking_matches_sequential_playback() {
        // 50 格：每格只改一個像素（局部更新），跳轉結果必須跟從頭播一樣
        let frames: Vec<_> = (0..50u16)
            .map(|i| ((i % 8), (i / 8) % 8, 1, 1, (i % 3 + 1) as u8, 4, if i % 7 == 0 { DisposalMethod::Previous } else { DisposalMethod::Keep }))
            .collect();
        let g = Gif::decode(&make_gif(8, 8, &frames)).unwrap();
        let mut canvas = vec![0u8; 8 * 8 * 4];
        for i in 0..50 {
            let seq = g.step(&mut canvas, i, true).unwrap();
            assert_eq!(g.frame(i).unwrap(), seq, "第 {i} 格");
        }
        assert!(g.frame(50).is_err());
    }

    #[test]
    fn frame_in_any_order_matches_sequential_playback() {
        // 播放時會接著上一次的位置畫（cursor）；往回跳、跳過幾格、跨過跳轉點都要跟從頭播一樣
        let frames: Vec<_> = (0..50u16)
            .map(|i| ((i % 8), (i / 8) % 8, 2, 1, (i % 3 + 1) as u8, 4, match i % 5 {
                0 => DisposalMethod::Previous,
                3 => DisposalMethod::Background,
                _ => DisposalMethod::Keep,
            }))
            .collect();
        let g = Gif::decode(&make_gif(9, 8, &frames)).unwrap();
        let mut canvas = vec![0u8; 9 * 8 * 4];
        let seq: Vec<_> = (0..50).map(|i| g.step(&mut canvas, i, true).unwrap()).collect();
        for i in [0, 1, 2, 7, 6, 6, 19, 20, 21, 25, 3, 49, 0, 40, 39, 41, 22, 23, 24] {
            assert_eq!(g.frame(i).unwrap(), seq[i], "第 {i} 格");
        }
    }

    #[test]
    fn handle_decodes_on_another_thread_once() {
        let data = make_gif(2, 2, &[(0, 0, 2, 2, 1, 10, DisposalMethod::Keep)]);
        let mut cache = GifCache::new(2);
        let a = cache.handle("a", || Ok(data.clone())).unwrap();
        let b = cache.handle("a", || Ok(data.clone())).unwrap();
        assert!(!cache.contains("a"), "還沒解碼");
        let (ga, gb) = std::thread::scope(|s| {
            let ta = s.spawn(|| a.resolve().unwrap());
            let tb = s.spawn(|| b.resolve().unwrap());
            (ta.join().unwrap(), tb.join().unwrap())
        });
        assert!(Arc::ptr_eq(&ga, &gb), "同一個 GIF 只解碼一次");
        assert!(cache.contains("a"));
        // 解碼好之後不用再讀原始檔
        let c = cache.handle("a", || panic!("不該再讀一次")).unwrap();
        assert!(Arc::ptr_eq(&c.resolve().unwrap(), &ga));
        // 讀不到原始檔：回傳錯誤，也不佔快取
        assert!(cache.handle("missing", || Err(Error::NotFound("x".into()))).is_err());
        assert!(cache.entries.iter().all(|(k, _)| k != "missing"));
    }

    #[test]
    fn thumbnails_are_evenly_spaced() {
        let frames: Vec<_> = (0..30u16).map(|i| (0, 0, 8, 4, (i % 3 + 1) as u8, 10, DisposalMethod::Keep)).collect();
        let g = Gif::decode(&make_gif(8, 4, &frames)).unwrap();
        let (meta, sprite) = g.thumbnails(10, 2);
        assert_eq!(meta.frames, vec![0, 3, 6, 9, 12, 15, 18, 21, 24, 27]);
        assert_eq!((meta.thumb_width, meta.thumb_height), (4, 2));
        assert_eq!(sprite.len(), 4 * 10 * 2 * 4);
        // 第 0 張縮圖是紅色（frame 0 的顏色 1）
        assert_eq!(&sprite[0..4], &RED);
    }

    #[test]
    fn rejects_garbage_and_caches() {
        assert!(Gif::decode(b"not a gif").is_err());
        let data = make_gif(2, 2, &[(0, 0, 2, 2, 1, 10, DisposalMethod::Keep)]);
        let mut cache = GifCache::new(2);
        let mut loads = 0;
        for _ in 0..3 {
            cache.get_or_load("a", || {
                loads += 1;
                Ok(data.clone())
            }).unwrap();
        }
        assert_eq!(loads, 1);
    }
}
