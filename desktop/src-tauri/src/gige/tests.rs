//! Both kinds of camera against a simulated one on this computer: GVCP registers, test packets, video with
//! lost packets, lost requests.

use super::*;
use crate::gvsp;
use std::sync::atomic::AtomicU64;

#[derive(Default)]
struct Registers {
    values: HashMap<u32, u32>,
    texts: HashMap<u32, &'static str>,
    memory: Vec<u8>,
    controller: Option<SocketAddr>,
    writes: Vec<(u32, u32)>,
}

impl Registers {
    fn get(&self, register: u32) -> u32 {
        self.values.get(&register).copied().unwrap_or(0)
    }
}

/// How the simulated camera behaves.
#[derive(Clone, Copy)]
struct Habits {
    /// Hikrobot: only the program that took control may write.
    needs_control: bool,
    /// Every second request is not heard, as on the real thermal module.
    deaf: bool,
    /// Larger packets do not get through.
    mtu: u32,
    /// Loses one video packet per picture on the first sending.
    loses_video: bool,
    /// Sends packets of this size whatever its register says, as the thermal module does.
    sends: Option<usize>,
}

struct Camera {
    address: SocketAddrV4,
    registers: Arc<Mutex<Registers>>,
    resent: Arc<AtomicU64>,
    off: Arc<AtomicBool>,
}

impl Drop for Camera {
    fn drop(&mut self) {
        self.off.store(true, Ordering::Relaxed);
    }
}

const FRAME: Duration = Duration::from_millis(25);

fn picture(format: u32, width: u32, height: u32, number: usize) -> Vec<u8> {
    let bytes = if format == hik::MONO8 { 1 } else { 2 };
    (0..height as usize * width as usize * bytes).map(|i| if bytes == 2 && i % 2 == 1 { 128 } else { ((i / 8 + number) % 200) as u8 }).collect()
}

