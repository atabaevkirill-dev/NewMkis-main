//! GVCP, the control protocol of GigE Vision cameras (UDP 3956): discovery and register access. Used for
//! Hikrobot cameras and for the Ethernet module of the UCE1212 thermal core, which speaks the same protocol.

use socket2::{Domain, Protocol, SockAddr, Socket, Type};
use std::{
    fmt,
    io::ErrorKind,
    net::{Ipv4Addr, SocketAddr, SocketAddrV4, UdpSocket},
    time::{Duration, Instant},
};

pub const PORT: u16 = 3956;

const KEY: u8 = 0x42;
const ACK_REQUIRED: u8 = 0x01;
const DISCOVERY: u16 = 0x0002;
const PACKET_RESEND: u16 = 0x0040;
const READ_REGISTER: u16 = 0x0080;
const WRITE_REGISTER: u16 = 0x0082;
const READ_MEMORY: u16 = 0x0084;
/// «Still working on it, wait this long»: sent instead of the answer.
const PENDING: u16 = 0x0089;

/// Standard (bootstrap) registers.
pub mod reg {
    pub const VENDOR: u32 = 0x0048;
    pub const MODEL: u32 = 0x0068;
    pub const VERSION: u32 = 0x0088;
    pub const SERIAL: u32 = 0x00D8;
    pub const HEARTBEAT_TIMEOUT: u32 = 0x0938;
    pub const TICK_FREQUENCY_HIGH: u32 = 0x093C;
    pub const TICK_FREQUENCY_LOW: u32 = 0x0940;
    pub const CONTROL_PRIVILEGE: u32 = 0x0A00;
    pub const STREAM_PORT: u32 = 0x0D00;
    pub const STREAM_PACKET_SIZE: u32 = 0x0D04;
    pub const STREAM_PACKET_DELAY: u32 = 0x0D08;
    pub const STREAM_DESTINATION: u32 = 0x0D18;
    pub const STREAM_SOURCE_PORT: u32 = 0x0D1C;
}

#[derive(Debug)]
pub enum Error {
    /// Nothing came back after every attempt.
    NoAnswer,
    /// The device refused with this GigE Vision status code.
    Refused(u16),
    Io(std::io::Error),
}

impl Error {
    /// Another program holds control of the camera.
    pub fn is_access_denied(&self) -> bool {
        matches!(self, Self::Refused(0x8006))
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NoAnswer => f.write_str("нет ответа по GigE Vision (UDP 3956)"),
            Self::Refused(0x8006) => f.write_str("управление занято другой программой"),
            Self::Refused(0x8003) => f.write_str("такого регистра нет"),
            Self::Refused(0x8002 | 0x8005) => f.write_str("значение вне допустимого"),
            Self::Refused(0x8004) => f.write_str("параметр сейчас только для чтения"),
            Self::Refused(0x8007) => f.write_str("устройство занято"),
            Self::Refused(status) => write!(f, "отказ 0x{status:04X}"),
            Self::Io(error) => write!(f, "сеть: {error}"),
        }
    }
}

impl From<Error> for String {
    fn from(error: Error) -> Self {
        error.to_string()
    }
}

/// How long to insist. The same request id is repeated, so a repeated write is carried out once.
#[derive(Clone, Copy, Debug)]
pub struct Patience {
    pub attempts: u32,
    pub timeout: Duration,
}

/// A healthy camera on the lab network answers within a few milliseconds.
pub const CAMERA: Patience = Patience { attempts: 4, timeout: Duration::from_millis(250) };
/// The thermal module loses 30–60 % of the packets sent to it (measured): 16 attempts leave about 0.03 %.
pub const LOSSY_MODULE: Patience = Patience { attempts: 16, timeout: Duration::from_millis(250) };

fn request(command: u16, flags: u8, id: u16, payload: &[u8]) -> Vec<u8> {
    let mut packet = Vec::with_capacity(8 + payload.len());
    packet.extend_from_slice(&[KEY, flags]);
    packet.extend_from_slice(&command.to_be_bytes());
    packet.extend_from_slice(&(payload.len() as u16).to_be_bytes());
    packet.extend_from_slice(&id.to_be_bytes());
    packet.extend_from_slice(payload);
    packet
}

fn be16(bytes: &[u8], at: usize) -> u16 {
    u16::from_be_bytes([bytes[at], bytes[at + 1]])
}

/// Local IPv4 addresses with their masks, without loopback and self-assigned ones.
pub fn local_networks() -> std::io::Result<Vec<(Ipv4Addr, Ipv4Addr)>> {
    Ok(if_addrs::get_if_addrs()?
        .into_iter()
        .filter_map(|interface| match interface.addr {
            if_addrs::IfAddr::V4(v4) if !v4.ip.is_loopback() && !v4.ip.is_link_local() => Some((v4.ip, v4.netmask)),
            _ => None,
        })
        .collect())
}

pub fn same_network(address: Ipv4Addr, (local, mask): (Ipv4Addr, Ipv4Addr)) -> bool {
    u32::from(local) & u32::from(mask) == u32::from(address) & u32::from(mask)
}

