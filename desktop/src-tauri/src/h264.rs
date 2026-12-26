//! H.264 encoding of the raw pictures GigE Vision cameras send, so they reach the webview decoder and
//! the MP4 recorder exactly like the streams of RTSP cameras. OpenH264 on the CPU, four slices in
//! parallel: 2448×2048 takes about 30 ms a frame, 1280×1024 about 13 ms on the lab PC.

use crate::{record::mp4_box, video::VideoFormat};
use openh264::{
    encoder::{BitRate, Complexity, Encoder, EncoderConfig, FrameRate, FrameType, IntraFramePeriod, MatrixCoefficients, RateControlMode, VuiConfig},
    formats::YUVSource,
    nal_units, OpenH264API,
};

/// The encoder refuses anything larger.
pub const MAX_LONG_SIDE: u32 = 3840;
pub const MAX_SHORT_SIDE: u32 = 2160;
/// Threads encode one slice each. The slice limit only has to be out of the way: with a small one a very
/// noisy 5 MP frame could need more slices than the encoder allows.
const THREADS: u16 = 4;
const MAX_SLICE_BYTES: u32 = 1_000_000;
/// Bits per pixel at which fine texture survives (alignment and BOS read it), within what a disk and the
/// software decoder take easily.
const BITS_PER_PIXEL: f32 = 0.6;
const BITRATE: (f32, f32) = (8e6, 40e6);

/// Byte order of a raw picture.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PixelLayout {
    /// One brightness byte per pixel.
    Mono8,
    /// `Y U Y V`.
    Yuyv,
    /// `U Y V Y`.
    Uyvy,
}

impl PixelLayout {
    /// From a GigE Vision pixel format code.
    pub fn from_code(code: u32) -> Option<Self> {
        match code {
            0x0108_0001 => Some(Self::Mono8),
            0x0210_0032 => Some(Self::Yuyv),
            0x0210_001F => Some(Self::Uyvy),
            _ => None,
        }
    }

    pub fn bytes_per_pixel(self) -> usize {
        if self == Self::Mono8 { 1 } else { 2 }
    }
}

/// Planar 4:2:0 picture handed to the encoder; the buffers are reused from frame to frame.
struct Planar {
    width: usize,
    height: usize,
    y: Vec<u8>,
    u: Vec<u8>,
    v: Vec<u8>,
}

impl Planar {
    fn new(width: usize, height: usize) -> Self {
        let chroma = width / 2 * (height / 2);
        Self { width, height, y: vec![0; width * height], u: vec![128; chroma], v: vec![128; chroma] }
    }

    fn load(&mut self, layout: PixelLayout, pixels: &[u8], stride: usize) {
        let (width, half) = (self.width, self.width / 2);
        for (row, line) in pixels.chunks_exact(stride).take(self.height).enumerate() {
            let y = &mut self.y[row * width..(row + 1) * width];
            if layout == PixelLayout::Mono8 {
                y.copy_from_slice(&line[..width]);
                continue;
            }
            let (luma, first) = if layout == PixelLayout::Yuyv { (0, 1) } else { (1, 0) };
            for (pair, quad) in y.chunks_exact_mut(2).zip(line.chunks_exact(4)) {
                pair[0] = quad[luma];
                pair[1] = quad[luma + 2];
            }
            // 4:2:2 → 4:2:0: the colour of every other line.
            if row % 2 == 0 {
                let at = row / 2 * half;
                let planes = self.u[at..at + half].iter_mut().zip(&mut self.v[at..at + half]);
                for ((u, v), quad) in planes.zip(line.chunks_exact(4)) {
                    *u = quad[first];
                    *v = quad[first + 2];
                }
            }
        }
    }
}

impl YUVSource for Planar {
    fn dimensions(&self) -> (usize, usize) {
        (self.width, self.height)
    }
    fn strides(&self) -> (usize, usize, usize) {
        (self.width, self.width / 2, self.width / 2)
    }
    fn y(&self) -> &[u8] {
        &self.y
    }
    fn u(&self) -> &[u8] {
        &self.u
    }
    fn v(&self) -> &[u8] {
        &self.v
    }
}

/// One encoded picture.
pub struct Encoded {
    pub key: bool,
    /// NAL units with 4-byte lengths, as in MP4; parameter sets are in the format, not here.
    pub data: Vec<u8>,
}

pub struct FrameEncoder {
    encoder: Encoder,
    picture: Planar,
    layout: PixelLayout,
    stride: usize,
    format: Option<VideoFormat>,
}