fn camera(values: &[(u32, u32)], texts: &[(u32, &'static str)], habits: Habits) -> Camera {
    let control = UdpSocket::bind("127.0.0.1:0").unwrap();
    control.set_read_timeout(Some(Duration::from_millis(20))).unwrap();
    let video = UdpSocket::bind("127.0.0.1:0").unwrap();
    let SocketAddr::V4(address) = control.local_addr().unwrap() else { unreachable!() };
    let registers = Arc::new(Mutex::new(Registers { values: values.iter().copied().collect(), texts: texts.iter().copied().collect(), ..Registers::default() }));
    let video_port = u32::from(video.local_addr().unwrap().port());
    lock(&registers).values.insert(reg::STREAM_SOURCE_PORT, video_port);
    let sent: Arc<Mutex<HashMap<u16, Vec<Vec<u8>>>>> = Arc::default();
    let (off, resent) = (Arc::new(AtomicBool::new(false)), Arc::new(AtomicU64::new(0)));
    let destination = |registers: &Registers| {
        let port = registers.get(reg::STREAM_PORT) as u16;
        (port != 0).then(|| SocketAddrV4::new(Ipv4Addr::from(registers.get(reg::STREAM_DESTINATION)), port))
    };

    // Video.
    let (state, stop, kept, output) = (Arc::clone(&registers), Arc::clone(&off), Arc::clone(&sent), video.try_clone().unwrap());
    thread::spawn(move || {
        let mut block = 0_u16;
        while !stop.load(Ordering::Relaxed) {
            thread::sleep(FRAME);
            let (target, geometry, size) = {
                let state = lock(&state);
                if state.get(hik::START) == 0 {
                    continue;
                }
                let geometry = Geometry { pixel_format: state.get(hik::PIXEL_FORMAT), width: state.get(hik::WIDTH), height: state.get(hik::HEIGHT) };
                (destination(&state), geometry, habits.sends.unwrap_or((state.get(reg::STREAM_PACKET_SIZE) & 0xffff) as usize))
            };
            let Some(target) = target else { continue };
            block = block.checked_add(1).unwrap_or(1);
            let pixels = picture(geometry.pixel_format, geometry.width, geometry.height, usize::from(block));
            let packets = gvsp::packets(block, geometry, &pixels, size);
            lock(&kept).insert(block, packets.clone());
            for (index, packet) in packets.iter().enumerate() {
                if !(habits.loses_video && index == 2) {
                    let _ = output.send_to(packet, target);
                }
            }
        }
    });

    // Control.
    let (state, stop, resends) = (Arc::clone(&registers), Arc::clone(&off), Arc::clone(&resent));
    thread::spawn(move || {
        let mut buffer = [0_u8; 1024];
        let mut heard = 0_u32;
        while !stop.load(Ordering::Relaxed) {
            let Ok((count, from)) = control.recv_from(&mut buffer) else { continue };
            let request = &buffer[..count];
            let word = |at: usize| u32::from_be_bytes(request[at..at + 4].try_into().unwrap());
            let command = u16::from_be_bytes([request[2], request[3]]);
            let mut state = lock(&state);
            if command == 0x0040 {
                let block = word(8) as u16;
                if let (Some(packets), Some(target)) = (lock(&sent).get(&block), destination(&state)) {
                    for packet in &packets[word(12) as usize..=word(16) as usize] {
                        resends.fetch_add(1, Ordering::Relaxed);
                        let _ = video.send_to(packet, target);
                    }
                }
                continue;
            }
            heard += 1;
            if habits.deaf && heard % 2 == 1 {
                continue;
            }
            let register = word(8);
            let (mut status, mut answer) = (0_u16, Vec::new());
            match command {
                0x0080 => answer.extend_from_slice(&state.get(register).to_be_bytes()),
                0x0084 => {
                    let length = word(12) as usize;
                    answer.extend_from_slice(&register.to_be_bytes());
                    let bytes = state.texts.get(&register).map_or_else(|| state.memory.clone(), |text| text.as_bytes().to_vec());
                    answer.extend(bytes.into_iter().chain(std::iter::repeat(0)).take(length));
                }
                0x0082 => {
                    let value = word(12);
                    let denied = habits.needs_control && state.controller.map_or(register != reg::CONTROL_PRIVILEGE, |owner| owner != from);
                    if denied {
                        status = 0x8006;
                    } else {
                        state.writes.push((register, value));
                        match register {
                            reg::CONTROL_PRIVILEGE => state.controller = (value != 0).then_some(from),
                            hik::STOP => {
                                state.values.insert(hik::START, 0);
                            }
                            hik::BINNING => {
                                let half = if value == 0x0002_0002 { 2 } else { 1 };
                                state.values.insert(hik::WIDTH_MAX, 640 / half);
                                state.values.insert(hik::HEIGHT_MAX, 480 / half);
                            }
                            hik::FRAME_RATE => {
                                state.values.insert(hik::RESULTING_FRAME_RATE, value & 0x3fff_ffff);
                            }
                            reg::STREAM_PACKET_SIZE if value & FIRE_TEST_PACKET != 0 && value & 0xffff <= habits.mtu => {
                                if let Some(target) = destination(&state) {
                                    let _ = video.send_to(&vec![0; (value & 0xffff) as usize - 28], target);
                                }
                            }
                            _ => {}
                        }
                        state.values.insert(register, value & !if register == reg::STREAM_PACKET_SIZE { FIRE_TEST_PACKET } else { 0 });
                        answer.extend_from_slice(&1_u32.to_be_bytes());
                    }
                }
                _ => continue,
            }
            let mut packet = status.to_be_bytes().to_vec();
            packet.extend_from_slice(&(command + 1).to_be_bytes());
            packet.extend_from_slice(&(answer.len() as u16).to_be_bytes());
            packet.extend_from_slice(&request[6..8]);
            packet.extend_from_slice(&answer);
            let _ = control.send_to(&packet, from);
        }
    });
    Camera { address, registers, resent, off }
}

fn hikrobot(habits: Habits) -> Camera {
    camera(
        &[
            (hik::WIDTH_MAX, 640),
            (hik::HEIGHT_MAX, 480),
            (hik::WIDTH_STEP, 8),
            (hik::HEIGHT_STEP, 2),
            (hik::PACKET_MAX, 9156),
            (hik::FPS_UNIT, 10_000),
            (hik::MAX_FPS, 1_000_000_000),
            (hik::EXPOSURE_MIN, 15),
            (hik::EXPOSURE_MAX, 9_959_540),
            (hik::GAIN_MIN, 64),
            (hik::GAIN_MAX, 732),
            (reg::TICK_FREQUENCY_LOW, 100_000_000),
        ],
        &[(reg::VENDOR, "Hikrobot"), (reg::MODEL, "MV-CS050-10GM-PRO"), (reg::SERIAL, "DB0000001")],
        habits,
    )
}

const HIKROBOT: Habits = Habits { needs_control: true, deaf: false, mtu: 9000, loses_video: true, sends: None };
const MODULE: Habits = Habits { needs_control: false, deaf: true, mtu: 9000, loses_video: false, sends: Some(8228) };

fn settings() -> HikrobotSettings {
    HikrobotSettings { exposure_auto: false, exposure_us: 5000, gain_auto: true, gain_db: 0.0, fps: 20.0, binning: false }
}

/// Remembers what a session shows and ends it after enough pictures.
struct Screen<'a> {
    wanted: usize,
    stop: &'a AtomicBool,
    frames: Vec<(bool, Duration, usize)>,
    format: Option<VideoFormat>,
    messages: Vec<String>,
}

impl<'a> Screen<'a> {
    fn new(wanted: usize, stop: &'a AtomicBool) -> Self {
        Self { wanted, stop, frames: Vec::new(), format: None, messages: Vec::new() }
    }
}

impl Output for Screen<'_> {
    fn status(&mut self, _playing: bool, message: &str) -> Result<(), String> {
        self.messages.push(message.into());
        Ok(())
    }
    fn frame(&mut self, format: &VideoFormat, key: bool, at: Duration, data: &[u8]) -> Result<(), String> {
        self.format = Some(format.clone());
        self.frames.push((key, at, data.len()));
        if self.frames.len() >= self.wanted {
            self.stop.store(true, Ordering::Relaxed);
        }
        Ok(())
    }
}

