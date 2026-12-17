//! Relay X3: three-channel relay board with voltage, polarity and temperature protection. It sits on an
//! RS-485 bus behind a serial-to-TCP gateway (project default 192.168.1.115:9762, the TL.0009's RS-485
//! port) and talks Pelco-D shaped frames: `FF addr cmd1 cmd2 data1 data2 sum`, `sum` = low byte of the
//! sum of the five bytes after `FF` (docs/RELAYX3_PROTOCOL.md).
//!
//! On/off commands get no answer; queries get a frame with `cmd1 = 0`, the same `cmd2` and the value in
//! `data1 data2`; settings writes get an echo frame. Settings are checked by reading them back.
//!
//! One persistent link, one command at a time. The gateway may serve a single client, so the link is
//! closed after a few idle seconds and never opened at start-up: BtWorks or another console can then use
//! the port when this app is not looking at the relay.

use serde::{Deserialize, Serialize};
use std::{
    io::{ErrorKind, Read, Write},
    net::{Shutdown, SocketAddr, TcpStream},
    sync::{Arc, Mutex, TryLockError},
    thread,
    time::{Duration, Instant},
};
use tauri::State;

const HEADER: u8 = 0xFF;
const FRAME_LEN: usize = 7;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(2);
const REPLY_TIMEOUT: Duration = Duration::from_millis(1000);
/// A settings write is answered by an echo; one that does not come is caught by the read-back.
const ECHO_TIMEOUT: Duration = Duration::from_millis(300);
/// The board needs a moment to switch before its status shows the new state.
const SETTLE: Duration = Duration::from_millis(80);
/// Gap between the frames of «all off».
const BETWEEN_FRAMES: Duration = Duration::from_millis(25);
const IDLE_CLOSE: Duration = Duration::from_secs(5);
const WATCHDOG_TICK: Duration = Duration::from_secs(1);
/// After this many unanswered queries in a row the link is dropped and opened again.
const MAX_SILENT: u32 = 3;
pub const CHANNELS: usize = 3;

const TYPE_ID: u16 = 0x0065;
const VERSION: u16 = 0x0069;
const TEMPERATURE: u16 = 0x0071;
const VOLTAGE: u16 = 0x0073;
const STATUS: u16 = 0x0077;
const ZONE_STATUS: u16 = 0x0079;
/// Settings registers are read with `0x81…0x93` and written with the same number plus this.
const WRITE_OFFSET: u16 = 0x0020;
const FLAGS: u16 = 0x0081;
const ZONE_FLAGS: u16 = 0x0083;
const VPOL_VRANGE: u16 = 0x0085;
const VOLTAGE_HYSTERESIS: u16 = 0x0087;
const OVERHEAT: [u16; CHANNELS] = [0x0089, 0x008D, 0x0091];
const OVERCOOL: [u16; CHANNELS] = [0x008B, 0x008F, 0x0093];
const SAVE: u16 = 0x00C1;
/// Output on / off, one «standard command» per channel (several may be or-ed into one frame).
const ON: [u16; CHANNELS] = [0x8800, 0x0200, 0x0020];
const OFF: [u16; CHANNELS] = [0x0800, 0x0400, 0x0040];

