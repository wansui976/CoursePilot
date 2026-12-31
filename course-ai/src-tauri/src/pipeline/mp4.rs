//! MP4 的盒子：读几个数、找几个盒子，把一段段拼的声音文件改成普通的 m4a。
//!
//! B 站的 DASH 是「分段」的 MP4：开头的 `moov` 只写编码，每一小段的长短、位置写在各自的
//! `moof` 里。ffmpeg 直接能读；手机上抽音轨走系统自带的接口，它们认的是普通 MP4。

use std::fs::{File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::Path;

/// `moov` / `moof` 最多读这么大：三小时的声音也就几百 KB，再大多半不是它。
const MAX_HEADER: u64 = 16 * 1024 * 1024;

/// 从 `at` 起的 `width` 个字节，当一个大端整数读。
pub(super) fn be(bytes: &[u8], at: usize, width: usize) -> Option<u64> {
    let bytes = bytes.get(at..at.checked_add(width)?)?;
    Some(
        bytes
            .iter()
            .fold(0, |sum, byte| sum << 8 | u64::from(*byte)),
    )
}

/// `within` 这一层里的盒子：叫什么、内容从哪到哪（不含 8 个字节的盒头）。读不懂的地方就停。
fn boxes(bytes: &[u8], within: (usize, usize)) -> Vec<([u8; 4], (usize, usize))> {
    let (mut at, end) = within;
    let mut found = Vec::new();
    while let Some(size) = be(bytes, at, 4).filter(|_| at + 8 <= end) {
        let next = at + size as usize;
        if size < 8 || next > end {
            break;
        }
        let name = bytes[at + 4..at + 8].try_into().expect("正好 4 个字节");
        found.push((name, (at + 8, next)));
        at = next;
    }
    found
}

/// 这一层里叫这个名字的盒子，内容在哪。
pub(super) fn inside(bytes: &[u8], within: (usize, usize), name: &[u8; 4]) -> Vec<(usize, usize)> {
    boxes(bytes, within)
        .into_iter()
        .filter(|(found, _)| found == name)
        .map(|(_, content)| content)
        .collect()
}

/// 顺着名字一层层往里找，每层取第一个。
fn descend(bytes: &[u8], path: &[&[u8; 4]]) -> Option<(usize, usize)> {
    path.iter().try_fold((0, bytes.len()), |within, name| {
        inside(bytes, within, name).first().copied()
    })
}

/// 每一帧声音有多长、多大，一串一串连续的帧从文件的哪儿开始。
#[derive(Default)]
struct Samples {
    /// 相邻一样长的并在一起：（几帧，每帧多长）。
    durations: Vec<(u32, u32)>,
    sizes: Vec<u32>,
    /// （在文件里的位置，几帧）。
    chunks: Vec<(u32, u32)>,
    /// 到这里一共多长（声音自己的时间单位），从第一段的开头算起。
    time: u64,
    /// 第一段写着自己从什么时候开始。
    begins: Option<u64>,
}

impl Samples {
    fn lasts(&mut self, duration: u32) {
        self.time += u64::from(duration);
        match self.durations.last_mut() {
            Some((count, same)) if *same == duration => *count += 1,
            _ => self.durations.push((1, duration)),
        }
    }

    /// 下一段写着自己从更晚的时候开始：中间空的算在上一帧里，后面的时间才对得上。
    fn wait_until(&mut self, start: u64) -> Option<()> {
        let begins = *self.begins.get_or_insert(start);
        let gap = start.checked_sub(begins)?.saturating_sub(self.time);
        if gap == 0 {
            return Some(());
        }
        let (count, last) = self.durations.pop()?;
        if count > 1 {
            self.durations.push((count - 1, last));
        }
        self.time -= u64::from(last);
        self.lasts(u32::try_from(u64::from(last) + gap).ok()?);
        Some(())
    }

    /// 一个 `moof` 里写着的那些帧。`at` 是它在文件里的位置，`track` 是要哪一路，
    /// `defaults` 是开头写的每帧默认多长、多大。
    fn read(&mut self, moof: &[u8], at: u64, track: u64, defaults: (u32, u32)) -> Option<()> {
        for traf in inside(moof, (0, moof.len()), b"traf") {
            let (head, _) = *inside(moof, traf, b"tfhd").first()?;
            if be(moof, head + 4, 4)? != track {
                continue;
            }
            let flags = be(moof, head, 4)? & 0xff_ffff;
            let mut cursor = head + 8;
            let mut take = |flag: u64, width: usize| {
                let value = (flags & flag != 0).then(|| be(moof, cursor, width));
                cursor += if value.is_some() { width } else { 0 };
                value.map_or(Some(None), |value| value.map(Some))
            };
            let base = take(0x1, 8)?.unwrap_or(at);
            take(0x2, 4)?;
            let duration = take(0x8, 4)?.map_or(defaults.0, |value| value as u32);
            let size = take(0x10, 4)?.map_or(defaults.1, |value| value as u32);

            if let Some((start, _)) = inside(moof, traf, b"tfdt").first() {
                let width = if be(moof, *start, 1)? == 1 { 8 } else { 4 };
                self.wait_until(be(moof, start + 4, width)?)?;
            }
            let mut data = None;
            for (run, _) in inside(moof, traf, b"trun") {
                let flags = be(moof, run, 4)? & 0xff_ffff;
                // 一段几秒，几百帧。大得离谱的是读错了，不照着它一帧帧数下去。
                let count = be(moof, run + 4, 4).filter(|count| *count < 1 << 20)? as u32;
                let mut cursor = run + 8;
                if flags & 0x1 != 0 {
                    let offset = be(moof, cursor, 4)? as u32 as i32;
                    data = base.checked_add_signed(offset.into());
                    cursor += 4;
                }
                cursor += if flags & 0x4 != 0 { 4 } else { 0 };
                let start = data?;
                let mut end = start;
                for _ in 0..count {
                    let mut next = |flag: u64, default: u32| {
                        if flags & flag == 0 {
                            return Some(default);
                        }
                        cursor += 4;
                        Some(be(moof, cursor - 4, 4)? as u32)
                    };
                    let (duration, size) = (next(0x100, duration)?, next(0x200, size)?);
                    next(0x400, 0)?;
                    next(0x800, 0)?;
                    self.lasts(duration);
                    self.sizes.push(size);
                    end += u64::from(size);
                }
                if count > 0 {
                    self.chunks.push((u32::try_from(start).ok()?, count));
                }
                data = Some(end);
            }
        }
        Some(())
    }

    /// 普通 MP4 里的那几张表（`stbl`），`stsd` 是原来写编码的那一盒，原样放进去。
    fn table(&self, stsd: Vec<u8>) -> Vec<u8> {
        let full = |name: &[u8; 4], numbers: &[u32]| {
            let mut content = vec![0; 4];
            content.extend(numbers.iter().flat_map(|number| number.to_be_bytes()));
            boxed(name, &content)
        };
        let list = |name: &[u8; 4], rows: Vec<Vec<u32>>| {
            let mut numbers = vec![rows.len() as u32];
            numbers.extend(rows.into_iter().flatten());
            full(name, &numbers)
        };
        // 相邻两串帧数一样的只写一行，从第几串起算（1 开始数）。
        let mut per_chunk: Vec<Vec<u32>> = Vec::new();
        for (index, (_, count)) in self.chunks.iter().enumerate() {
            if per_chunk.last().is_none_or(|row| row[1] != *count) {
                per_chunk.push(vec![index as u32 + 1, *count, 1]);
            }
        }
        let mut sizes = vec![0, self.sizes.len() as u32];
        sizes.extend(&self.sizes);
        let tables = [
            stsd,
            list(
                b"stts",
                self.durations
                    .iter()
                    .map(|(n, long)| vec![*n, *long])
                    .collect(),
            ),
            list(b"stsc", per_chunk),
            full(b"stsz", &sizes),
            list(
                b"stco",
                self.chunks.iter().map(|(at, _)| vec![*at]).collect(),
            ),
        ];
        boxed(b"stbl", &tables.concat())
    }
}

fn boxed(name: &[u8; 4], content: &[u8]) -> Vec<u8> {
    let mut out = (content.len() as u32 + 8).to_be_bytes().to_vec();
    out.extend(name);
    out.extend(content);
    out
}

/// 把 `moov` 重写一遍：`path` 上的盒子往里走，最里面那一盒换成 `with`，写着总长的几处改对，
/// 只对分段文件有意义的（`mvex`，还有按总长 0 写的 `edts`）去掉，别的原样留着。
fn rewrite(
    bytes: &[u8],
    within: (usize, usize),
    lasts: (u64, u64),
    stbl: &[u8],
) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    for (name, (start, end)) in boxes(bytes, within) {
        let mut content = bytes[start..end].to_vec();
        match &name {
            b"mvex" | b"edts" => continue,
            b"trak" | b"mdia" | b"minf" => content = rewrite(bytes, (start, end), lasts, stbl)?,
            b"stbl" => {
                out.extend(stbl);
                continue;
            }
            b"mvhd" | b"mdhd" | b"tkhd" => {
                // 总长前面：版本号、创建和修改时间，再是时间单位（tkhd 是第几路加 4 个空字节）。
                let wide = be(&content, 0, 1)? == 1;
                let before = if &name == b"tkhd" { 8 } else { 4 };
                let at = 4 + if wide { 16 } else { 8 } + before;
                let width = if wide { 8 } else { 4 };
                let long = if &name == b"mdhd" { lasts.1 } else { lasts.0 };
                if !wide {
                    u32::try_from(long).ok()?;
                }
                let place = content.get_mut(at..at + width)?;
                place.copy_from_slice(&long.to_be_bytes()[8 - width..]);
            }
            _ => {}
        }
        out.extend(boxed(&name, &content));
    }
    Some(out)
}