#[test]
fn hikrobot_video_plays_and_the_camera_is_released() {
    let camera = hikrobot(HIKROBOT);
    let (gige, stop) = (Gige::default(), AtomicBool::new(false));
    let mut screen = Screen::new(12, &stop);
    gige.run("camera1", camera.address, &Source::Hikrobot { settings: settings() }, &stop, &mut screen).unwrap();

    assert!(screen.frames[0].0, "первый кадр — ключевой");
    assert!(screen.frames.windows(2).all(|pair| pair[0].1 < pair[1].1));
    assert_eq!(screen.format.as_ref().unwrap().size, (640, 480));
    assert!(screen.messages[0].contains("MV-CS050-10GM-PRO · 640×480 · 20.0 к/с · пакет 9000"), "{:?}", screen.messages);
    assert!(camera.resent.load(Ordering::Relaxed) >= 12, "потерянные пакеты запрошены повторно");
    let state = lock(&camera.registers);
    assert_eq!((state.get(hik::START), state.get(reg::STREAM_PORT), state.controller), (0, 0, None));
    assert_eq!((state.get(hik::EXPOSURE_AUTO), state.get(hik::EXPOSURE), state.get(hik::GAIN_AUTO)), (0, 5000, 2));
    assert_eq!(state.get(hik::FRAME_RATE), 0x4000_0000 | 200_000);
    assert_eq!((state.get(hik::PIXEL_FORMAT), state.get(hik::TRIGGER_MODE), state.get(hik::ACQUISITION_MODE)), (hik::MONO8, 0, 2));
    assert_eq!(gige.running.load(Ordering::SeqCst), 0);
}