impl FrameEncoder {
    /// `fps` is only a hint for the bit rate and the key frame distance (about one second).
    pub fn new(width: u32, height: u32, layout: PixelLayout, fps: f32) -> Result<Self, String> {
        let (long, short) = (width.max(height), width.min(height));
        if short < 16 || long > MAX_LONG_SIDE || short > MAX_SHORT_SIDE {
            return Err(format!("кадр {width}×{height} не кодируется (предел {MAX_LONG_SIDE}×{MAX_SHORT_SIDE}) — включите биннинг 2×2"));
        }
        let fps = fps.clamp(1.0, 120.0);
        let bitrate = (width as f32 * height as f32 * fps * BITS_PER_PIXEL).clamp(BITRATE.0, BITRATE.1);
        let config = EncoderConfig::new()
            .rate_control_mode(RateControlMode::Bitrate)
            .bitrate(BitRate::from_bps(bitrate as u32))
            .skip_frames(false)
            .max_frame_rate(FrameRate::from_hz(fps))
            .intra_frame_period(IntraFramePeriod::from_num_frames(fps.ceil() as u32))
            .complexity(Complexity::Low)
            .scene_change_detect(false)
            .adaptive_quantization(false)
            .background_detection(false)
            .num_threads(THREADS)
            .max_slice_len(MAX_SLICE_BYTES)
            // Camera pixels use the whole 0…255 range; without this the decoder would stretch the contrast.
            .vui(VuiConfig::srgb().matrix_coefficients(MatrixCoefficients::Smpte170M));
        let encoder = Encoder::with_api_config(OpenH264API::from_source(), config).map_err(|error| format!("кодировщик H.264: {error}"))?;
        // 4:2:0 needs even sides; an odd last row or column is left out.
        let picture = Planar::new(width as usize & !1, height as usize & !1);
        Ok(Self { encoder, picture, layout, stride: width as usize * layout.bytes_per_pixel(), format: None })
    }

    /// Set after the first key frame.
    pub fn format(&self) -> Option<&VideoFormat> {
        self.format.as_ref()
    }

    /// Encodes one raw picture; `None` when the encoder gave nothing out.
    pub fn encode(&mut self, pixels: &[u8]) -> Result<Option<Encoded>, String> {
        if pixels.len() < self.stride * self.picture.height {
            return Err("кадр короче заявленного размера".into());
        }
        self.picture.load(self.layout, pixels, self.stride);
        let stream = self.encoder.encode(&self.picture).map_err(|error| format!("кодировщик H.264: {error}"))?;
        if matches!(stream.frame_type(), FrameType::Skip | FrameType::Invalid) {
            return Ok(None);
        }
        let key = stream.frame_type() == FrameType::IDR;
        let annex_b = stream.to_vec();
        let mut data = Vec::with_capacity(annex_b.len() + 16);
        let (mut sps, mut pps) = (None, None);
        for unit in nal_units(&annex_b) {
            let nal = unit.strip_prefix(&[0, 0, 0, 1]).or_else(|| unit.strip_prefix(&[0, 0, 1])).unwrap_or(unit);
            match nal.first().map(|header| header & 0x1f) {
                Some(7) => sps = Some(nal),
                Some(8) => pps = Some(nal),
                Some(_) => {
                    data.extend_from_slice(&(nal.len() as u32).to_be_bytes());
                    data.extend_from_slice(nal);
                }
                None => {}
            }
        }
        if let (Some(sps), Some(pps)) = (sps, pps) {
            self.format = Some(avc_format(self.picture.width as u32, self.picture.height as u32, sps, pps)?);
        }
        Ok((!data.is_empty() && self.format.is_some()).then_some(Encoded { key, data }))
    }
}