/// 把只有一路声音的分段 MP4 就地改成普通的 m4a：声音数据一个字节不动，末尾补一份写全的
/// `moov`，原来的 `moov`、`moof` 这些标成空白。`false` 是没动：本来就是普通的，或者读不懂。
pub fn unfragment(path: &Path) -> io::Result<bool> {
    let mut file = OpenOptions::new().read(true).write(true).open(path)?;
    let Some((brands, unused, moov)) = plan(&mut file)? else {
        return Ok(false);
    };
    // 先补上再改名：半路断了，原来那份还读得出来。
    file.seek(SeekFrom::End(0))?;
    file.write_all(&moov)?;
    for at in unused {
        file.seek(SeekFrom::Start(at + 4))?;
        file.write_all(b"free")?;
    }
    // 牌子也换成普通 m4a 的（留着中间 4 个字节的版本号），不再写自己是 DASH。
    file.seek(SeekFrom::Start(brands.0))?;
    file.write_all(b"M4A ")?;
    file.seek(SeekFrom::Current(4))?;
    file.write_all(&b"isom".repeat(brands.1))?;
    file.flush()?;
    Ok(true)
}

/// 要改什么：牌子写在哪、后面跟着几个兼容的；哪几盒不要了；新的 `moov`。
type Plan = ((u64, usize), Vec<u64>, Vec<u8>);