#[test]
fn hikrobot_settings_change_while_the_video_runs() {
    let camera = hikrobot(HIKROBOT);
    let (gige, stop) = (Gige::default(), AtomicBool::new(false));
    assert!(!gige.change("camera1", settings()), "без сеанса менять нечего");
    thread::scope(|scope| {
        let session = scope.spawn(|| {
            let mut screen = Screen::new(usize::MAX, &stop);
            gige.run("camera1", camera.address, &Source::Hikrobot { settings: settings() }, &stop, &mut screen).map(|()| screen.frames.len())
        });
        let wait = |done: &dyn Fn(&Registers) -> bool| {
            let deadline = Instant::now() + Duration::from_secs(5);
            while !done(&lock(&camera.registers)) {
                assert!(Instant::now() < deadline, "настройка не дошла до камеры");
                thread::sleep(Duration::from_millis(10));
            }
        };
        wait(&|state| state.get(hik::START) != 0);
        // 12 dB = 64 + 12 / 0.0359 units.
        assert!(gige.change("camera1", HikrobotSettings { gain_auto: false, gain_db: 12.0, exposure_us: 20_000, fps: 10.0, ..settings() }));
        wait(&|state| state.get(hik::GAIN) == 398 && state.get(hik::EXPOSURE) == 20_000 && state.get(hik::RESULTING_FRAME_RATE) == 100_000);
        stop.store(true, Ordering::Relaxed);
        assert!(session.join().unwrap().unwrap() > 0);
    });

    // Changed while the camera is away: a reopened stream starts with the newest settings, not its first ones.
    assert!(!gige.change("camera1", HikrobotSettings { exposure_us: 700, ..settings() }));
    let stop = AtomicBool::new(false);
    gige.run("camera1", camera.address, &Source::Hikrobot { settings: settings() }, &stop, &mut Screen::new(1, &stop)).unwrap();
    assert_eq!(lock(&camera.registers).get(hik::EXPOSURE), 700);
    // The operator opened the stream anew: its own settings count.
    gige.open("camera1", &Source::Hikrobot { settings: settings() });
    let stop = AtomicBool::new(false);
    gige.run("camera1", camera.address, &Source::Hikrobot { settings: settings() }, &stop, &mut Screen::new(1, &stop)).unwrap();
    assert_eq!(lock(&camera.registers).get(hik::EXPOSURE), 5000);
}

#[test]
fn small_packets_and_binning_are_reported() {
    let camera = hikrobot(Habits { mtu: 1500, loses_video: false, ..HIKROBOT });
    let (gige, stop) = (Gige::default(), AtomicBool::new(false));
    let mut screen = Screen::new(2, &stop);
    gige.run("camera1", camera.address, &Source::Hikrobot { settings: HikrobotSettings { binning: true, ..settings() } }, &stop, &mut screen).unwrap();
    assert_eq!(screen.format.unwrap().size, (320, 240));
    assert!(screen.messages[0].contains("пакет 1500") && screen.messages[0].contains("Jumbo"), "{:?}", screen.messages);
}

#[test]
fn a_camera_in_use_elsewhere_is_left_alone() {
    let camera = hikrobot(HIKROBOT);
    lock(&camera.registers).controller = Some("127.0.0.1:9".parse().unwrap());
    let (gige, stop) = (Gige::default(), AtomicBool::new(false));
    let error = gige.run("camera1", camera.address, &Source::Hikrobot { settings: settings() }, &stop, &mut Screen::new(1, &stop)).unwrap_err();
    assert!(error.contains("занята другой программой"), "{error}");
    assert!(lock(&camera.registers).writes.is_empty());
}

#[test]
fn another_make_is_refused() {
    let camera = camera(&[], &[(reg::VENDOR, "Basler"), (reg::MODEL, "acA1300-60gm")], HIKROBOT);
    let (gige, stop) = (Gige::default(), AtomicBool::new(false));
    let error = gige.run("camera1", camera.address, &Source::Hikrobot { settings: settings() }, &stop, &mut Screen::new(1, &stop)).unwrap_err();
    assert!(error.contains("Basler acA1300-60gm"), "{error}");
    assert!(lock(&camera.registers).writes.is_empty());
    // A Hikrobot camera in the thermal slot is named, not commanded.
    let camera = hikrobot(HIKROBOT);
    let error = gige.run("camera2", camera.address, &Source::Uce1212, &stop, &mut Screen::new(1, &stop)).unwrap_err();
    assert!(error.contains("выберите источник «Hikrobot»"), "{error}");
    assert!(lock(&camera.registers).writes.is_empty());
}

