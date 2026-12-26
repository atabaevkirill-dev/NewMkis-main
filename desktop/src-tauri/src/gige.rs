//! GigE Vision cameras: Hikrobot (MV-CS050-10GM-PRO and its relatives share one register map) and the
//! UCE1212 thermal core behind its GST Ethernet module. One session per camera on its own threads: control
//! (this module), receiving (`gvsp`) and encoding (`h264`); the result goes to the webview and recorder like RTSP.
//!
//! Register addresses: Hikrobot — the camera's own description file, checked on MV-CS050-10GM-PRO V4.1.5;
//! UCE1212 — manufacturer's protocol «B V1.6» and captured traffic. See `docs/GIGE_CAMERAS.md`.

use crate::{
    gvcp::{self, reg, Client, Patience},
    gvsp::{Assembler, Counters, Frame, Geometry},
    h264::{FrameEncoder, PixelLayout},
    lock,
    video::VideoFormat,
};
use serde::{Deserialize, Serialize};
use socket2::{Domain, Protocol, SockAddr, Socket, Type};
use std::{
    collections::HashMap,
    io::ErrorKind,
    net::{IpAddr, Ipv4Addr, SocketAddr, SocketAddrV4, UdpSocket},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc::{self, Receiver, Sender},
        Arc, Condvar, Mutex, TryLockError,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::State;

/// No complete picture for this long: the session is reopened.
const STALL_TIMEOUT: Duration = Duration::from_secs(5);
/// The camera gives control back when it hears nothing for its heartbeat timeout (3 s).
const HEARTBEAT: Duration = Duration::from_secs(1);
const HEARTBEAT_TIMEOUT_MS: u32 = 3000;
/// A firewall lets the video in while it remembers our packet to the camera's video port.
const PUNCH_INTERVAL: Duration = Duration::from_secs(10);
const REPORT_INTERVAL: Duration = Duration::from_secs(5);
/// Half a second of 5 MP video, so a short pause of the receiving thread loses nothing.
const RECEIVE_BUFFER: usize = 64 * 1024 * 1024;
const TICK: Duration = Duration::from_millis(50);

const FIRE_TEST_PACKET: u32 = 0x8000_0000;
const DO_NOT_FRAGMENT: u32 = 0x4000_0000;
/// Jumbo first: with 1500-byte packets a 5 MP camera needs 80 000 packets a second.
const PACKET_SIZES: [u32; 4] = [9000, 8164, 4080, 1500];

/// Hikrobot registers.
mod hik {
    pub const MAX_FPS: u32 = 0x0001_0230;
    pub const FPS_UNIT: u32 = 0x0001_0238;
    pub const EXPOSURE_MAX: u32 = 0x0001_0208;
    pub const EXPOSURE_MIN: u32 = 0x0001_020C;
    pub const GAIN_MIN: u32 = 0x0001_0414;
    pub const GAIN_MAX: u32 = 0x0001_0418;
    pub const PACKET_MAX: u32 = 0x0001_0120;
    pub const WIDTH_STEP: u32 = 0x0001_0190;
    pub const HEIGHT_STEP: u32 = 0x0001_0194;
    pub const WIDTH_MAX: u32 = 0x0003_0310;
    pub const HEIGHT_MAX: u32 = 0x0003_0314;
    pub const WIDTH: u32 = 0x0003_0360;
    pub const HEIGHT: u32 = 0x0003_03A0;
    pub const OFFSET_X: u32 = 0x0003_03E0;
    pub const OFFSET_Y: u32 = 0x0003_0420;
    pub const BINNING: u32 = 0x0003_04A0;
    pub const PIXEL_FORMAT: u32 = 0x0003_0610;
    pub const ACQUISITION_MODE: u32 = 0x0003_0800;
    pub const START: u32 = 0x0003_0804;
    pub const STOP: u32 = 0x0003_0808;
    pub const FRAME_RATE: u32 = 0x0003_081C;
    pub const RESULTING_FRAME_RATE: u32 = 0x0003_0824;
    pub const TRIGGER_MODE: u32 = 0x0003_0840;
    pub const EXPOSURE: u32 = 0x0003_0B04;
    pub const EXPOSURE_AUTO: u32 = 0x0003_0B08;
    pub const GAIN: u32 = 0x0003_1200;
    pub const GAIN_AUTO: u32 = 0x0003_1220;

    pub const START_NOW: u32 = 0x8000_0000;
    pub const CONTINUOUS: u32 = 2;
    pub const AUTO_CONTINUOUS: u32 = 2;
    pub const FRAME_RATE_ON: u32 = 0x4000_0000;
    pub const MONO8: u32 = 0x0108_0001;
    pub const YUV422_YUYV: u32 = 0x0210_0032;
    /// Gain register units per dB, and the register value of 0 dB.
    pub const DB_PER_UNIT: f32 = 0.0359;
    pub const ZERO_DB: f32 = 64.0;
}

/// UCE1212: registers of the Ethernet module (the same places as Hikrobot's) and commands of the core.
mod uce {
    pub const VIDEO_PORT: u16 = 3957;
    pub const FPS: f32 = 25.0;
    /// The core's answer to a page request is read here.
    pub const PAGE_BUFFER: u32 = 0x0002_0000;
    /// The page is ready this long after it was asked for.
    pub const PAGE_DELAY_MS: u64 = 200;
    pub const STATUS_PAGE: u32 = 0x0700_0080;
    pub const SETUP_PAGE: u32 = 0x0701_0080;
    pub const ADAPTIVE_COMPENSATION: u32 = 0x0701_0007;
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HikrobotSettings {
    pub exposure_auto: bool,
    pub exposure_us: u32,
    pub gain_auto: bool,
    pub gain_db: f32,
    pub fps: f32,
    /// 2×2: a quarter of the pixels and of the traffic, four times the light.
    pub binning: bool,
}

/// What a camera slot is connected to.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Source {
    Hikrobot { settings: HikrobotSettings },
    Uce1212,
}

impl HikrobotSettings {
    pub fn validate(&self) -> Result<(), String> {
        if !(1.0..=200.0).contains(&self.fps) {
            return Err("Частота кадров — от 1 до 200 к/с".into());
        }
        if !(1..=1_000_000).contains(&self.exposure_us) {
            return Err("Выдержка — от 1 мкс до 1 с".into());
        }
        if !(0.0..=48.0).contains(&self.gain_db) {
            return Err("Усиление — от 0 до 48 дБ".into());
        }
        Ok(())
    }
}

impl Source {
    pub fn validate(&self) -> Result<(), String> {
        match self {
            Self::Hikrobot { settings } => settings.validate(),
            Self::Uce1212 => Ok(()),
        }
    }
}

/// Takes the pictures of a session, called on its encoding thread.
pub trait Output: Send {
    /// `playing`: the first picture is there; before that, what is being done.
    fn status(&mut self, playing: bool, message: &str) -> Result<(), String>;
    /// `at`: time since the session started; `data`: NAL units with 4-byte lengths.
    fn frame(&mut self, format: &VideoFormat, key: bool, at: Duration, data: &[u8]) -> Result<(), String>;
}

pub fn device_address(ip: &str) -> Result<SocketAddrV4, String> {
    match crate::validate_target(ip, gvcp::PORT)? {
        SocketAddr::V4(address) => Ok(address),
        SocketAddr::V6(_) => Err("GigE Vision работает только по IPv4".into()),
    }
}

/// Device found by GVCP discovery that this app can show.
pub fn source_kind(vendor: &str, model: &str) -> Option<&'static str> {
    let vendor = vendor.to_lowercase();
    if vendor.contains("hikrobot") || vendor.contains("hikvision") {
        Some("hikrobot")
    } else if vendor.contains("global sensor") || model.to_uppercase().contains("1212") {
        Some("uce1212")
    } else {
        None
    }
}