pub(crate) fn frame(device: u8, command: u16, data: [u8; 2]) -> [u8; FRAME_LEN] {
    let [command1, command2] = command.to_be_bytes();
    let sum = [device, command1, command2, data[0], data[1]].iter().fold(0_u8, |acc, byte| acc.wrapping_add(*byte));
    [HEADER, device, command1, command2, data[0], data[1], sum]
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Reply {
    pub device: u8,
    pub command: u16,
    pub data: [u8; 2],
}

impl Reply {
    fn word(&self) -> u16 {
        u16::from_be_bytes(self.data)
    }
}

/// Takes every complete frame with a correct checksum off the front of `buffer`. Bytes before `FF` and
/// frames with a bad checksum are skipped one byte at a time (a data byte may be `FF` itself); an
/// incomplete frame stays for the next read.
pub(crate) fn take_frames(buffer: &mut Vec<u8>) -> Vec<Reply> {
    let mut frames = Vec::new();
    loop {
        let Some(start) = buffer.iter().position(|byte| *byte == HEADER) else {
            buffer.clear();
            break;
        };
        buffer.drain(..start);
        if buffer.len() < FRAME_LEN {
            break;
        }
        let sum = buffer[1..6].iter().fold(0_u8, |acc, byte| acc.wrapping_add(*byte));
        if sum != buffer[6] {
            buffer.drain(..1);
            continue;
        }
        frames.push(Reply { device: buffer[1], command: u16::from_be_bytes([buffer[2], buffer[3]]), data: [buffer[4], buffer[5]] });
        buffer.drain(..FRAME_LEN);
    }
    frames
}

// ---------------------------------------------------------------- what the board reports

/// Protection flags of one channel (register `0x81`: four bits per channel, channel 1 in the lowest nibble).
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelFlags {
    /// Normally closed: the contact is closed with the output off.
    pub nc: bool,
    /// Polarity (reverse-voltage) control.
    pub vpol: bool,
    /// Supply voltage control.
    pub vrange: bool,
    /// Temperature control.
    pub temp: bool,
}

/// Temperature zones. As settings (register `0x83`): the output may be on in this zone; as a status
/// (`0x79`): the channel's temperature is in this zone. Three bits per channel.
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Zones {
    pub normal: bool,
    pub overheat: bool,
    pub overcool: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelStatus {
    pub on: bool,
    pub error: bool,
    /// The temperature check of this output failed.
    pub temp_error: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub channels: [ChannelStatus; CHANNELS],
    pub voltage_check: bool,
    pub voltage_error: bool,
    pub polarity_check: bool,
    pub polarity_error: bool,
    pub zones: [Zones; CHANNELS],
    /// °C.
    pub temperature: f64,
    /// V.
    pub voltage: f64,
    pub word: u16,
    pub zones_word: u16,
}

fn bit(word: u16, index: usize) -> bool {
    word & (1 << index) != 0
}

fn unpack_zones(word: u16) -> [Zones; CHANNELS] {
    std::array::from_fn(|channel| Zones { normal: bit(word, channel * 3), overheat: bit(word, channel * 3 + 1), overcool: bit(word, channel * 3 + 2) })
}

fn pack_zones(zones: &[Zones; CHANNELS]) -> u16 {
    zones.iter().enumerate().fold(0, |word, (channel, zone)| {
        word | (u16::from(zone.normal) << (channel * 3)) | (u16::from(zone.overheat) << (channel * 3 + 1)) | (u16::from(zone.overcool) << (channel * 3 + 2))
    })
}

fn unpack_flags(word: u16) -> [ChannelFlags; CHANNELS] {
    std::array::from_fn(|channel| ChannelFlags { nc: bit(word, channel * 4), vpol: bit(word, channel * 4 + 1), vrange: bit(word, channel * 4 + 2), temp: bit(word, channel * 4 + 3) })
}

fn pack_flags(flags: &[ChannelFlags; CHANNELS]) -> u16 {
    flags.iter().enumerate().fold(0, |word, (channel, flag)| {
        word | (u16::from(flag.nc) << (channel * 4)) | (u16::from(flag.vpol) << (channel * 4 + 1)) | (u16::from(flag.vrange) << (channel * 4 + 2)) | (u16::from(flag.temp) << (channel * 4 + 3))
    })
}

/// Status word (`0x77`): bit 0 voltage control, 1 voltage error, 2 polarity control, 3 polarity error, then
/// per channel «on», «error», «temperature check failed» from bits 4, 7 and 10.
fn decode_status(word: u16, zones_word: u16, temperature: u16, voltage: u16) -> Status {
    Status {
        channels: std::array::from_fn(|channel| {
            let first = 4 + channel * 3;
            ChannelStatus { on: bit(word, first), error: bit(word, first + 1), temp_error: bit(word, first + 2) }
        }),
        voltage_check: bit(word, 0),
        voltage_error: bit(word, 1),
        polarity_check: bit(word, 2),
        polarity_error: bit(word, 3),
        zones: unpack_zones(zones_word),
        temperature: f64::from(temperature as i16) / 100.0,
        voltage: f64::from(voltage) / 100.0,
        word,
        zones_word,
    }
}

/// A pair of thresholds as the board keeps them (signed °C or unsigned, one byte each): the value at
/// which the protection switches the output off and the one at which it switches it on again — the
/// hysteresis.
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Hysteresis {
    pub off: i32,
    pub on: i32,
}

/// Everything the board lets the operator set (BtWorks «Settings»).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub channels: [ChannelFlags; CHANNELS],
    /// Where each output may be on: normal / overheat / overcool temperature.
    pub zones: [Zones; CHANNELS],
    /// Reverse-voltage threshold, V (`0…255`).
    pub vpol_off_v: i32,
    /// Nominal supply voltage, V (`0…255`).
    pub vrange_v: i32,
    /// Voltage deviation from nominal that switches off / on again, % (`0…255`).
    pub voltage_off_percent: i32,
    pub voltage_on_percent: i32,
    /// °C, `-128…127`.
    pub overheat: [Hysteresis; CHANNELS],
    pub overcool: [Hysteresis; CHANNELS],
}

fn byte(value: i32, name: &str, range: std::ops::RangeInclusive<i32>) -> Result<u8, String> {
    if !range.contains(&value) {
        return Err(format!("{name}: от {} до {}", range.start(), range.end()));
    }
    Ok((value as i8) as u8)
}

fn signed(value: i32, name: &str) -> Result<u8, String> {
    byte(value, name, -128..=127)
}

fn unsigned(value: i32, name: &str) -> Result<u8, String> {
    if !(0..=255).contains(&value) {
        return Err(format!("{name}: от 0 до 255"));
    }
    Ok(value as u8)
}

/// The registers of a `Settings`, as they are written; the range of every value is checked here.
#[derive(Debug)]
struct Registers {
    flags: u16,
    zones: u16,
    vpol_vrange: [u8; 2],
    voltage: [u8; 2],
    overheat: [[u8; 2]; CHANNELS],
    overcool: [[u8; 2]; CHANNELS],
}

impl Settings {
    fn registers(&self) -> Result<Registers, String> {
        let pair = |value: &Hysteresis, name: &str| Ok::<_, String>([signed(value.off, &format!("{name}, выкл"))?, signed(value.on, &format!("{name}, вкл"))?]);
        let mut overheat = [[0; 2]; CHANNELS];
        let mut overcool = [[0; 2]; CHANNELS];
        for channel in 0..CHANNELS {
            overheat[channel] = pair(&self.overheat[channel], &format!("Канал {} · перегрев", channel + 1))?;
            overcool[channel] = pair(&self.overcool[channel], &format!("Канал {} · переохлаждение", channel + 1))?;
        }
        Ok(Registers {
            flags: pack_flags(&self.channels),
            zones: pack_zones(&self.zones),
            vpol_vrange: [unsigned(self.vpol_off_v, "Порог переполюсовки, В")?, unsigned(self.vrange_v, "Номинальное напряжение, В")?],
            voltage: [unsigned(self.voltage_off_percent, "Напряжение: выкл, %")?, unsigned(self.voltage_on_percent, "Напряжение: вкл, %")?],
            overheat,
            overcool,
        })
    }
}

fn hysteresis(data: [u8; 2]) -> Hysteresis {
    Hysteresis { off: i32::from(data[0] as i8), on: i32::from(data[1] as i8) }
}

/// What differs between what was written and what the board reports, for the operator.
fn differences(wanted: &Settings, actual: &Settings) -> Vec<String> {
    let mut out = Vec::new();
    for channel in 0..CHANNELS {
        let name = channel + 1;
        if wanted.channels[channel] != actual.channels[channel] {
            out.push(format!("канал {name}: флаги защит"));
        }
        if wanted.zones[channel] != actual.zones[channel] {
            out.push(format!("канал {name}: где разрешено включение"));
        }
        if wanted.overheat[channel] != actual.overheat[channel] {
            out.push(format!("канал {name}: гистерезис перегрева"));
        }
        if wanted.overcool[channel] != actual.overcool[channel] {
            out.push(format!("канал {name}: гистерезис переохлаждения"));
        }
    }
    if (wanted.vpol_off_v, wanted.vrange_v) != (actual.vpol_off_v, actual.vrange_v) {
        out.push("порог переполюсовки и номинальное напряжение".into());
    }
    if (wanted.voltage_off_percent, wanted.voltage_on_percent) != (actual.voltage_off_percent, actual.voltage_on_percent) {
        out.push("гистерезис напряжения".into());
    }
    out
}

// ---------------------------------------------------------------- link

enum Failure {
    /// The connection is gone or broken: the link is reopened.
    Io(String),
    /// The board did not answer.
    Silent(String),
}

struct Link {
    address: SocketAddr,
    stream: TcpStream,
    pending: Vec<u8>,
    silent: u32,
    broken: bool,
    last_used: Instant,
}

impl Link {
    fn connect(address: SocketAddr) -> Result<Link, String> {
        let stream = TcpStream::connect_timeout(&address, CONNECT_TIMEOUT).map_err(|error| {
            if error.kind() == ErrorKind::TimedOut {
                // Measured on the stand: while one client holds the port, the next one is not even accepted.
                format!("{address}: нет соединения — шлюз пускает одного клиента, порт может держать BtWorks или ProjectorOPU")
            } else {
                format!("{address}: {error}")
            }
        })?;
        let _ = stream.set_nodelay(true);
        stream.set_write_timeout(Some(REPLY_TIMEOUT)).map_err(|error| error.to_string())?;
        eprintln!("[relay] {address}: связь установлена");
        Ok(Link { address, stream, pending: Vec::new(), silent: 0, broken: false, last_used: Instant::now() })
    }

    fn close(&mut self, reason: &str) {
        let _ = self.stream.shutdown(Shutdown::Both);
        eprintln!("[relay] {}: связь закрыта ({reason})", self.address);
    }

    /// Throws away whatever the board sent unasked (a late echo, the tail of an earlier answer).
    fn drain(&mut self) -> Result<(), Failure> {
        self.pending.clear();
        self.stream.set_nonblocking(true).map_err(|error| Failure::Io(error.to_string()))?;
        let mut buffer = [0_u8; 64];
        let outcome = loop {
            match self.stream.read(&mut buffer) {
                Ok(0) => break Err(Failure::Io("соединение закрыто".into())),
                Ok(_) => continue,
                Err(error) if matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => break Ok(()),
                Err(error) if error.kind() == ErrorKind::Interrupted => continue,
                Err(error) => break Err(Failure::Io(error.to_string())),
            }
        };
        let _ = self.stream.set_nonblocking(false);
        outcome
    }

    fn write(&mut self, bytes: &[u8]) -> Result<(), Failure> {
        self.stream.write_all(bytes).map_err(|error| Failure::Io(error.to_string()))
    }

    /// The first frame (from `device`) that `accept` takes, or `None` when `timeout` passes.
    fn wait_for(&mut self, device: u8, timeout: Duration, accept: impl Fn(&Reply) -> bool) -> Result<Option<Reply>, Failure> {
        let deadline = Instant::now() + timeout;
        let mut buffer = [0_u8; 64];
        loop {
            if let Some(reply) = take_frames(&mut self.pending).into_iter().find(|reply| reply.device == device && accept(reply)) {
                return Ok(Some(reply));
            }
            let now = Instant::now();
            if now >= deadline {
                return Ok(None);
            }
            self.stream.set_read_timeout(Some((deadline - now).max(Duration::from_millis(1)))).map_err(|error| Failure::Io(error.to_string()))?;
            match self.stream.read(&mut buffer) {
                Ok(0) => return Err(Failure::Io("соединение закрыто".into())),
                Ok(count) => self.pending.extend_from_slice(&buffer[..count]),
                Err(error) if matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::Interrupted) => {}
                Err(error) => return Err(Failure::Io(error.to_string())),
            }
        }
    }

    /// Sends a query and waits for the answer with the same command.
    fn query(&mut self, device: u8, command: u16, data: [u8; 2]) -> Result<Reply, Failure> {
        self.drain()?;
        self.write(&frame(device, command, data))?;
        match self.wait_for(device, REPLY_TIMEOUT, |reply| reply.command == command)? {
            Some(reply) => {
                self.silent = 0;
                Ok(reply)
            }
            None => {
                self.silent += 1;
                if self.silent >= MAX_SILENT {
                    self.broken = true;
                }
                Err(Failure::Silent(format!("плата (адрес {device}) не ответила за {} мс — проверьте адрес Pelco-D; порт мог занять другой клиент", REPLY_TIMEOUT.as_millis())))
            }
        }
    }

    fn word(&mut self, device: u8, command: u16) -> Result<u16, Failure> {
        self.query(device, command, [0, 0]).map(|reply| reply.word())
    }

    /// Writes a settings register; the echo, when it comes, is returned.
    fn write_register(&mut self, device: u8, command: u16, data: [u8; 2]) -> Result<Option<Reply>, Failure> {
        self.drain()?;
        self.write(&frame(device, command + WRITE_OFFSET, data))?;
        self.wait_for(device, ECHO_TIMEOUT, |_| true)
    }

    /// A standard command (output on / off): the board does not answer it.
    fn command(&mut self, device: u8, command: u16) -> Result<(), Failure> {
        self.drain()?;
        self.write(&frame(device, command, [0, 0]))
    }

    fn status(&mut self, device: u8) -> Result<Status, Failure> {
        let word = self.word(device, STATUS)?;
        let temperature = self.word(device, TEMPERATURE)?;
        let voltage = self.word(device, VOLTAGE)?;
        let zones = self.word(device, ZONE_STATUS)?;
        Ok(decode_status(word, zones, temperature, voltage))
    }

    fn read_settings(&mut self, device: u8) -> Result<Settings, Failure> {
        let flags = self.word(device, FLAGS)?;
        let zones = self.word(device, ZONE_FLAGS)?;
        let [vpol_off_v, vrange_v] = self.query(device, VPOL_VRANGE, [0, 0])?.data;
        let [voltage_off, voltage_on] = self.query(device, VOLTAGE_HYSTERESIS, [0, 0])?.data;
        let mut overheat = [Hysteresis::default(); CHANNELS];
        let mut overcool = [Hysteresis::default(); CHANNELS];
        for channel in 0..CHANNELS {
            overheat[channel] = hysteresis(self.query(device, OVERHEAT[channel], [0, 0])?.data);
            overcool[channel] = hysteresis(self.query(device, OVERCOOL[channel], [0, 0])?.data);
        }
        Ok(Settings {
            channels: unpack_flags(flags),
            zones: unpack_zones(zones),
            vpol_off_v: i32::from(vpol_off_v),
            vrange_v: i32::from(vrange_v),
            voltage_off_percent: i32::from(voltage_off),
            voltage_on_percent: i32::from(voltage_on),
            overheat,
            overcool,
        })
    }

    /// Thresholds first, flags last: a protection switched on before its thresholds are written would
    /// act on the old ones and could switch an output off.
    fn write_settings(&mut self, device: u8, registers: &Registers) -> Result<Vec<Option<Reply>>, Failure> {
        let mut echoes = Vec::new();
        let mut put = |link: &mut Link, command: u16, data: [u8; 2]| -> Result<(), Failure> {
            echoes.push(link.write_register(device, command, data)?);
            Ok(())
        };
        put(self, VPOL_VRANGE, registers.vpol_vrange)?;
        put(self, VOLTAGE_HYSTERESIS, registers.voltage)?;
        for channel in 0..CHANNELS {
            put(self, OVERHEAT[channel], registers.overheat[channel])?;
            put(self, OVERCOOL[channel], registers.overcool[channel])?;
        }
        put(self, ZONE_FLAGS, registers.zones.to_be_bytes())?;
        put(self, FLAGS, registers.flags.to_be_bytes())?;
        Ok(echoes)
    }
}