/// Decoder description (`avcC`), codec string and MP4 sample entry (`avc1`) from the parameter sets.
fn avc_format(width: u32, height: u32, sps: &[u8], pps: &[u8]) -> Result<VideoFormat, String> {
    let (&[profile, constraints, level], Ok(sps_len), Ok(pps_len)) =
        (sps.get(1..4).unwrap_or_default(), u16::try_from(sps.len()), u16::try_from(pps.len()))
    else {
        return Err("кодировщик H.264 не дал параметров потока".into());
    };
    let mut avcc = vec![1, profile, constraints, level, 0xff, 0xe1];
    avcc.extend_from_slice(&sps_len.to_be_bytes());
    avcc.extend_from_slice(sps);
    avcc.push(1);
    avcc.extend_from_slice(&pps_len.to_be_bytes());
    avcc.extend_from_slice(pps);
    let mut entry = Vec::with_capacity(110 + avcc.len());
    mp4_box(&mut entry, b"avc1", |out| {
        out.extend_from_slice(&[0; 6]);
        out.extend_from_slice(&1_u16.to_be_bytes()); // data reference
        out.extend_from_slice(&[0; 16]);
        out.extend_from_slice(&(width as u16).to_be_bytes());
        out.extend_from_slice(&(height as u16).to_be_bytes());
        out.extend_from_slice(&0x0048_0000_u32.to_be_bytes()); // 72 dpi
        out.extend_from_slice(&0x0048_0000_u32.to_be_bytes());
        out.extend_from_slice(&[0; 4]);
        out.extend_from_slice(&1_u16.to_be_bytes()); // one frame per sample
        out.extend_from_slice(&[0; 32]); // compressor name
        out.extend_from_slice(&24_u16.to_be_bytes());
        out.extend_from_slice(&0xffff_u16.to_be_bytes());
        mp4_box(out, b"avcC", |out| out.extend_from_slice(&avcc));
    });
    Ok(VideoFormat {
        coded: (width.next_multiple_of(16), height.next_multiple_of(16)),
        size: (width, height),
        codec: format!("avc1.{profile:02X}{constraints:02X}{level:02X}"),
        description: avcc,
        sample_entry: Ok(entry),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use openh264::decoder::Decoder;

    /// Length-prefixed units back to Annex B, with the parameter sets of `format` in front.
    fn annex_b(format: &VideoFormat, frame: &Encoded) -> Vec<u8> {
        let mut out = Vec::new();
        if frame.key {
            let avcc = &format.description;
            let sps = 8 + usize::from(u16::from_be_bytes([avcc[6], avcc[7]]));
            for set in [&avcc[8..sps], &avcc[sps + 3..]] {
                out.extend_from_slice(&[0, 0, 0, 1]);
                out.extend_from_slice(set);
            }
        }
        let mut rest = &frame.data[..];
        while let Some((length, tail)) = rest.split_first_chunk::<4>() {
            let (nal, next) = tail.split_at(u32::from_be_bytes(*length) as usize);
            out.extend_from_slice(&[0, 0, 0, 1]);
            out.extend_from_slice(nal);
            rest = next;
        }
        out
    }

    fn mean_error(a: &[u8], b: &[u8]) -> f64 {
        a.iter().zip(b).map(|(a, b)| f64::from(a.abs_diff(*b))).sum::<f64>() / a.len() as f64
    }

    #[test]
    fn mono_frames_survive_encoding_and_decoding() {
        let (width, height) = (320_usize, 240_usize);
        let picture = |shift: usize| -> Vec<u8> {
            (0..width * height).map(|i| (((i % width + shift) / 2 + i / width / 2) % 256) as u8).collect()
        };
        let mut encoder = FrameEncoder::new(320, 240, PixelLayout::Mono8, 25.0).unwrap();
        let mut decoder = Decoder::new().unwrap();
        for shift in 0..5 {
            let source = picture(shift);
            let frame = encoder.encode(&source).unwrap().unwrap();
            assert_eq!(frame.key, shift == 0);
            let format = encoder.format().unwrap();
            assert_eq!(format.size, (320, 240));
            assert!(format.codec.starts_with("avc1.42"), "{}", format.codec);
            let bytes = annex_b(format, &frame);
            let decoded = decoder.decode(&bytes).unwrap().unwrap();
            let (stride, _, _) = decoded.strides();
            let luma: Vec<u8> = decoded.y().chunks(stride).take(height).flat_map(|line| line[..width].to_vec()).collect();
            assert!(mean_error(&luma, &source) < 2.0, "кадр {shift}: {}", mean_error(&luma, &source));
        }
    }

    #[test]
    fn packed_colour_is_split_into_planes() {
        let mut planar = Planar::new(4, 2);
        planar.load(PixelLayout::Yuyv, &[1, 10, 2, 20, 3, 11, 4, 21, 5, 90, 6, 91, 7, 92, 8, 93], 8);
        assert_eq!((planar.y.clone(), planar.u.clone(), planar.v.clone()), (vec![1, 2, 3, 4, 5, 6, 7, 8], vec![10, 11], vec![20, 21]));
        planar.load(PixelLayout::Uyvy, &[10, 1, 20, 2, 11, 3, 21, 4, 90, 5, 91, 6, 92, 7, 93, 8], 8);
        assert_eq!((planar.y, planar.u, planar.v), (vec![1, 2, 3, 4, 5, 6, 7, 8], vec![10, 11], vec![20, 21]));
    }

    #[test]
    fn oversized_and_short_pictures_are_refused() {
        assert!(FrameEncoder::new(5472, 3648, PixelLayout::Mono8, 5.0).is_err());
        let mut encoder = FrameEncoder::new(320, 240, PixelLayout::Yuyv, 25.0).unwrap();
        assert!(encoder.encode(&[0; 100]).is_err());
    }
}