// ---------------------------------------------------------------- sessions

/// Running GigE Vision sessions.
#[derive(Default)]
pub struct Gige {
    /// Hikrobot settings of each camera slot.
    live: Mutex<HashMap<String, Live>>,
    /// One user per device: a reopened stream waits here until the old session has released the camera.
    devices: Mutex<HashMap<SocketAddrV4, Arc<Mutex<()>>>>,
    /// The thermal module answers pages through one buffer.
    core: Mutex<()>,
    running: AtomicUsize,
    exiting: AtomicBool,
}

/// The newest settings of a slot (a reopened stream starts with them) and the session that applies them:
/// the camera takes settings only from the program in control.
struct Live {
    settings: HikrobotSettings,
    session: Option<Sender<HikrobotSettings>>,
}

struct Running<'a>(&'a AtomicUsize);

impl<'a> Running<'a> {
    fn new(count: &'a AtomicUsize) -> Self {
        count.fetch_add(1, Ordering::SeqCst);
        Self(count)
    }
}

impl Drop for Running<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// A device ready to send: what the receiving side needs to know.
struct Started {
    /// Negotiated with the camera; the thermal module's register is not to be trusted.
    packet_size: Option<usize>,
    fps: f32,
    /// The camera can send lost packets again.
    resend: bool,
    /// Where the video comes from, to open the firewall for it.
    video_port: Option<u16>,
    note: String,
}

impl Gige {
    /// The operator opens a stream: its settings replace those the slot had.
    pub fn open(&self, camera_id: &str, source: &Source) {
        let mut live = lock(&self.live);
        match source {
            Source::Hikrobot { settings } => live.insert(camera_id.to_string(), Live { settings: settings.clone(), session: None }),
            Source::Uce1212 => live.remove(camera_id),
        };
    }