#[derive(Default)]
pub struct Relay {
    link: Mutex<Option<Link>>,
}

impl Relay {
    /// Runs `task` on the link to `address`, opening it when needed. A link that turns out to be dead
    /// (the gateway dropped an idle connection) is replaced once and the task repeated.
    fn run<T>(&self, address: SocketAddr, mut task: impl FnMut(&mut Link) -> Result<T, Failure>) -> Result<T, String> {
        let mut slot = self.link.lock().unwrap_or_else(|poison| poison.into_inner());
        for attempt in 0..2 {
            let reusable = slot.as_ref().is_some_and(|link| link.address == address && !link.broken);
            if !reusable {
                if let Some(mut old) = slot.take() {
                    old.close("другой адрес или обрыв");
                }
                *slot = Some(Link::connect(address)?);
            }
            let Some(link) = slot.as_mut() else { return Err("связь с платой не открыта".into()) };
            let result = task(link);
            link.last_used = Instant::now();
            match result {
                Ok(value) => return Ok(value),
                Err(Failure::Silent(message)) => return Err(message),
                Err(Failure::Io(message)) => {
                    link.broken = true;
                    if !reusable || attempt == 1 {
                        return Err(format!("реле: {message}"));
                    }
                }
            }
        }
        Err("реле: связь не восстановилась".into())
    }