fn plan(file: &mut File) -> io::Result<Option<Plan>> {
    let total = file.seek(SeekFrom::End(0))?;
    let (mut brands, mut unused, mut moov) = (None, Vec::new(), None);
    let mut fragments = Vec::new();
    let mut at = 0;
    while at < total {
        let mut head = [0; 8];
        file.seek(SeekFrom::Start(at))?;
        if total - at < 8 {
            return Ok(None);
        }
        file.read_exact(&mut head)?;
        let size = be(&head, 0, 4).unwrap_or(0);
        if size < 8 || size > total - at {
            return Ok(None);
        }
        let name = &head[4..];
        if name == b"ftyp" {
            brands = (size >= 16).then_some((at + 8, (size as usize - 16) / 4));
        } else if name != b"mdat" {
            unused.push(at);
        }
        if name == b"moov" || name == b"moof" {
            if size > MAX_HEADER {
                return Ok(None);
            }
            let mut content = vec![0; size as usize - 8];
            file.read_exact(&mut content)?;
            match name {
                b"moov" => moov = Some(content),
                _ => fragments.push((at, content)),
            }
        }
        at += size;
    }
    let (Some(brands), Some(moov)) = (brands, moov) else {
        return Ok(None);
    };
    Ok(plain_moov(&moov, &fragments, total).map(|moov| (brands, unused, moov)))
}