    /// Shows one camera until `stop` is set (`Ok`) or something fails (`Err`, the caller tries again).
    pub fn run(&self, camera_id: &str, device: SocketAddrV4, source: &Source, stop: &AtomicBool, output: &mut dyn Output) -> Result<(), String> {
        let _running = Running::new(&self.running);
        let ended = || stop.load(Ordering::Relaxed) || self.exiting.load(Ordering::Relaxed);
        let device_lock = Arc::clone(lock(&self.devices).entry(device).or_default());
        let waiting = Instant::now();
        let _device = loop {
            match device_lock.try_lock() {
                Ok(guard) => break guard,
                Err(TryLockError::Poisoned(poisoned)) => break poisoned.into_inner(),
                Err(TryLockError::WouldBlock) if ended() => return Ok(()),
                Err(TryLockError::WouldBlock) if waiting.elapsed() > Duration::from_secs(8) => {
                    return Err(format!("{} уже показывается в другом окне", device.ip()));
                }
                Err(TryLockError::WouldBlock) => thread::sleep(TICK),
            }
        };
        if ended() {
            return Ok(());
        }
        let (sender, changes) = mpsc::channel();
        let hikrobot = match source {
            Source::Hikrobot { settings } => {
                let mut live = lock(&self.live);
                let slot = live.entry(camera_id.to_string()).or_insert_with(|| Live { settings: settings.clone(), session: None });
                slot.session = Some(sender);
                Some(slot.settings.clone())
            }
            Source::Uce1212 => None,
        };
        let mut client = Client::connect(device, if hikrobot.is_some() { gvcp::CAMERA } else { gvcp::LOSSY_MODULE })?;
        let socket = video_socket(client.local_ip())?;
        // Refused before anything was changed: there is nothing to undo.
        let model = identify(&mut client, hikrobot.is_some())?;
        let started = match &hikrobot {
            Some(settings) => {
                take_control(&mut client)?;
                start_hikrobot(&mut client, &socket, device, &model, settings)
            }
            None => start_uce(&mut client, &socket, *device.ip()),
        };
        let result = started.and_then(|started| {
            eprintln!("[gige] {}: {}", device.ip(), started.note);
            show(&mut client, &socket, device, &started, hikrobot.is_some().then_some(changes), &ended, output)
        });
        // Always: the thermal module would go on sending by itself, Hikrobot would stay taken for 3 s.
        match hikrobot {
            Some(_) => release_hikrobot(&mut client),
            None => {
                if let Err(error) = client.write(hik::STOP, 1) {
                    eprintln!("[gige] {}: остановка видео не подтверждена: {error}", device.ip());
                }
            }
        }
        result
    }

    /// Ends every session and waits until the cameras are released.
    pub fn stop_on_exit(&self) {
        self.exiting.store(true, Ordering::SeqCst);
        let deadline = Instant::now() + Duration::from_secs(5);
        while self.running.load(Ordering::SeqCst) > 0 && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(20));
        }
    }

    /// Hands new settings to the running session; `false` when there is none (they apply when it starts again).
    fn change(&self, camera_id: &str, settings: HikrobotSettings) -> bool {
        lock(&self.live).get_mut(camera_id).is_some_and(|slot| {
            slot.settings = settings.clone();
            slot.session.as_ref().is_some_and(|session| session.send(settings).is_ok())
        })
    }
}

fn video_socket(local: Ipv4Addr) -> Result<UdpSocket, String> {
    let open = || -> std::io::Result<UdpSocket> {
        let socket = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))?;
        // Linux caps it at net.core.rmem_max; a smaller buffer still works on a calm machine.
        let _ = socket.set_recv_buffer_size(RECEIVE_BUFFER);
        socket.bind(&SockAddr::from(SocketAddrV4::new(local, 0)))?;
        socket.set_read_timeout(Some(Duration::from_millis(200)))?;
        Ok(socket.into())
    };
    open().map_err(|error| format!("сокет видео: {error}"))
}

fn port_of(socket: &UdpSocket) -> Result<u32, String> {
    socket.local_addr().map(|address| u32::from(address.port())).map_err(|error| format!("сокет видео: {error}"))
}

/// A datagram to the camera's video port makes a stateful firewall expect the video. Needed before the start:
/// Windows drops the video of a program it has no rule for.
fn punch(socket: &UdpSocket, device: Ipv4Addr, port: Option<u16>) {
    if let Some(port) = port {
        let _ = socket.send_to(&[0], SocketAddrV4::new(device, port));
    }
}

fn named<T>(what: &str, result: Result<T, gvcp::Error>) -> Result<T, String> {
    result.map_err(|error| format!("{what}: {error}"))
}

// ---------------------------------------------------------------- Hikrobot

/// The model name; an error when another kind of camera answers at this address.
fn identify(client: &mut Client, hikrobot: bool) -> Result<String, String> {
    let names = client.read_text(reg::VENDOR, 32).and_then(|vendor| Ok((vendor, client.read_text(reg::MODEL, 32)?)));
    let (vendor, model) = match names {
        Ok(names) => names,
        // Reading the names was not tried on the thermal module: without them it is taken at its word.
        Err(gvcp::Error::Refused(_)) if !hikrobot => return Ok(String::new()),
        Err(error) => return Err(error.into()),
    };
    match source_kind(&vendor, &model) {
        Some("hikrobot") if hikrobot => Ok(model),
        Some("hikrobot") => Err(format!("это камера «{vendor} {model}», а не UCE1212 — выберите источник «Hikrobot»")),
        _ if hikrobot => Err(format!("это не камера Hikrobot, а «{vendor} {model}»")),
        _ => Ok(model),
    }
}

fn take_control(client: &mut Client) -> Result<(), String> {
    client.write(reg::CONTROL_PRIVILEGE, 2).map_err(|error| {
        if error.is_access_denied() {
            "камера занята другой программой — закройте её там (в MVS: Disconnect)".to_string()
        } else {
            format!("управление камерой: {error}")
        }
    })
}