    /// Closes the link after a quiet spell so that the gateway is free for other consoles.
    fn close_idle(&self) {
        let mut slot = match self.link.try_lock() {
            Ok(slot) => slot,
            Err(TryLockError::Poisoned(poison)) => poison.into_inner(),
            Err(TryLockError::WouldBlock) => return,
        };
        if slot.as_ref().is_some_and(|link| link.broken || link.last_used.elapsed() >= IDLE_CLOSE) {
            if let Some(mut link) = slot.take() {
                link.close("простой");
            }
        }
    }

    /// Closes the link at once, for another console to take the port.
    fn release(&self) {
        let mut slot = self.link.lock().unwrap_or_else(|poison| poison.into_inner());
        if let Some(mut link) = slot.take() {
            link.close("порт освобождён");
        }
    }

    /// True while the link to `address` is open: a second connection (a TCP probe) would not be accepted.
    pub fn is_linked_to(&self, address: SocketAddr) -> bool {
        match self.link.try_lock() {
            Ok(slot) => slot.as_ref().is_some_and(|link| link.address == address && !link.broken),
            Err(TryLockError::Poisoned(poison)) => poison.into_inner().as_ref().is_some_and(|link| link.address == address),
            // A command is running on it right now.
            Err(TryLockError::WouldBlock) => true,
        }
    }
}

pub fn spawn_watchdog(relay: Arc<Relay>) {
    thread::spawn(move || loop {
        thread::sleep(WATCHDOG_TICK);
        relay.close_idle();
    });
}

// ---------------------------------------------------------------- commands

fn target(ip: &str, port: u16) -> Result<SocketAddr, String> {
    crate::validate_target(ip, port)
}