fn module() -> Camera {
    camera(&[(hik::WIDTH, 320), (hik::HEIGHT, 256), (hik::PIXEL_FORMAT, hik::YUV422_YUYV), (reg::STREAM_PACKET_SIZE, 0x4000_05dc)], &[], MODULE)
}

#[test]
fn thermal_video_plays_from_a_module_that_loses_requests() {
    let firewall = UdpSocket::bind((Ipv4Addr::LOCALHOST, uce::VIDEO_PORT)).unwrap();
    let module = module();
    let (gige, stop) = (Gige::default(), AtomicBool::new(false));
    let mut screen = Screen::new(8, &stop);
    gige.run("camera2", module.address, &Source::Uce1212, &stop, &mut screen).unwrap();
    assert_eq!(screen.format.unwrap().size, (320, 256));
    assert!(screen.messages[0].starts_with("UCE1212 · 320×256"), "{:?}", screen.messages);
    let state = lock(&module.registers);
    // Loopback has no firewall, so the datagram that opens it is looked for. Other tests send theirs here too.
    let port = state.writes.iter().find(|(register, _)| *register == reg::STREAM_PORT).unwrap().1;
    firewall.set_read_timeout(Some(Duration::from_secs(1))).unwrap();
    while u32::from(firewall.recv_from(&mut [0; 16]).expect("брандмауэр не открыт до запуска видео").1.port()) != port {}
    assert_eq!(state.writes.first(), Some(&(hik::STOP, 1)), "идущий поток сначала останавливается");
    assert_eq!(state.writes.last(), Some(&(hik::STOP, 1)), "после сеанса модуль не шлёт видео");
    assert!(state.writes.iter().all(|(register, _)| *register != reg::CONTROL_PRIVILEGE && *register != reg::STREAM_PACKET_SIZE));
}

#[test]
fn leaving_the_app_ends_the_sessions() {
    let module = module();
    let (gige, stop) = (Gige::default(), AtomicBool::new(false));
    thread::scope(|scope| {
        scope.spawn(|| gige.run("camera2", module.address, &Source::Uce1212, &stop, &mut Screen::new(usize::MAX, &stop)));
        while lock(&module.registers).get(hik::START) == 0 {
            thread::sleep(Duration::from_millis(10));
        }
        gige.stop_on_exit();
        assert_eq!(gige.running.load(Ordering::SeqCst), 0);
        assert_eq!(lock(&module.registers).get(hik::START), 0);
    });
}

/// Status page example from the manufacturer's protocol, section 3.1.
const STATUS: [u8; 24] = [
    0x55, 0xAA, 0x13, 0x00, 0x00, 0x2E, 0x00, 0x17, 0x0A, 0x11, 0x0E, 0x30, 0x02, 0x01, 0x8F, 0x3C, 0xDA, 0x97, 0x01, 0x04, 0x03, 0x00, 0xF4, 0xF0,
];
/// Setup page read from the real module.
const SETUP: [u8; 24] = [0x55, 0xAA, 0x13, 0x01, 0x00, 0x0A, 0, 0, 1, 0, 1, 0, 5, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x1D, 0xF0];

#[test]
fn core_pages_are_read_and_checked() {
    let status = core_frame(&STATUS, 0, 0).unwrap();
    let setup = core_frame(&SETUP, 1, 0).unwrap();
    assert_eq!(
        core_status(status, setup),
        CoreStatus { detector_celsius: 36.32, firmware: "17.10.2023".into(), machine_id: 2_403_130_007, calibration_minutes: 10, adaptive_compensation: true }
    );
    let mut damaged = STATUS;
    damaged[10] ^= 1;
    assert_eq!(core_frame(&damaged, 0, 0), None);
    assert_eq!(core_frame(&SETUP, 0, 0), None, "страница другая");

    let module = module();
    lock(&module.registers).memory = [&[0, 0][..], &STATUS].concat();
    let mut client = Client::connect(module.address, gvcp::LOSSY_MODULE).unwrap();
    assert_eq!(core_page(&mut client, uce::STATUS_PAGE).unwrap(), STATUS);
}