fn start_hikrobot(client: &mut Client, socket: &UdpSocket, device: SocketAddrV4, model: &str, settings: &HikrobotSettings) -> Result<Started, String> {
    let _ = client.write(reg::HEARTBEAT_TIMEOUT, HEARTBEAT_TIMEOUT_MS);
    let _ = client.write(hik::STOP, 1);
    named("режим запуска", client.write(hik::TRIGGER_MODE, 0))?;
    named("непрерывная съёмка", client.write(hik::ACQUISITION_MODE, hik::CONTINUOUS))?;

    let mut note = String::new();
    let (width, height) = set_full_frame(client, settings.binning, &mut note)?;
    // Colour models end in GC/UC, monochrome ones in GM/UM.
    let colour = model.split('-').any(|part| part.ends_with("GC"));
    let wanted = if colour { hik::YUV422_YUYV } else { hik::MONO8 };
    if client.write(hik::PIXEL_FORMAT, wanted).is_err() && wanted != hik::MONO8 {
        let _ = client.write(hik::PIXEL_FORMAT, hik::MONO8);
    }
    let pixel_format = named("формат пикселей", client.read(hik::PIXEL_FORMAT))?;
    let layout = PixelLayout::from_code(pixel_format).ok_or_else(|| format!("формат пикселей 0x{pixel_format:08X} не поддерживается"))?;

    named("порт видео", client.write(reg::STREAM_PORT, port_of(socket)?))?;
    named("адрес видео", client.write(reg::STREAM_DESTINATION, u32::from(client.local_ip())))?;
    let video_port = client.read(reg::STREAM_SOURCE_PORT).ok().and_then(|port| u16::try_from(port).ok()).filter(|&port| port != 0);
    punch(socket, *device.ip(), video_port);
    let (packet_size, tested) = negotiate_packet_size(client, socket, *device.ip())?;
    if !tested {
        note.push_str(" · тестовые пакеты не дошли");
    } else if packet_size < 8000 {
        note.push_str(" · Jumbo-пакеты до ПК не доходят: их режет коммутатор или сетевая карта");
    }
    let frame_bytes = width as usize * height as usize * layout.bytes_per_pixel();
    set_exposure(client, settings)?;
    let fps = set_frame_rate(client, settings.fps, frame_bytes, packet_size)?;
    if fps < settings.fps * 0.95 {
        note.push_str(&format!(" · камера даёт только {fps:.1} к/с (выдержка, размер кадра или пакета)"));
    }
    named("запуск съёмки", client.write(hik::START, hik::START_NOW))?;
    Ok(Started {
        packet_size: Some(packet_size as usize),
        fps,
        resend: true,
        video_port,
        note: format!("{model} · {width}×{height} · {fps:.1} к/с · пакет {packet_size}{note}"),
    })
}

/// Binning first: it changes the largest size.
fn set_full_frame(client: &mut Client, binning: bool, note: &mut String) -> Result<(u32, u32), String> {
    let factor = if binning { 0x0002_0002 } else { 0x0001_0001 };
    let set = client.write(hik::BINNING, factor).and_then(|()| client.read(hik::BINNING));
    if binning && set.ok() != Some(factor) {
        note.push_str(" · биннинг не поддерживается");
    }
    let _ = client.write(hik::OFFSET_X, 0);
    let _ = client.write(hik::OFFSET_Y, 0);
    let mut side = |limit: u32, step: u32, register: u32| -> Result<u32, gvcp::Error> {
        let largest = client.read(limit)?;
        let step = client.read(step).unwrap_or(1).max(1);
        client.write(register, largest - largest % step)?;
        client.read(register)
    };
    let width = named("ширина кадра", side(hik::WIDTH_MAX, hik::WIDTH_STEP, hik::WIDTH))?;
    let height = named("высота кадра", side(hik::HEIGHT_MAX, hik::HEIGHT_STEP, hik::HEIGHT))?;
    Ok((width, height))
}

/// The largest packet that gets through unfragmented, found with the camera's own test packets.
fn negotiate_packet_size(client: &mut Client, socket: &UdpSocket, device: Ipv4Addr) -> Result<(u32, bool), String> {
    let largest = client.read(hik::PACKET_MAX).unwrap_or(1500);
    let mut buffer = vec![0_u8; 65_536];
    for size in PACKET_SIZES.into_iter().filter(|&size| size <= largest.max(1500)) {
        if client.write(reg::STREAM_PACKET_SIZE, DO_NOT_FRAGMENT | size).is_err() {
            continue;
        }
        for _ in 0..3 {
            let _ = client.write(reg::STREAM_PACKET_SIZE, FIRE_TEST_PACKET | DO_NOT_FRAGMENT | size);
            let deadline = Instant::now() + Duration::from_millis(100);
            while Instant::now() < deadline {
                let _ = socket.set_read_timeout(Some(Duration::from_millis(30)));
                // IP and UDP headers are part of the size.
                if matches!(socket.recv_from(&mut buffer), Ok((count, from)) if from.ip() == IpAddr::V4(device) && count + 28 == size as usize) {
                    let _ = socket.set_read_timeout(Some(Duration::from_millis(200)));
                    return Ok((size, true));
                }
            }
        }
    }
    let _ = socket.set_read_timeout(Some(Duration::from_millis(200)));
    named("размер пакета", client.write(reg::STREAM_PACKET_SIZE, DO_NOT_FRAGMENT | 1500))?;
    Ok((1500, false))
}

fn set_exposure(client: &mut Client, settings: &HikrobotSettings) -> Result<(), String> {
    named("автовыдержка", client.write(hik::EXPOSURE_AUTO, if settings.exposure_auto { hik::AUTO_CONTINUOUS } else { 0 }))?;
    if !settings.exposure_auto {
        let (min, max) = (client.read(hik::EXPOSURE_MIN).unwrap_or(1), client.read(hik::EXPOSURE_MAX).unwrap_or(1_000_000));
        named("выдержка", client.write(hik::EXPOSURE, settings.exposure_us.clamp(min, max.max(min))))?;
    }
    named("автоусиление", client.write(hik::GAIN_AUTO, if settings.gain_auto { hik::AUTO_CONTINUOUS } else { 0 }))?;
    if !settings.gain_auto {
        let (min, max) = (client.read(hik::GAIN_MIN).unwrap_or(64), client.read(hik::GAIN_MAX).unwrap_or(u32::MAX));
        let units = (settings.gain_db / hik::DB_PER_UNIT + hik::ZERO_DB).round() as u32;
        named("усиление", client.write(hik::GAIN, units.clamp(min, max.max(min))))?;
    }
    Ok(())
}