fn channel_index(channel: u8) -> Result<usize, String> {
    match usize::from(channel) {
        1..=CHANNELS => Ok(usize::from(channel) - 1),
        _ => Err(format!("Канал реле: от 1 до {CHANNELS}")),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    /// Answer to «firmware type» (`0x65`): a program or the bootloader.
    pub type_id: u16,
    pub version: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteResult {
    /// What the board holds after the write.
    pub settings: Settings,
    /// Parts the board did not take as written (empty = all as written).
    pub mismatches: Vec<String>,
    /// Echo frames received (one per register when the board answers writes).
    pub echoes: usize,
}

/// Gives the port back (the gateway serves one client at a time); the next command opens it again.
#[tauri::command]
pub async fn relay_release(relay: State<'_, Arc<Relay>>) -> Result<(), String> {
    let relay = Arc::clone(relay.inner());
    crate::run_blocking(move || {
        relay.release();
        Ok(())
    })
    .await
}

/// Temperature, voltage, protection status and the state of the three outputs.
#[tauri::command]
pub async fn relay_status(relay: State<'_, Arc<Relay>>, ip: String, port: u16, address: u8) -> Result<Status, String> {
    let socket = target(&ip, port)?;
    let relay = Arc::clone(relay.inner());
    crate::run_blocking(move || relay.run(socket, |link| link.status(address))).await
}

/// Switches one output and returns the status read back after the board had time to act.
#[tauri::command]
pub async fn relay_channel(relay: State<'_, Arc<Relay>>, ip: String, port: u16, address: u8, channel: u8, on: bool) -> Result<Status, String> {
    let socket = target(&ip, port)?;
    let index = channel_index(channel)?;
    let relay = Arc::clone(relay.inner());
    crate::run_blocking(move || {
        let status = relay.run(socket, |link| {
            link.command(address, if on { ON[index] } else { OFF[index] })?;
            thread::sleep(SETTLE);
            link.status(address)
        })?;
        eprintln!("[relay] {socket}: канал {channel} → {} (плата: {})", if on { "вкл" } else { "выкл" }, if status.channels[index].on { "включён" } else { "выключен" });
        Ok(status)
    })
    .await
}

/// Switches all three outputs off.
#[tauri::command]
pub async fn relay_all_off(relay: State<'_, Arc<Relay>>, ip: String, port: u16, address: u8) -> Result<Status, String> {
    let socket = target(&ip, port)?;
    let relay = Arc::clone(relay.inner());
    crate::run_blocking(move || {
        let status = relay.run(socket, |link| {
            for (index, command) in OFF.iter().enumerate() {
                if index > 0 {
                    thread::sleep(BETWEEN_FRAMES);
                }
                link.command(address, *command)?;
            }
            thread::sleep(SETTLE);
            link.status(address)
        })?;
        eprintln!("[relay] {socket}: все каналы → выкл");
        Ok(status)
    })
    .await
}

#[tauri::command]
pub async fn relay_info(relay: State<'_, Arc<Relay>>, ip: String, port: u16, address: u8) -> Result<Info, String> {
    let socket = target(&ip, port)?;
    let relay = Arc::clone(relay.inner());
    crate::run_blocking(move || {
        relay.run(socket, |link| {
            let type_id = link.word(address, TYPE_ID)?;
            let [major, minor] = link.query(address, VERSION, [0, 0])?.data;
            Ok(Info { type_id, version: format!("{major}.{minor:02}") })
        })
    })
    .await
}

#[tauri::command]
pub async fn relay_settings_read(relay: State<'_, Arc<Relay>>, ip: String, port: u16, address: u8) -> Result<Settings, String> {
    let socket = target(&ip, port)?;
    let relay = Arc::clone(relay.inner());
    crate::run_blocking(move || relay.run(socket, |link| link.read_settings(address))).await
}

/// Writes the settings into the board's working memory and reads them back. They are lost at power-off
/// until `relay_settings_save`.
#[tauri::command]
pub async fn relay_settings_write(relay: State<'_, Arc<Relay>>, ip: String, port: u16, address: u8, settings: Settings) -> Result<WriteResult, String> {
    let socket = target(&ip, port)?;
    let registers = settings.registers()?;
    let relay = Arc::clone(relay.inner());
    crate::run_blocking(move || {
        let result = relay.run(socket, |link| {
            let echoes = link.write_settings(address, &registers)?.iter().flatten().count();
            let actual = link.read_settings(address)?;
            Ok(WriteResult { mismatches: differences(&settings, &actual), settings: actual, echoes })
        })?;
        eprintln!("[relay] {socket}: настройки записаны, расхождений: {}", result.mismatches.len());
        Ok(result)
    })
    .await
}

/// Stores the working settings in the board's non-volatile memory.
#[tauri::command]
pub async fn relay_settings_save(relay: State<'_, Arc<Relay>>, ip: String, port: u16, address: u8) -> Result<(), String> {
    let socket = target(&ip, port)?;
    let relay = Arc::clone(relay.inner());
    crate::run_blocking(move || {
        relay.run(socket, |link| {
            link.drain()?;
            link.write(&frame(address, SAVE, [0, 0]))?;
            match link.wait_for(address, REPLY_TIMEOUT, |_| true)? {
                Some(_) => Ok(()),
                None => Err(Failure::Silent("плата не подтвердила сохранение".into())),
            }
        })?;
        eprintln!("[relay] {socket}: настройки сохранены в память платы");
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        collections::HashMap,
        net::TcpListener,
        sync::atomic::{AtomicBool, AtomicUsize, Ordering},
    };

    fn bytes(hex: &str) -> Vec<u8> {
        hex.split_whitespace().map(|byte| u8::from_str_radix(byte, 16).unwrap()).collect()
    }

    /// A relay board: registers, outputs and what it does with frames. Starts with the values read from
    /// the stand's board on 2026-11-02.
    struct Board {
        device: u8,
        registers: HashMap<u16, u16>,
        outputs: [bool; CHANNELS],
        echo: bool,
        /// Settings registers that the board silently does not take.
        deaf: Vec<u16>,
        saved: bool,
        temperature: u16,
        voltage: u16,
        drop_after: Option<usize>,
    }

    impl Board {
        fn stand() -> Board {
            let registers = HashMap::from([
                (FLAGS, 0x0111),
                (ZONE_FLAGS, 0x0049),
                (VPOL_VRANGE, 0x0960),
                (VOLTAGE_HYSTERESIS, 0x0B01),
                (OVERHEAT[0], 0x1B58),
                (OVERCOOL[0], 0xFC18),
                (OVERHEAT[1], 0x0000),
                (OVERCOOL[1], 0xFC18),
                (OVERHEAT[2], 0x1B58),
                (OVERCOOL[2], 0xFC18),
                (TYPE_ID, 0x0072),
                (VERSION, 0x0102),
            ]);
            Board { device: 1, registers, outputs: [false; 3], echo: true, deaf: Vec::new(), saved: false, temperature: 0x08A7, voltage: 0x04E4, drop_after: None }
        }

        fn status_word(&self) -> u16 {
            self.outputs.iter().enumerate().fold(0, |word, (channel, on)| word | (u16::from(*on) << (4 + channel * 3)))
        }

        /// The frame the board answers with, if any.
        fn handle(&mut self, request: Reply) -> Option<[u8; FRAME_LEN]> {
            if request.device != self.device {
                return None;
            }
            let command = request.command;
            if let Some(channel) = ON.iter().position(|code| *code == command) {
                self.outputs[channel] = true;
                return None;
            }
            if let Some(channel) = OFF.iter().position(|code| *code == command) {
                self.outputs[channel] = false;
                return None;
            }
            if command == SAVE + 0 {
                self.saved = true;
                return self.echo.then(|| frame(self.device, command, [0, 0]));
            }
            if (FLAGS + WRITE_OFFSET..=OVERCOOL[2] + WRITE_OFFSET).contains(&command) {
                let register = command - WRITE_OFFSET;
                if !self.deaf.contains(&register) {
                    self.registers.insert(register, request.word());
                }
                return self.echo.then(|| frame(self.device, command, request.data));
            }
            let value = match command {
                STATUS => self.status_word(),
                TEMPERATURE => self.temperature,
                VOLTAGE => self.voltage,
                ZONE_STATUS => 0,
                other => *self.registers.get(&other)?,
            };
            Some(frame(self.device, command, value.to_be_bytes()))
        }
    }

    fn spawn_board(board: Board) -> (SocketAddr, Arc<Mutex<Board>>, Arc<AtomicUsize>) {
        let board = Arc::new(Mutex::new(board));
        let connections = Arc::new(AtomicUsize::new(0));
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let (shared, counter) = (Arc::clone(&board), Arc::clone(&connections));
        thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { return };
                counter.fetch_add(1, Ordering::SeqCst);
                let board = Arc::clone(&shared);
                thread::spawn(move || {
                    let mut pending = Vec::new();
                    let mut buffer = [0_u8; 64];
                    let mut served = 0;
                    while let Ok(count) = stream.read(&mut buffer) {
                        if count == 0 {
                            return;
                        }
                        pending.extend_from_slice(&buffer[..count]);
                        for request in take_frames(&mut pending) {
                            let mut board = board.lock().unwrap();
                            served += 1;
                            if board.drop_after.is_some_and(|limit| served > limit) {
                                board.drop_after = None;
                                return;
                            }
                            if let Some(answer) = board.handle(request) {
                                let _ = stream.write_all(&answer);
                            }
                        }
                    }
                });
            }
        });
        (address, board, connections)
    }

    #[test]
    fn frames_match_the_documentation_and_the_real_board() {
        // Table of docs/RELAYX3_PROTOCOL.md.
        assert_eq!(frame(1, ON[0], [0, 0]).to_vec(), bytes("ff 01 88 00 00 00 89"));
        assert_eq!(frame(1, OFF[0], [0, 0]).to_vec(), bytes("ff 01 08 00 00 00 09"));
        assert_eq!(frame(1, ON[1], [0, 0]).to_vec(), bytes("ff 01 02 00 00 00 03"));
        assert_eq!(frame(1, OFF[1], [0, 0]).to_vec(), bytes("ff 01 04 00 00 00 05"));
        assert_eq!(frame(1, ON[2], [0, 0]).to_vec(), bytes("ff 01 00 20 00 00 21"));
        assert_eq!(frame(1, OFF[2], [0, 0]).to_vec(), bytes("ff 01 00 40 00 00 41"));
        // Queries sent to the stand's board (answered 2026-11-02).
        assert_eq!(frame(1, TEMPERATURE, [0, 0]).to_vec(), bytes("ff 01 00 71 00 00 72"));
        assert_eq!(frame(1, OVERCOOL[2], [0, 0]).to_vec(), bytes("ff 01 00 93 00 00 94"));
        // A write is the read code plus 0x20.
        assert_eq!(frame(1, VPOL_VRANGE + WRITE_OFFSET, [2, 24]).to_vec(), bytes("ff 01 00 a5 02 18 c0"));
    }

    #[test]
    fn the_stream_is_split_into_checked_frames() {
        // Noise, an answer, an answer with a broken checksum, an answer split across reads, a data byte FF.
        let mut buffer = bytes("00 ff 01 00 71 08 17 91 ff 01 00 73 04 e0 00 ff 01 00 77 00 ff 77 ff 01 00 71");
        let frames = take_frames(&mut buffer);
        assert_eq!(frames, vec![Reply { device: 1, command: TEMPERATURE, data: [0x08, 0x17] }, Reply { device: 1, command: STATUS, data: [0x00, 0xFF] }]);
        assert_eq!(buffer, bytes("ff 01 00 71"), "the incomplete frame waits for the rest");
        buffer.extend(bytes("08 a7 21"));
        assert_eq!(take_frames(&mut buffer), vec![Reply { device: 1, command: TEMPERATURE, data: [0x08, 0xA7] }]);
        assert!(buffer.is_empty());
    }

    #[test]
    fn answers_of_the_real_board_are_decoded() {
        // BtWorks showed 22.15 °C and 12.48 V for these (2026-11-02).
        let status = decode_status(0x0000, 0x0000, 0x08A7, 0x04E0);
        assert_eq!((status.temperature, status.voltage), (22.15, 12.48));
        assert!(status.channels.iter().all(|channel| !channel.on && !channel.error && !channel.temp_error));
        assert!(!status.voltage_check && !status.polarity_check);
        assert_eq!(decode_status(0, 0, 0xF830, 0).temperature, -20.0, "temperature is signed");
        // Registers of the stand's board: NC on all three outputs, only the normal zone allowed.
        assert_eq!(unpack_flags(0x0111), [ChannelFlags { nc: true, ..Default::default() }; 3]);
        assert_eq!(unpack_zones(0x0049), [Zones { normal: true, ..Default::default() }; 3]);
        assert_eq!(hysteresis([0x1B, 0x58]), Hysteresis { off: 27, on: 88 });
        assert_eq!(hysteresis([0xFC, 0x18]), Hysteresis { off: -4, on: 24 });
    }

    #[test]
    fn the_status_word_follows_the_description() {
        // Output 1 on, output 2 with an error, output 3 on and too hot; voltage control with an error.
        let word = 0x0001 | 0x0002 | 0x0010 | 0x0100 | 0x0400 | 0x1000;
        let status = decode_status(word, 0b010_001_100, 0, 0);
        assert!(status.voltage_check && status.voltage_error && !status.polarity_check && !status.polarity_error);
        assert_eq!(status.channels.map(|channel| (channel.on, channel.error, channel.temp_error)), [(true, false, false), (false, true, false), (true, false, true)]);
        assert_eq!(status.zones, [Zones { overcool: true, ..Default::default() }, Zones { normal: true, ..Default::default() }, Zones { overheat: true, ..Default::default() }]);
    }

    #[test]
    fn flags_and_zones_pack_back_to_what_they_were() {
        for word in [0x0000, 0x0111, 0x0FFF, 0x0A5A, 0x0421] {
            assert_eq!(pack_flags(&unpack_flags(word)), word);
        }
        for word in [0x0000, 0x0049, 0x01FF, 0x0124] {
            assert_eq!(pack_zones(&unpack_zones(word)), word);
        }
    }

    #[test]
    fn settings_outside_the_ranges_are_refused() {
        let mut settings = Settings::default();
        assert!(settings.registers().is_ok());
        settings.vrange_v = 256;
        assert!(settings.registers().unwrap_err().contains("Номинальное напряжение"));
        settings.vrange_v = 24;
        settings.overheat[1].on = 128;
        assert!(settings.registers().unwrap_err().contains("Канал 2 · перегрев, вкл"));
        settings.overheat[1].on = -128;
        settings.voltage_on_percent = -1;
        assert!(settings.registers().unwrap_err().contains("Напряжение: вкл"));
    }

    #[test]
    fn outputs_are_switched_and_the_board_state_is_read_back() {
        let (address, board, _) = spawn_board(Board::stand());
        let relay = Relay::default();
        let status = relay.run(address, |link| link.status(1)).map_err(|error| error).unwrap();
        assert!(status.channels.iter().all(|channel| !channel.on));
        assert_eq!((status.temperature, status.voltage), (22.15, 12.52));
        let status = relay
            .run(address, |link| {
                link.command(1, ON[1])?;
                thread::sleep(SETTLE);
                link.status(1)
            })
            .unwrap();
        assert_eq!(status.channels.map(|channel| channel.on), [false, true, false]);
        assert_eq!(board.lock().unwrap().outputs, [false, true, false]);
        relay
            .run(address, |link| {
                for command in OFF {
                    link.command(1, command)?;
                    thread::sleep(BETWEEN_FRAMES);
                }
                Ok(())
            })
            .unwrap();
        assert_eq!(board.lock().unwrap().outputs, [false; 3]);
    }

    #[test]
    fn a_board_with_another_address_is_not_answered_for() {
        let (address, _, _) = spawn_board(Board::stand());
        let relay = Relay::default();
        let error = relay.run(address, |link| link.status(7)).unwrap_err();
        assert!(error.contains("адрес 7") && error.contains("не ответила"), "{error}");
    }

    #[test]
    fn settings_are_read_written_and_checked_by_reading_back() {
        let (address, board, _) = spawn_board(Board::stand());
        let relay = Relay::default();
        let mut settings = relay.run(address, |link| link.read_settings(1)).unwrap();
        assert_eq!(settings.channels, [ChannelFlags { nc: true, ..Default::default() }; 3]);
        assert_eq!((settings.vpol_off_v, settings.vrange_v, settings.voltage_off_percent, settings.voltage_on_percent), (9, 96, 11, 1));
        assert_eq!(settings.overheat[0], Hysteresis { off: 27, on: 88 });
        assert_eq!(settings.overcool[1], Hysteresis { off: -4, on: 24 });

        settings.channels[1] = ChannelFlags { nc: false, vpol: true, vrange: true, temp: true };
        settings.zones[2] = Zones { normal: true, overheat: true, overcool: false };
        settings.vpol_off_v = 2;
        settings.vrange_v = 24;
        settings.voltage_off_percent = 20;
        settings.voltage_on_percent = 10;
        settings.overheat[1] = Hysteresis { off: 55, on: 65 };
        settings.overcool[2] = Hysteresis { off: -10, on: -5 };
        let registers = settings.registers().unwrap();
        let echoes = relay.run(address, |link| link.write_settings(1, &registers)).unwrap();
        assert_eq!(echoes.iter().flatten().count(), 10, "one echo per register");
        let actual = relay.run(address, |link| link.read_settings(1)).unwrap();
        assert!(differences(&settings, &actual).is_empty());
        assert_eq!(actual, settings);
        let held = board.lock().unwrap();
        assert_eq!(held.registers[&VPOL_VRANGE], 0x0218);
        assert_eq!(held.registers[&OVERCOOL[2]], 0xF6FB);
        assert!(!held.saved, "writing does not store");
    }

    #[test]
    fn a_register_the_board_ignores_is_reported() {
        let mut stand = Board::stand();
        stand.deaf = vec![VOLTAGE_HYSTERESIS];
        stand.echo = false;
        let (address, _, _) = spawn_board(stand);
        let relay = Relay::default();
        let mut settings = relay.run(address, |link| link.read_settings(1)).unwrap();
        settings.voltage_off_percent = 30;
        settings.overheat[0].on = 70;
        let registers = settings.registers().unwrap();
        let (echoes, actual) = relay
            .run(address, |link| {
                let echoes = link.write_settings(1, &registers)?;
                Ok((echoes, link.read_settings(1)?))
            })
            .unwrap();
        assert_eq!(echoes.iter().flatten().count(), 0);
        assert_eq!(differences(&settings, &actual), vec!["гистерезис напряжения".to_string()]);
    }

    #[test]
    fn saving_needs_the_boards_confirmation() {
        let (address, board, _) = spawn_board(Board::stand());
        let relay = Relay::default();
        let save = |link: &mut Link| -> Result<(), Failure> {
            link.drain()?;
            link.write(&frame(1, SAVE, [0, 0]))?;
            link.wait_for(1, REPLY_TIMEOUT, |_| true)?.map(|_| ()).ok_or_else(|| Failure::Silent("плата не подтвердила сохранение".into()))
        };
        relay.run(address, save).unwrap();
        assert!(board.lock().unwrap().saved);
        board.lock().unwrap().echo = false;
        assert!(relay.run(address, save).unwrap_err().contains("не подтвердила"));
    }

    #[test]
    fn a_dropped_connection_is_replaced_and_the_command_repeated() {
        let (address, board, connections) = spawn_board(Board::stand());
        let relay = Relay::default();
        relay.run(address, |link| link.status(1)).unwrap();
        // The gateway drops the connection before answering the next frame.
        board.lock().unwrap().drop_after = Some(4);
        let status = relay.run(address, |link| link.status(1)).unwrap();
        assert_eq!(status.temperature, 22.15);
        assert_eq!(connections.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn a_silent_board_drops_the_link_after_a_few_tries() {
        let mut stand = Board::stand();
        stand.device = 9;
        let (address, _, connections) = spawn_board(stand);
        let relay = Relay::default();
        for _ in 0..MAX_SILENT {
            assert!(relay.run(address, |link| link.word(1, STATUS)).is_err());
        }
        assert!(!relay.is_linked_to(address), "a link that stayed silent is not trusted");
        assert!(relay.run(address, |link| link.word(9, STATUS)).is_ok());
        assert_eq!(connections.load(Ordering::SeqCst), 2, "reopened for the next command");
    }

    #[test]
    fn an_idle_link_is_closed_and_a_busy_one_is_left_alone() {
        let (address, _, _) = spawn_board(Board::stand());
        let relay = Arc::new(Relay::default());
        relay.run(address, |link| link.status(1)).unwrap();
        assert!(relay.is_linked_to(address));
        relay.close_idle();
        assert!(relay.is_linked_to(address), "not idle yet");
        relay.link.lock().unwrap().as_mut().unwrap().last_used = Instant::now() - IDLE_CLOSE;
        let busy = Arc::new(AtomicBool::new(false));
        let guard = relay.link.lock().unwrap();
        let (probe, flag) = (Arc::clone(&relay), Arc::clone(&busy));
        thread::spawn(move || {
            probe.close_idle();
            flag.store(true, Ordering::SeqCst);
        })
        .join()
        .unwrap();
        assert!(busy.load(Ordering::SeqCst));
        drop(guard);
        relay.close_idle();
        assert!(!relay.is_linked_to(address));
        relay.run(address, |link| link.status(1)).unwrap();
        relay.release();
        assert!(!relay.is_linked_to(address), "released on request");
    }

    /// Read-only probe of the real board (`MKIS_RELAY=ip:port`, optional `MKIS_RELAY_ADDR`, default 1):
    /// firmware, status, settings, with times. Nothing here switches an output or writes a setting.
    #[test]
    #[ignore]
    fn real_relay_info() {
        let socket: SocketAddr = std::env::var("MKIS_RELAY").expect("MKIS_RELAY=ip:port").parse().unwrap();
        let device: u8 = std::env::var("MKIS_RELAY_ADDR").ok().and_then(|value| value.parse().ok()).unwrap_or(1);
        let relay = Relay::default();
        let started = Instant::now();
        let info = relay.run(socket, |link| Ok((link.word(device, TYPE_ID)?, link.query(device, VERSION, [0, 0])?.data))).unwrap();
        println!("тип 0x{:04X}, версия {}.{:02} — {:?}", info.0, info.1[0], info.1[1], started.elapsed());
        let started = Instant::now();
        let status = relay.run(socket, |link| link.status(device)).unwrap();
        println!("{status:#?}\n— {:?}", started.elapsed());
        let started = Instant::now();
        let settings = relay.run(socket, |link| link.read_settings(device)).unwrap();
        println!("{settings:#?}\n— {:?}", started.elapsed());
    }

    /// Exercises what `real_relay_info` does not, on the real board (`MKIS_RELAY=ip:port`, optional
    /// `MKIS_RELAY_ADDR`). **It changes the stand**, each part only when asked for:
    /// - `MKIS_RELAY_WRITE=1` writes the settings the board holds back unchanged (a same-value write) and
    ///   prints every echo frame;
    /// - `MKIS_RELAY_CHANGE=1` changes the voltage «on, %» by one and restores it (refused when a channel has
    ///   voltage control on);
    /// - `MKIS_RELAY_ZONES=<hex>` sets register `83` (where each output may be on) and leaves the rest as it is;
    /// - `MKIS_RELAY_SAVE=1` sends «save to memory» (`C1`) after the parts above and prints the answer;
    /// - `MKIS_RELAY_CHANNEL=n` switches output `n` on for `MKIS_RELAY_SECONDS` (default 1) and off again, but only
    ///   when every output is off at the start; «off» is sent even when the read-back disagrees.
    #[test]
    #[ignore]
    fn real_relay_exercise() {
        let socket: SocketAddr = std::env::var("MKIS_RELAY").expect("MKIS_RELAY=ip:port").parse().unwrap();
        let device: u8 = std::env::var("MKIS_RELAY_ADDR").ok().and_then(|value| value.parse().ok()).unwrap_or(1);
        let flag = |name: &str| std::env::var(name).is_ok_and(|value| value == "1");
        let relay = Relay::default();
        let before = relay.run(socket, |link| Ok((link.status(device)?, link.read_settings(device)?))).unwrap();
        println!("до: выходы {:?}, статус 0x{:04X}", before.0.channels.map(|channel| channel.on), before.0.word);

        if flag("MKIS_RELAY_WRITE") {
            let registers = before.1.registers().unwrap();
            let started = Instant::now();
            let echoes = relay.run(socket, |link| link.write_settings(device, &registers)).unwrap();
            println!("запись тех же значений: {:?}", started.elapsed());
            for echo in &echoes {
                match echo {
                    Some(reply) => println!("  эхо: адрес {} код 0x{:04X} данные {:02X} {:02X}", reply.device, reply.command, reply.data[0], reply.data[1]),
                    None => println!("  эхо: нет"),
                }
            }
            let after = relay.run(socket, |link| link.read_settings(device)).unwrap();
            println!("расхождения после записи: {:?}", differences(&before.1, &after));
            assert_eq!(after, before.1, "same-value write must not change anything");
        }
        if flag("MKIS_RELAY_CHANGE") {
            // The voltage hysteresis does nothing while no channel has voltage control on.
            assert!(before.1.channels.iter().all(|flags| !flags.vrange), "refusing: a channel has voltage control on");
            let mut changed = before.1.clone();
            changed.voltage_on_percent = if before.1.voltage_on_percent < 255 { before.1.voltage_on_percent + 1 } else { 254 };
            let write = |settings: &Settings| {
                let registers = settings.registers().unwrap();
                relay.run(socket, |link| {
                    link.write_settings(device, &registers)?;
                    link.read_settings(device)
                })
            };
            let held = write(&changed);
            println!("изменено: вкл, % {} → {}; плата держит {:?}", before.1.voltage_on_percent, changed.voltage_on_percent, held.as_ref().map(|settings| settings.voltage_on_percent));
            let restored = write(&before.1);
            println!("возвращено: плата держит {:?}", restored.as_ref().map(|settings| settings.voltage_on_percent));
            assert_eq!(held.unwrap(), changed, "the board did not take the changed value");
            assert_eq!(restored.unwrap(), before.1, "the original value was not restored");
        }
        if let Ok(word) = std::env::var("MKIS_RELAY_ZONES") {
            let word = u16::from_str_radix(word.trim_start_matches("0x"), 16).expect("MKIS_RELAY_ZONES=<hex word of register 83>");
            let mut changed = before.1.clone();
            changed.zones = unpack_zones(word);
            let registers = changed.registers().unwrap();
            let after = relay
                .run(socket, |link| {
                    link.write_settings(device, &registers)?;
                    link.read_settings(device)
                })
                .unwrap();
            println!("зоны: было 0x{:04X}, на плате теперь 0x{:04X}", pack_zones(&before.1.zones), pack_zones(&after.zones));
            assert_eq!(after, changed, "the board did not take the zones as written");
        }
        if flag("MKIS_RELAY_SAVE") {
            let answer = relay
                .run(socket, |link| {
                    link.drain()?;
                    link.write(&frame(device, SAVE, [0, 0]))?;
                    link.wait_for(device, REPLY_TIMEOUT, |_| true)
                })
                .unwrap();
            println!("сохранение (C1): ответ {answer:?}");
            assert!(answer.is_some(), "the board must confirm the save");
        }
        if let Some(channel) = std::env::var("MKIS_RELAY_CHANNEL").ok().and_then(|value| value.parse::<usize>().ok()) {
            let index = channel - 1;
            if before.0.channels.iter().any(|channel| channel.on) {
                println!("канал не переключался: на плате уже есть включённые выходы");
                return;
            }
            let seconds: u64 = std::env::var("MKIS_RELAY_SECONDS").ok().and_then(|value| value.parse().ok()).unwrap_or(1);
            let on = relay
                .run(socket, |link| {
                    link.command(device, ON[index])?;
                    thread::sleep(SETTLE);
                    link.status(device)
                })
                .map_err(|error| format!("{error}"));
            println!("после «вкл» канала {channel}: {:?}", on.as_ref().map(|status| (status.channels.map(|channel| channel.on), status.word)));
            thread::sleep(Duration::from_secs(seconds));
            let off = relay.run(socket, |link| {
                link.command(device, OFF[index])?;
                thread::sleep(SETTLE);
                link.status(device)
            });
            println!("после «выкл» канала {channel}: {:?}", off.as_ref().map(|status| (status.channels.map(|channel| channel.on), status.word)));
            let on = on.unwrap();
            assert!(on.channels[index].on, "the board did not report the output on");
            let off = off.unwrap();
            assert!(off.channels.iter().all(|channel| !channel.on), "the board did not report the outputs off");
        }
    }
}