/// The address of this PC the device can reach. Binding to it keeps a VPN from taking the traffic over.
pub fn local_address(device: Ipv4Addr) -> Result<Ipv4Addr, String> {
    if device.is_loopback() {
        return Ok(Ipv4Addr::LOCALHOST);
    }
    let networks = local_networks().map_err(|error| format!("сетевые интерфейсы: {error}"))?;
    networks
        .iter()
        .find(|&&network| same_network(device, network))
        .map(|&(local, _)| local)
        .ok_or_else(|| {
            let own: Vec<String> = networks.iter().map(|(ip, _)| ip.to_string()).collect();
            let [a, b, c, _] = device.octets();
            format!("{device} в другой подсети: у этого ПК {} — добавьте сетевой карте адрес {a}.{b}.{c}.x", own.join(", "))
        })
}

/// Register access to one device. Hikrobot accepts writes only from the socket that took control.
pub struct Client {
    socket: UdpSocket,
    next_id: u16,
    patience: Patience,
}

impl Client {
    pub fn connect(device: SocketAddrV4, patience: Patience) -> Result<Self, String> {
        let local = local_address(*device.ip())?;
        let socket = UdpSocket::bind(SocketAddrV4::new(local, 0)).map_err(|error| format!("сокет управления: {error}"))?;
        socket.connect(device).map_err(|error| format!("{device}: {error}"))?;
        Ok(Self { socket, next_id: 0, patience })
    }

    pub fn local_ip(&self) -> Ipv4Addr {
        match self.socket.local_addr() {
            Ok(SocketAddr::V4(address)) => *address.ip(),
            _ => Ipv4Addr::UNSPECIFIED,
        }
    }

    /// Sends the command until it is acknowledged; returns the answer's payload.
    fn transact(&mut self, command: u16, payload: &[u8]) -> Result<Vec<u8>, Error> {
        self.next_id = self.next_id.checked_add(1).unwrap_or(1);
        let id = self.next_id;
        let packet = request(command, ACK_REQUIRED, id, payload);
        let mut buffer = [0_u8; 1024];
        for _ in 0..self.patience.attempts {
            match self.socket.send(&packet) {
                Ok(_) => {}
                // Windows reports ICMP «port unreachable» from an earlier send here.
                Err(error) if error.kind() == ErrorKind::ConnectionReset => {}
                Err(error) => return Err(Error::Io(error)),
            }
            let mut deadline = Instant::now() + self.patience.timeout;
            while let Some(left) = deadline.checked_duration_since(Instant::now()).filter(|left| !left.is_zero()) {
                self.socket.set_read_timeout(Some(left)).map_err(Error::Io)?;
                let count = match self.socket.recv(&mut buffer) {
                    Ok(count) => count,
                    Err(error) if matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => break,
                    Err(error) if error.kind() == ErrorKind::ConnectionReset => {
                        std::thread::sleep(Duration::from_millis(20));
                        continue;
                    }
                    Err(error) => return Err(Error::Io(error)),
                };
                let answer = &buffer[..count];
                // Late answers to earlier requests and the module's own events carry other ids or codes.
                if count < 8 || be16(answer, 6) != id {
                    continue;
                }
                if be16(answer, 2) == PENDING {
                    let wait = if count >= 12 { be16(answer, 10) } else { 1000 };
                    deadline = Instant::now() + Duration::from_millis(u64::from(wait.min(5000))) + self.patience.timeout;
                    continue;
                }
                if be16(answer, 2) != command + 1 {
                    continue;
                }
                return match be16(answer, 0) {
                    0 => Ok(answer[8..].to_vec()),
                    status => Err(Error::Refused(status)),
                };
            }
        }
        Err(Error::NoAnswer)
    }

    pub fn read(&mut self, register: u32) -> Result<u32, Error> {
        let answer = self.transact(READ_REGISTER, &register.to_be_bytes())?;
        answer.first_chunk().map(|bytes| u32::from_be_bytes(*bytes)).ok_or(Error::NoAnswer)
    }

    pub fn write(&mut self, register: u32, value: u32) -> Result<(), Error> {
        let mut payload = register.to_be_bytes().to_vec();
        payload.extend_from_slice(&value.to_be_bytes());
        self.transact(WRITE_REGISTER, &payload).map(|_| ())
    }

    /// `count` must be a multiple of 4, at most 512.
    pub fn read_memory(&mut self, address: u32, count: u16) -> Result<Vec<u8>, Error> {
        let mut payload = address.to_be_bytes().to_vec();
        payload.extend_from_slice(&[0, 0]);
        payload.extend_from_slice(&count.to_be_bytes());
        // The answer repeats the address first.
        self.transact(READ_MEMORY, &payload).map(|answer| answer.get(4..).unwrap_or_default().to_vec())
    }

    pub fn read_text(&mut self, address: u32, count: u16) -> Result<String, Error> {
        self.read_memory(address, count).map(|bytes| text(&bytes))
    }