/// Sets the frame rate and spreads the packets over the frame time, so a second camera on the same network
/// port gets its share instead of losing packets in the switch. Returns the rate the camera will reach.
fn set_frame_rate(client: &mut Client, fps: f32, frame_bytes: usize, packet_size: u32) -> Result<f32, String> {
    let unit = client.read(hik::FPS_UNIT).unwrap_or(10_000).max(1) as f32;
    let max = client.read(hik::MAX_FPS).unwrap_or(u32::MAX);
    let ticks = ((fps * unit) as u32).min(max).min(hik::FRAME_RATE_ON - 1);
    named("частота кадров", client.write(hik::FRAME_RATE, hik::FRAME_RATE_ON | ticks))?;
    let frequency = u64::from(client.read(reg::TICK_FREQUENCY_HIGH).unwrap_or(0)) << 32 | u64::from(client.read(reg::TICK_FREQUENCY_LOW).unwrap_or(0));
    let _ = client.write(reg::STREAM_PACKET_DELAY, packet_delay(fps, frame_bytes, packet_size, frequency));
    let resulting = |client: &mut Client| client.read(hik::RESULTING_FRAME_RATE).map(|value| value as f32 / unit);
    match resulting(client) {
        Ok(rate) if rate >= fps * 0.98 => Ok(fps),
        Ok(_) => {
            // The pause between packets must never cost frames.
            let _ = client.write(reg::STREAM_PACKET_DELAY, 0);
            Ok(resulting(client).unwrap_or(fps).clamp(0.1, fps))
        }
        Err(_) => Ok(fps),
    }
}

/// Pause between packets in camera ticks: the frame takes 80 % of the frame time on a gigabit link.
fn packet_delay(fps: f32, frame_bytes: usize, packet_size: u32, frequency: u64) -> u32 {
    let packets = frame_bytes.div_ceil(packet_size.saturating_sub(36).max(1) as usize).max(1) as f64;
    // Ethernet header, checksum, preamble and the gap between packets.
    let on_wire = f64::from(packet_size + 38) * 8.0 / 1e9;
    let pause = 0.8 / f64::from(fps) / packets - on_wire;
    (pause.max(0.0) * frequency as f64).min(1_000_000.0) as u32
}

fn release_hikrobot(client: &mut Client) {
    let _ = client.write(hik::STOP, 1);
    let _ = client.write(reg::STREAM_PORT, 0);
    let _ = client.write(reg::CONTROL_PRIVILEGE, 0);
}

// ---------------------------------------------------------------- UCE1212

fn start_uce(client: &mut Client, socket: &UdpSocket, device: Ipv4Addr) -> Result<Started, String> {
    // A running stream ignores the start command and keeps its old destination.
    named("тепловизионный модуль", client.write(hik::STOP, 1))?;
    named("порт видео", client.write(reg::STREAM_PORT, port_of(socket)?))?;
    named("адрес видео", client.write(reg::STREAM_DESTINATION, u32::from(client.local_ip())))?;
    let width = named("ширина кадра", client.read(hik::WIDTH))?;
    let height = named("высота кадра", client.read(hik::HEIGHT))?;
    // Two of its registers do not tell the truth (measured on the module): the source port reads 3956 while the
    // video comes from 3957, the packet size reads 1500 or 8228 while 8228 is always sent.
    let video_port = Some(uce::VIDEO_PORT);
    punch(socket, device, video_port);
    named("запуск видео", client.write(hik::START, hik::START_NOW))?;
    Ok(Started {
        packet_size: None,
        fps: uce::FPS,
        resend: false,
        video_port,
        note: format!("UCE1212 · {width}×{height}"),
    })
}

// ---------------------------------------------------------------- receiving, encoding, control

/// The newest received picture. Encoding slower than the camera skips pictures instead of falling behind.
#[derive(Default)]
struct Mailbox {
    slot: Mutex<Slot>,
    filled: Condvar,
}

#[derive(Default)]
struct Slot {
    frame: Option<(Frame, Duration)>,
    /// Buffers on their way back to the receiver.
    used: Vec<Vec<u8>>,
    skipped: u64,
    closed: bool,
}

impl Mailbox {
    fn put(&self, frame: Frame, at: Duration, assembler: &mut Assembler) {
        let mut slot = lock(&self.slot);
        if let Some((old, _)) = slot.frame.replace((frame, at)) {
            slot.skipped += 1;
            assembler.recycle(old.pixels);
        }
        for pixels in slot.used.drain(..) {
            assembler.recycle(pixels);
        }
        self.filled.notify_one();
    }

    /// Waits for a picture; `None` once closed.
    fn take(&self) -> Option<(Frame, Duration)> {
        let mut slot = lock(&self.slot);
        loop {
            if slot.closed {
                return None;
            }
            if let Some(frame) = slot.frame.take() {
                return Some(frame);
            }
            slot = self.filled.wait(slot).unwrap_or_else(|poisoned| poisoned.into_inner());
        }
    }