#[test]
fn core_settings_follow_the_protocol() {
    assert_eq!(CoreSetting::Palette.writes(2).unwrap(), [(0x0702_0004, 2)]);
    assert_eq!(CoreSetting::Zoom.writes(8).unwrap(), [(0x0702_0006, 64)]);
    assert_eq!(CoreSetting::Shutter.writes(0).unwrap(), [(0x07A0_0208, 0)]);
    assert_eq!(CoreSetting::CalibrationInterval.writes(10).unwrap(), [(0x0701_0001, 10), (0x0701_0007, 1)]);
    // «Only on request» leaves adaptive compensation as it is.
    assert_eq!(CoreSetting::CalibrationInterval.writes(0).unwrap(), [(0x0701_0001, 0)]);
    for (setting, value) in [(CoreSetting::Palette, 10), (CoreSetting::Zoom, 0), (CoreSetting::Contrast, 6), (CoreSetting::Save, 0), (CoreSetting::CalibrationInterval, 101)] {
        assert!(setting.writes(value).is_err(), "{setting:?} {value}");
    }
}

#[test]
fn packets_are_spread_over_the_frame() {
    // 5 MP at 10 fps: 560 packets of 9000 bytes take 40 ms on the wire and get 80 ms.
    let pause = packet_delay(10.0, 2448 * 2048, 9000, 100_000_000);
    assert!((6900..7200).contains(&pause), "{pause}");
    assert_eq!(packet_delay(24.0, 2448 * 2048, 9000, 100_000_000), 0, "на полной частоте пауз не остаётся");
}

#[test]
fn makes_are_told_apart() {
    assert_eq!(source_kind("Hikrobot", "MV-CS050-10GM-PRO"), Some("hikrobot"));
    assert_eq!(source_kind("Global Sensor Technology,Inc", "ISE1212"), Some("uce1212"));
    assert_eq!(source_kind("Basler", "acA1300-60gm"), None);
}

/// Real camera: `MKIS_GIGE=hikrobot@192.168.1.50` or `uce1212@192.168.0.2`; `MKIS_FPS`, `MKIS_BINNING=1`,
/// `MKIS_SECONDS` (10). Takes control and shows the video for a while; changes nothing that outlives a power cycle.
#[test]
#[ignore]
fn real_gige() {
    let spec = std::env::var("MKIS_GIGE").expect("MKIS_GIGE=hikrobot@192.168.1.50");
    let number = |name: &str, or: f32| std::env::var(name).ok().and_then(|value| value.parse().ok()).unwrap_or(or);
    let (kind, ip) = spec.split_once('@').unwrap();
    let device = device_address(ip).unwrap();
    let source = if kind == "hikrobot" {
        println!("{:#?}", hikrobot_state(device).unwrap());
        Source::Hikrobot { settings: HikrobotSettings { exposure_auto: true, gain_auto: true, fps: number("MKIS_FPS", 10.0), binning: number("MKIS_BINNING", 0.0) > 0.0, ..settings() } }
    } else {
        Source::Uce1212
    };
    let (gige, stop) = (Gige::default(), AtomicBool::new(false));
    let seconds = number("MKIS_SECONDS", 10.0);
    thread::scope(|scope| {
        scope.spawn(|| {
            thread::sleep(Duration::from_secs_f32(seconds));
            stop.store(true, Ordering::Relaxed);
        });
        let mut screen = Screen::new(usize::MAX, &stop);
        let result = gige.run("camera1", device, &source, &stop, &mut screen);
        println!("{result:?} · {:?}", screen.messages);
        if let (Some(first), Some(last)) = (screen.frames.first(), screen.frames.last()) {
            let gap = screen.frames.windows(2).map(|pair| pair[1].1 - pair[0].1).max().unwrap_or_default();
            let bytes: usize = screen.frames.iter().map(|frame| frame.2).sum();
            println!(
                "кадров {} · {:.1} к/с · макс. пауза {} мс · первый кадр через {} мс · {:.1} Мбит/с H.264 · {:?}",
                screen.frames.len(),
                (screen.frames.len() - 1) as f64 / (last.1 - first.1).as_secs_f64(),
                gap.as_millis(),
                first.1.as_millis(),
                bytes as f64 * 8.0 / (last.1 - first.1).as_secs_f64() / 1e6,
                screen.format.map(|format| (format.size, format.codec))
            );
        }
    });
}