    /// Asks for lost video packets again, straight from the receiving thread.
    pub fn resender(&self) -> std::io::Result<Resender> {
        Ok(Resender { socket: self.socket.try_clone()?, next_id: 0x8000 })
    }
}

/// Sends PACKETRESEND requests; the packets come back over the video socket, there is no acknowledgement.
pub struct Resender {
    socket: UdpSocket,
    next_id: u16,
}

impl Resender {
    pub fn request(&mut self, block: u64, extended: bool, first: u32, last: u32) {
        self.next_id = self.next_id.checked_add(1).unwrap_or(0x8000);
        let mut payload = vec![0, 0]; // stream channel 0
        payload.extend_from_slice(&(if extended { 0 } else { block as u16 }).to_be_bytes());
        payload.extend_from_slice(&first.to_be_bytes());
        payload.extend_from_slice(&last.to_be_bytes());
        if extended {
            payload.extend_from_slice(&block.to_be_bytes());
        }
        let flags = if extended { 0x10 } else { 0 };
        let _ = self.socket.send(&request(PACKET_RESEND, flags, self.next_id, &payload));
    }
}

/// A zero-terminated string register.
fn text(bytes: &[u8]) -> String {
    let end = bytes.iter().position(|&byte| byte == 0).unwrap_or(bytes.len());
    String::from_utf8_lossy(&bytes[..end]).trim().to_string()
}

/// A device's answer to discovery.
#[derive(Clone, Debug, PartialEq)]
pub struct Device {
    pub ip: Ipv4Addr,
    pub vendor: String,
    pub model: String,
    pub version: String,
    pub serial: String,
}

fn parse_discovery(packet: &[u8]) -> Option<Device> {
    if packet.len() < 8 + 232 || be16(packet, 0) != 0 || be16(packet, 2) != DISCOVERY + 1 {
        return None;
    }
    let data = &packet[8..];
    Some(Device {
        ip: Ipv4Addr::new(data[36], data[37], data[38], data[39]),
        vendor: text(&data[72..104]),
        model: text(&data[104..136]),
        version: text(&data[136..168]),
        serial: text(&data[216..232]),
    })
}

/// Broadcasts a discovery request through one interface and collects the answers for `window`.
pub fn discover_from(local: Ipv4Addr, window: Duration) -> std::io::Result<Vec<Device>> {
    let socket = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))?;
    socket.set_broadcast(true)?;
    socket.bind(&SockAddr::from(SocketAddrV4::new(local, 0)))?;
    let socket: UdpSocket = socket.into();
    let deadline = Instant::now() + window;
    let mut next_send = Instant::now();
    let mut found: Vec<Device> = Vec::new();
    let mut buffer = [0_u8; 1024];
    while Instant::now() < deadline {
        if Instant::now() >= next_send {
            // Repeated for modules that lose packets. 0x10: a device in another subnet may answer by broadcast.
            socket.send_to(&request(DISCOVERY, ACK_REQUIRED | 0x10, 1, &[]), SocketAddrV4::new(Ipv4Addr::BROADCAST, PORT))?;
            next_send += Duration::from_millis(300);
        }
        let wait = deadline.min(next_send).saturating_duration_since(Instant::now()).max(Duration::from_millis(1));
        socket.set_read_timeout(Some(wait))?;
        match socket.recv_from(&mut buffer) {
            Ok((count, _)) => {
                if let Some(device) = parse_discovery(&buffer[..count]) {
                    if !found.contains(&device) {
                        found.push(device);
                    }
                }
            }
            Err(error) if matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::ConnectionReset) => {}
            Err(error) => return Err(error),
        }
    }
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requests_follow_the_gvcp_layout() {
        // Captured on the thermal module: palette Iron Red.
        let mut payload = 0x0702_0004_u32.to_be_bytes().to_vec();
        payload.extend_from_slice(&2_u32.to_be_bytes());
        assert_eq!(
            request(WRITE_REGISTER, ACK_REQUIRED, 0x30, &payload),
            [0x42, 0x01, 0x00, 0x82, 0x00, 0x08, 0x00, 0x30, 0x07, 0x02, 0x00, 0x04, 0, 0, 0, 2]
        );
    }

    #[test]
    fn discovery_answer_names_the_device() {
        let mut packet = vec![0_u8; 8 + 248];
        packet[2..8].copy_from_slice(&[0, 3, 0, 248, 0, 1]);
        let mut put = |at: usize, bytes: &[u8]| packet[8 + at..8 + at + bytes.len()].copy_from_slice(bytes);
        put(36, &[192, 168, 1, 50]);
        put(72, b"Hikrobot");
        put(104, b"MV-CS050-10GM-PRO");
        put(136, b"V4.1.5 251106");
        put(216, b"DB0000001");
        let device = parse_discovery(&packet).unwrap();
        assert_eq!((device.ip.to_string().as_str(), device.model.as_str()), ("192.168.1.50", "MV-CS050-10GM-PRO"));
        assert_eq!((device.vendor.as_str(), device.serial.as_str()), ("Hikrobot", "DB0000001"));
        assert_eq!(parse_discovery(&packet[..100]), None);
    }
}