    fn close(&self) {
        lock(&self.slot).closed = true;
        self.filled.notify_all();
    }
}

/// Closes the mailbox however its owner ends, so no thread waits for a picture that will not come.
struct CloseOnDrop<'a>(&'a Mailbox);

impl Drop for CloseOnDrop<'_> {
    fn drop(&mut self) {
        self.0.close();
    }
}

fn receive(
    socket: &UdpSocket,
    device: Ipv4Addr,
    started: &Started,
    mut resender: Option<gvcp::Resender>,
    mailbox: &Mailbox,
    counters: &Mutex<Counters>,
    ended: &(dyn Fn() -> bool + Sync),
) -> Result<(), String> {
    let _close = CloseOnDrop(mailbox);
    let mut assembler = Assembler::new(started.packet_size);
    let mut missing = Vec::new();
    let mut buffer = vec![0_u8; 65_536];
    let began = Instant::now();
    let mut last_frame = began;
    // A slow camera is not a stalled one.
    let patience = STALL_TIMEOUT.max(Duration::from_secs_f32(3.0 / started.fps.max(0.1)));
    let mut checked = began;
    loop {
        match socket.recv_from(&mut buffer) {
            Ok((count, from)) if from.ip() == IpAddr::V4(device) => {
                if let Some(frame) = assembler.push(&buffer[..count], &mut missing) {
                    last_frame = Instant::now();
                    mailbox.put(frame, began.elapsed(), &mut assembler);
                }
                for gap in missing.drain(..) {
                    if let Some(resender) = resender.as_mut() {
                        resender.request(gap.block, gap.extended, gap.first, gap.last);
                    }
                }
            }
            Ok(_) => {}
            Err(error) if matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::ConnectionReset) => {}
            Err(error) => return Err(format!("приём видео: {error}")),
        }
        if checked.elapsed() < TICK {
            continue;
        }
        checked = Instant::now();
        *lock(counters) = assembler.counters;
        if ended() || lock(&mailbox.slot).closed {
            return Ok(());
        }
        if last_frame.elapsed() > patience {
            let Counters { packets, complete, .. } = assembler.counters;
            return Err(match (packets, complete) {
                (0, _) => format!("камера отвечает, но видео не приходит {} с — проверьте брандмауэр (входящий UDP) и пропускают ли сетевая карта и коммутатор Jumbo-пакеты (9014)", patience.as_secs()),
                (_, 0) => "кадры приходят с потерями пакетов — включите Jumbo Packet 9014 на сетевой карте и коммутаторе или уменьшите частоту кадров".to_string(),
                _ => format!("нет целых кадров {} с", patience.as_secs()),
            });
        }
    }
}

fn encode(started: &Started, mailbox: &Mailbox, output: &mut dyn Output) -> Result<(), String> {
    let _close = CloseOnDrop(mailbox);
    let mut current: Option<(Geometry, FrameEncoder)> = None;
    let mut playing = false;
    while let Some((frame, at)) = mailbox.take() {
        if current.as_ref().is_none_or(|(geometry, _)| *geometry != frame.geometry) {
            let Geometry { pixel_format, width, height } = frame.geometry;
            let layout = PixelLayout::from_code(pixel_format).ok_or_else(|| format!("формат пикселей 0x{pixel_format:08X} не поддерживается"))?;
            current = Some((frame.geometry, FrameEncoder::new(width, height, layout, started.fps)?));
        }
        let Some((_, encoder)) = current.as_mut() else { continue };
        let encoded = encoder.encode(&frame.pixels)?;
        lock(&mailbox.slot).used.push(frame.pixels);
        if let (Some(encoded), Some(format)) = (encoded, encoder.format()) {
            output.frame(format, encoded.key, at, &encoded.data)?;
            if !playing {
                playing = true;
                output.status(true, &started.note)?;
            }
        }
    }
    Ok(())
}

/// Runs the three jobs of a session until one of them ends.
fn show(
    client: &mut Client,
    socket: &UdpSocket,
    device: SocketAddrV4,
    started: &Started,
    changes: Option<Receiver<HikrobotSettings>>,
    ended: &(dyn Fn() -> bool + Sync),
    output: &mut dyn Output,
) -> Result<(), String> {
    let resender = if started.resend { client.resender().ok() } else { None };
    let mailbox = Mailbox::default();
    let counters = Mutex::new(Counters::default());
    thread::scope(|scope| {
        let _close = CloseOnDrop(&mailbox);
        let receiver = scope.spawn(|| receive(socket, *device.ip(), started, resender, &mailbox, &counters, ended));
        let encoder = scope.spawn(|| encode(started, &mailbox, output));
        let result = control(client, socket, device, started, changes, &mailbox, &counters, ended);
        mailbox.close();
        let joined = |worker: thread::ScopedJoinHandle<'_, Result<(), String>>| worker.join().unwrap_or_else(|_| Err("внутренняя ошибка обработки видео".into()));
        // The first reason is the real one: the control loop only notices that a worker has ended.
        joined(receiver).and(joined(encoder)).and(result)
    })
}