/// 照每一段自己写的，拼出一份写全的 `moov`。不是「只有一路声音的分段文件」就是 `None`。
fn plain_moov(moov: &[u8], fragments: &[(u64, Vec<u8>)], total: u64) -> Option<Vec<u8>> {
    let whole = (0, moov.len());
    if fragments.is_empty() || inside(moov, whole, b"trak").len() != 1 {
        return None;
    }
    let version_1 = |at: usize| be(moov, at, 1).map(|version| version == 1);
    let (tkhd, _) = descend(moov, &[b"trak", b"tkhd"])?;
    let track = be(moov, tkhd + if version_1(tkhd)? { 20 } else { 12 }, 4)?;
    let timescale = |at: usize| be(moov, at + if version_1(at)? { 20 } else { 12 }, 4);
    let movie = timescale(descend(moov, &[b"mvhd"])?.0)?;
    let media =
        timescale(descend(moov, &[b"trak", b"mdia", b"mdhd"])?.0).filter(|scale| *scale > 0)?;
    let defaults = descend(moov, &[b"mvex", b"trex"])
        .and_then(|(at, _)| Some((be(moov, at + 12, 4)? as u32, be(moov, at + 16, 4)? as u32)));
    let (start, end) = descend(moov, &[b"trak", b"mdia", b"minf", b"stbl", b"stsd"])?;

    let mut samples = Samples::default();
    for (at, moof) in fragments {
        samples.read(moof, *at, track, defaults.unwrap_or_default())?;
    }
    let last = samples.chunks.last()?;
    let tail: u64 = samples.sizes[samples.sizes.len() - last.1 as usize..]
        .iter()
        .map(|size| u64::from(*size))
        .sum();
    if u64::from(last.0) + tail > total {
        return None;
    }
    let lasts = (
        u64::try_from(u128::from(samples.time) * u128::from(movie) / u128::from(media)).ok()?,
        samples.time,
    );
    let stbl = samples.table(boxed(b"stsd", &moov[start..end]));
    rewrite(moov, whole, lasts, &stbl).map(|content| boxed(b"moov", &content))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn ffmpeg(args: &[&str]) -> Vec<u8> {
        let mut command = Command::new("ffmpeg");
        let output = command.args(["-v", "error", "-y"]).args(args).output();
        let output = output.expect("run ffmpeg");
        let said = String::from_utf8_lossy(&output.stderr);
        assert!(output.status.success() && said.is_empty(), "ffmpeg: {said}");
        output.stdout
    }

    /// 21 秒双声道 AAC，和 B 站的声音一样：5 秒一段，开头带索引。前 3 秒没有声音，
    /// 看得出时间有没有挪。
    fn fragmented(path: &str) {
        let sound = "sine=440:r=48000:d=21,volume=enable='lt(t,3)':volume=0";
        let flags = "+frag_keyframe+empty_moov+default_base_moof+dash+global_sidx";
        ffmpeg(&[
            "-f",
            "lavfi",
            "-i",
            sound,
            "-ac",
            "2",
            "-c:a",
            "aac",
            "-b:a",
            "64k",
            "-movflags",
            flags,
            "-frag_duration",
            "5000000",
            path,
        ]);
    }

    #[test]
    fn a_fragmented_sound_file_becomes_a_plain_one() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("speech.m4a");
        let name = path.to_str().unwrap();
        fragmented(name);
        let decode = || ffmpeg(&["-ignore_editlist", "1", "-i", name, "-f", "s16le", "-"]);
        let before = decode();
        assert!(unfragment(&path).unwrap());

        let bytes = std::fs::read(&path).unwrap();
        let top: Vec<_> = boxes(&bytes, (0, bytes.len()));
        let named = |name: &[u8; 4]| top.iter().filter(|(found, _)| found == name).count();
        assert_eq!((named(b"moov"), named(b"moof"), named(b"sidx")), (1, 0, 0));
        assert_eq!(&bytes[8..12], b"M4A ");
        assert!(decode() == before, "解出来的声音要一样");

        // 本来就是普通的：不动。
        assert!(!unfragment(&path).unwrap());
        assert!(std::fs::read(&path).unwrap() == bytes);
    }

    #[test]
    fn what_it_cannot_read_stays_as_it_was() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("speech.m4a");
        fragmented(path.to_str().unwrap());
        let whole = std::fs::read(&path).unwrap();
        let cut = whole[..whole.len() - 3000].to_vec();
        for bytes in [cut, b"not a movie at all".to_vec(), Vec::new()] {
            std::fs::write(&path, &bytes).unwrap();
            assert!(!unfragment(&path).unwrap());
            assert!(std::fs::read(&path).unwrap() == bytes);
        }
    }

    #[test]
    fn a_gap_between_fragments_keeps_later_sound_in_place() {
        let mut samples = Samples::default();
        // 第一段不从 0 开始：后面的都照它算。
        samples.wait_until(700).unwrap();
        (0..3).for_each(|_| samples.lasts(1024));
        samples.wait_until(700 + 3072).unwrap();
        assert_eq!(samples.durations, [(3, 1024)]);
        samples.wait_until(700 + 5000).unwrap();
        assert_eq!(samples.durations, [(2, 1024), (1, 2952)]);
        assert_eq!(samples.time, 5000);
    }
    /// iPhone 上抽音轨用的那个系统接口（`MobileFilesPlugin.swift` 的 `exportAudio`，同样的参数）
    /// 真读一遍：改过的要从头到尾都读得出来。只有 Mac 上跑得了，没装 Xcode 的跳过。
    #[cfg(target_os = "macos")]
    #[test]
    fn the_system_reader_on_apple_devices_reads_it_whole() {
        const SCRIPT: &str = r#"
import AVFoundation
let asset = AVURLAsset(url: URL(fileURLWithPath: CommandLine.arguments[1]))
let loaded = DispatchSemaphore(value: 0)
asset.loadValuesAsynchronously(forKeys: ["tracks"]) { loaded.signal() }
loaded.wait()
guard let track = asset.tracks(withMediaType: .audio).first else { fatalError("no audio track") }
let reader = try AVAssetReader(asset: asset)
let output = AVAssetReaderTrackOutput(track: track, outputSettings: [
  AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: 16000, AVNumberOfChannelsKey: 1,
  AVLinearPCMBitDepthKey: 16, AVLinearPCMIsBigEndianKey: false, AVLinearPCMIsFloatKey: false,
  AVLinearPCMIsNonInterleaved: false,
])
reader.add(output)
guard reader.startReading() else { fatalError("\(String(describing: reader.error))") }
var samples = 0
while let buffer = output.copyNextSampleBuffer() { samples += CMSampleBufferGetNumSamples(buffer) }
guard reader.status == .completed else { fatalError("\(String(describing: reader.error))") }
print(samples)
"#;
        if !Command::new("swift")
            .arg("--version")
            .output()
            .is_ok_and(|out| out.status.success())
        {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("speech.m4a");
        fragmented(path.to_str().unwrap());
        assert!(unfragment(&path).unwrap());
        let script = dir.path().join("read.swift");
        std::fs::write(&script, SCRIPT).unwrap();
        let output = Command::new("swift")
            .arg(&script)
            .arg(&path)
            .output()
            .unwrap();
        let said = String::from_utf8_lossy(&output.stderr);
        assert!(output.status.success(), "{said}");
        let samples: i64 = String::from_utf8_lossy(&output.stdout)
            .trim()
            .parse()
            .unwrap();
        assert!(
            (samples - 21 * 16_000).abs() < 3_200,
            "只读出 {samples} 个采样"
        );
    }
}