#[allow(clippy::too_many_arguments)]
fn control(
    client: &mut Client,
    socket: &UdpSocket,
    device: SocketAddrV4,
    started: &Started,
    changes: Option<Receiver<HikrobotSettings>>,
    mailbox: &Mailbox,
    counters: &Mutex<Counters>,
    ended: &(dyn Fn() -> bool + Sync),
) -> Result<(), String> {
    let (mut beat, mut punched, mut reported) = (Instant::now(), Instant::now(), Instant::now());
    let (mut before, mut skipped_before) = (Counters::default(), 0);
    loop {
        if ended() || lock(&mailbox.slot).closed {
            return Ok(());
        }
        if let Some(changes) = &changes {
            let mut latest = None;
            while let Ok(settings) = changes.try_recv() {
                latest = Some(settings);
            }
            if let Some(settings) = latest {
                if let Err(error) = apply_live(client, &settings, started) {
                    eprintln!("[gige] {}: настройка не применена: {error}", device.ip());
                }
            }
            if beat.elapsed() >= HEARTBEAT {
                beat = Instant::now();
                let privilege = named("связь с камерой потеряна", client.read(reg::CONTROL_PRIVILEGE))?;
                if privilege & 3 == 0 {
                    return Err("камера сбросила управление (перезагрузка или обрыв связи)".into());
                }
            }
        }
        if punched.elapsed() >= PUNCH_INTERVAL {
            punched = Instant::now();
            punch(socket, *device.ip(), started.video_port);
        }
        if reported.elapsed() >= REPORT_INTERVAL {
            let now = *lock(counters);
            let skipped = lock(&mailbox.slot).skipped;
            let (lost, late) = (now.incomplete - before.incomplete, skipped - skipped_before);
            if lost > 0 || late > 0 {
                eprintln!(
                    "[gige] {}: за {:.0} с целых кадров {}, неполных {lost}, пропущено кодировщиком {late}, пакетов запрошено повторно {}",
                    device.ip(),
                    reported.elapsed().as_secs_f32(),
                    now.complete - before.complete,
                    now.requested - before.requested
                );
            }
            (before, skipped_before, reported) = (now, skipped, Instant::now());
        }
        thread::sleep(TICK);
    }
}

/// Exposure, gain and frame rate change without a restart; the size of the picture does not.
fn apply_live(client: &mut Client, settings: &HikrobotSettings, started: &Started) -> Result<(), String> {
    set_exposure(client, settings)?;
    let (width, height) = (client.read(hik::WIDTH)?, client.read(hik::HEIGHT)?);
    let pixel = PixelLayout::from_code(client.read(hik::PIXEL_FORMAT)?).map_or(1, PixelLayout::bytes_per_pixel);
    set_frame_rate(client, settings.fps, width as usize * height as usize * pixel, started.packet_size.unwrap_or(1500) as u32).map(|_| ())
}

/// Whether a device answers, and how fast.
pub fn reachable(device: SocketAddrV4) -> Result<Duration, String> {
    let mut client = Client::connect(device, Patience { attempts: 8, timeout: Duration::from_millis(150) })?;
    let asked = Instant::now();
    client.read(reg::HEARTBEAT_TIMEOUT)?;
    Ok(asked.elapsed())
}

// ---------------------------------------------------------------- commands: Hikrobot

/// Applies exposure, gain and frame rate to the running stream. `false`: no stream, they apply when it starts.
#[tauri::command]
pub fn hikrobot_apply(gige: State<'_, Arc<Gige>>, camera_id: String, settings: HikrobotSettings) -> Result<bool, String> {
    settings.validate()?;
    Ok(gige.change(&camera_id, settings))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HikrobotStatus {
    model: String,
    serial: String,
    version: String,
    width: u32,
    height: u32,
    exposure_us: u32,
    exposure_max_us: u32,
    gain_db: f32,
    gain_max_db: f32,
    /// What the camera can reach with its present settings.
    fps: f32,
    packet_size: u32,
}

fn hikrobot_state(device: SocketAddrV4) -> Result<HikrobotStatus, String> {
    let mut client = Client::connect(device, gvcp::CAMERA)?;
    let db = |units: u32| ((units as f32 - hik::ZERO_DB) * hik::DB_PER_UNIT * 10.0).round() / 10.0;
    let model = identify(&mut client, true)?;
    let unit = client.read(hik::FPS_UNIT)?.max(1) as f32;
    Ok(HikrobotStatus {
        model,
        serial: client.read_text(reg::SERIAL, 16)?,
        version: client.read_text(reg::VERSION, 32)?,
        width: client.read(hik::WIDTH)?,
        height: client.read(hik::HEIGHT)?,
        exposure_us: client.read(hik::EXPOSURE)?,
        exposure_max_us: client.read(hik::EXPOSURE_MAX)?,
        gain_db: db(client.read(hik::GAIN)?),
        gain_max_db: db(client.read(hik::GAIN_MAX)?),
        fps: client.read(hik::RESULTING_FRAME_RATE)? as f32 / unit,
        packet_size: client.read(reg::STREAM_PACKET_SIZE)? & 0xffff,
    })
}

/// Reads the camera's present values; works beside a running stream and changes nothing.
#[tauri::command]
pub async fn hikrobot_status(ip: String) -> Result<HikrobotStatus, String> {
    let device = device_address(&ip)?;
    crate::run_blocking(move || hikrobot_state(device)).await
}

// ---------------------------------------------------------------- commands: UCE1212 core

/// Settings of the thermal core the UI may change (manufacturer's protocol «B V1.6»). Output format, factory
/// reset and expert pages are left out on purpose: they can cut the video off.
#[derive(Clone, Copy, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CoreSetting {
    Palette,
    Tone,
    Zoom,
    Brightness,
    Contrast,
    NoiseReduction,
    Detail,
    Freeze,
    /// 0 closes the flap, 1 opens it.
    Shutter,
    ShutterCalibration,
    SceneCalibration,
    /// Minutes between calibrations, 0 = only on request.
    CalibrationInterval,
    /// Keeps the present settings through a power cycle.
    Save,
}

impl CoreSetting {
    /// Command address and allowed values.
    fn command(self) -> (u32, std::ops::RangeInclusive<u32>) {
        match self {
            Self::Palette => (0x0702_0004, 0..=9),
            Self::Tone => (0x0702_0219, 0..=2),
            Self::Zoom => (0x0702_0006, 1..=8),
            Self::Brightness => (0x0702_021E, 1..=5),
            Self::Contrast => (0x0702_021F, 1..=5),
            Self::NoiseReduction => (0x0702_021C, 1..=3),
            Self::Detail => (0x0702_021D, 1..=4),
            Self::Freeze => (0x0701_0002, 0..=1),
            Self::Shutter => (0x07A0_0208, 0..=1),
            Self::ShutterCalibration => (0x0702_0108, 1..=1),
            Self::SceneCalibration => (0x0702_0107, 1..=1),
            Self::CalibrationInterval => (0x0701_0001, 0..=100),
            Self::Save => (0x0701_0004, 1..=1),
        }
    }

    /// Register writes for a value.
    fn writes(self, value: u32) -> Result<Vec<(u32, u32)>, String> {
        let (address, allowed) = self.command();
        if !allowed.contains(&value) {
            return Err(format!("Значение от {} до {}", allowed.start(), allowed.end()));
        }
        Ok(match self {
            Self::Zoom => vec![(address, value * 8)],
            // The manufacturer asks to keep adaptive compensation on while the core calibrates itself.
            Self::CalibrationInterval if value > 0 => vec![(address, value), (uce::ADAPTIVE_COMPENSATION, 1)],
            _ => vec![(address, value)],
        })
    }
}

/// Sends one setting to the thermal core; resolves when the module has confirmed it.
#[tauri::command]
pub async fn uce_set(gige: State<'_, Arc<Gige>>, ip: String, setting: CoreSetting, value: u32) -> Result<(), String> {
    let device = device_address(&ip)?;
    let writes = setting.writes(value)?;
    let gige = Arc::clone(gige.inner());
    crate::run_blocking(move || {
        let _core = lock(&gige.core);
        let mut client = Client::connect(device, gvcp::LOSSY_MODULE)?;
        for (address, value) in writes {
            client.write(address, value)?;
        }
        Ok(())
    })
    .await
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoreStatus {
    /// Detector temperature, °C (not the scene: the core does not measure it).
    detector_celsius: f32,
    firmware: String,
    machine_id: u32,
    calibration_minutes: u8,
    adaptive_compensation: bool,
}

/// The core's own frame `55 AA length page subpage … checksum F0` inside the module's page buffer.
fn core_frame(buffer: &[u8], page: u8, subpage: u8) -> Option<&[u8]> {
    let start = buffer.windows(2).position(|pair| pair == [0x55, 0xAA])?;
    let length = usize::from(*buffer.get(start + 2)?);
    let frame = buffer.get(start..start + length + 5)?;
    let checksum = frame[2..frame.len() - 2].iter().fold(0, |sum, byte| sum ^ byte);
    (frame.len() >= 24 && frame[frame.len() - 2] == checksum && frame.ends_with(&[0xF0]) && frame[3] == page && frame[4] == subpage).then_some(frame)
}

fn core_page(client: &mut Client, request: u32) -> Result<Vec<u8>, String> {
    let [_, page, subpage, _] = request.to_be_bytes();
    for _ in 0..3 {
        // Answered with a dummy value; the page itself lies in the buffer a moment later.
        client.read(request)?;
        thread::sleep(Duration::from_millis(uce::PAGE_DELAY_MS));
        if let Some(frame) = core_frame(&client.read_memory(uce::PAGE_BUFFER, 256)?, page, subpage) {
            return Ok(frame.to_vec());
        }
    }
    Err("ядро тепловизора не ответило на запрос состояния".into())
}

fn core_status(status: &[u8], setup: &[u8]) -> CoreStatus {
    CoreStatus {
        detector_celsius: f32::from(i16::from_be_bytes([status[10], status[11]])) / 100.0,
        firmware: format!("{:02}.{:02}.20{:02}", status[9], status[8], status[7]),
        machine_id: u32::from_be_bytes([status[14], status[15], status[16], status[17]]),
        calibration_minutes: setup[5],
        adaptive_compensation: setup[8] != 0,
    }
}

/// Reads the state of the thermal core; changes nothing.
#[tauri::command]
pub async fn uce_status(gige: State<'_, Arc<Gige>>, ip: String) -> Result<CoreStatus, String> {
    let device = device_address(&ip)?;
    let gige = Arc::clone(gige.inner());
    crate::run_blocking(move || {
        let _core = lock(&gige.core);
        let mut client = Client::connect(device, gvcp::LOSSY_MODULE)?;
        let status = core_page(&mut client, uce::STATUS_PAGE)?;
        let setup = core_page(&mut client, uce::SETUP_PAGE)?;
        Ok(core_status(&status, &setup))
    })
    .await
}

#[cfg(test)]
mod tests;
