//! GVSP, the video of GigE Vision cameras: pictures cut into UDP packets, put back together here. A picture
//! with missing packets is never shown; where the camera can, the missing packets are asked for again.

use std::collections::VecDeque;

const LEADER: u8 = 1;
const TRAILER: u8 = 2;
const PAYLOAD: u8 = 3;
/// IP, UDP and GVSP headers inside the negotiated packet size.
const HEADERS: usize = 36;
const EXTENDED_HEADERS: usize = 48;
/// Pictures being assembled at once: the current one and one or two still waiting for repeated packets.
const MAX_OPEN: usize = 3;
/// Repeat requests per picture. A burst of losses beyond it means the network cannot carry the stream.
const MAX_REQUESTS: u32 = 64;
const MAX_FRAME_BYTES: usize = 128 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Geometry {
    pub pixel_format: u32,
    pub width: u32,
    pub height: u32,
}

impl Geometry {
    /// The format code carries the bits per pixel.
    fn bytes(self) -> usize {
        self.width as usize * self.height as usize * (self.pixel_format >> 16 & 0xff) as usize / 8
    }
}

/// A complete picture.
pub struct Frame {
    pub geometry: Geometry,
    pub pixels: Vec<u8>,
}

/// Packets to ask for again: `first..=last` of `block`.
#[derive(Debug, PartialEq, Eq)]
pub struct Missing {
    pub block: u64,
    pub extended: bool,
    pub first: u32,
    pub last: u32,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Counters {
    pub packets: u64,
    pub complete: u64,
    /// Pictures given up because packets were missing.
    pub incomplete: u64,
    pub requested: u64,
}

struct Block {
    id: u64,
    geometry: Geometry,
    /// Picture bytes per packet.
    chunk: usize,
    pixels: Vec<u8>,
    received: Vec<bool>,
    left: usize,
    /// The next packet expected in order; packets skipped before it were already asked for.
    next: usize,
    requests: u32,
}

pub struct Assembler {
    /// Negotiated size of a packet, headers included; `None`: what the device says about it cannot be relied on.
    packet_size: Option<usize>,
    /// Picture bytes in the largest packet so far: the packet size when none was negotiated.
    largest: usize,
    geometry: Option<Geometry>,
    open: VecDeque<Block>,
    /// Blocks up to this one are finished or given up; late packets for them are ignored.
    done: Option<u64>,
    spare: Vec<Vec<u8>>,
    pub counters: Counters,
}

fn be32(bytes: &[u8], at: usize) -> u32 {
    u32::from_be_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]])
}

/// `a` comes after `b`. Classic block ids are 16 bits and skip 0 when they wrap.
fn after(a: u64, b: u64, extended: bool) -> bool {
    if extended {
        a > b
    } else {
        let distance = (a as u16).wrapping_sub(b as u16);
        distance != 0 && distance < 0x8000
    }
}

impl Assembler {
    /// `packet_size` is the negotiated size (stream packet size register), headers included; without it the
    /// size is learnt from the packets.
    pub fn new(packet_size: Option<usize>) -> Self {
        Self { packet_size, largest: 0, geometry: None, open: VecDeque::new(), done: None, spare: Vec::new(), counters: Counters::default() }
    }

    /// Gives a used picture buffer back, so 5 MB are not allocated for every frame.
    pub fn recycle(&mut self, pixels: Vec<u8>) {
        if self.spare.len() < MAX_OPEN + 1 {
            self.spare.push(pixels);
        }
    }

    fn give_up(&mut self) {
        if let Some(block) = self.open.pop_front() {
            self.done = Some(block.id);
            self.counters.incomplete += 1;
            self.recycle(block.pixels);
        }
    }

    fn begin(&mut self, id: u64, geometry: Geometry, extended: bool) {
        let size = geometry.bytes();
        let chunk = match self.packet_size {
            Some(size) => size.saturating_sub(if extended { EXTENDED_HEADERS } else { HEADERS }),
            None => self.largest,
        }
        .max(1);
        let packets = size.div_ceil(chunk);
        let mut pixels = self.spare.pop().unwrap_or_default();
        pixels.resize(size, 0);
        self.open.push_back(Block { id, geometry, chunk, pixels, received: vec![false; packets], left: packets, next: 0, requests: 0 });
        while self.open.len() > MAX_OPEN {
            self.give_up();
        }
    }

    /// Takes one datagram. Returns the picture it completes; packets found missing are added to `missing`.
    pub fn push(&mut self, packet: &[u8], missing: &mut Vec<Missing>) -> Option<Frame> {
        if packet.len() < 8 {
            return None;
        }
        // A camera answers a repeat request it cannot fulfil with an error status and no data.
        if packet[0] & 0x80 != 0 {
            return None;
        }
        let extended = packet[4] & 0x80 != 0;
        let kind = packet[4] & 0x0f;
        let (id, number, header) = if extended {
            if packet.len() < 20 {
                return None;
            }
            let block = u64::from(be32(packet, 8)) << 32 | u64::from(be32(packet, 12));
            (block, be32(packet, 16) as usize, 20)
        } else {
            (u64::from(u16::from_be_bytes([packet[2], packet[3]])), (be32(packet, 4) & 0x00ff_ffff) as usize, 8)
        };
        // Block 0 is the test packet of the packet size negotiation.
        if id == 0 {
            return None;
        }
        let data = &packet[header..];
        if self.packet_size.is_none() && kind == PAYLOAD && data.len() > self.largest {
            // Only the last packet of a picture is shorter than the others: pictures laid out for less are wrong.
            self.largest = data.len();
            while !self.open.is_empty() {
                self.give_up();
            }
        }
        if self.done.is_some_and(|done| !after(id, done, extended)) {
            return None;
        }
        self.counters.packets += 1;
        if kind == LEADER {
            // Payload type 1 is a picture; the high bits only announce extra data after it.
            if data.len() < 24 || u16::from_be_bytes([data[2], data[3]]) & 0x3fff != 1 {
                return None;
            }
            let geometry = Geometry { pixel_format: be32(data, 12), width: be32(data, 16), height: be32(data, 20) };
            if geometry.width == 0 || geometry.height == 0 || geometry.width > 0x4000 || geometry.height > 0x4000 || geometry.bytes() == 0 || geometry.bytes() > MAX_FRAME_BYTES {
                return None;
            }
            self.geometry = Some(geometry);
        }
        if self.packet_size.is_none() && self.largest == 0 {
            return None;
        }
        let position = match self.open.iter().position(|block| block.id == id) {
            Some(position) => position,
            None => {
                // Without its leader a picture is assumed to look like the one before.
                let geometry = self.geometry?;
                if self.open.back().is_some_and(|newest| !after(id, newest.id, extended)) {
                    return None;
                }
                self.begin(id, geometry, extended);
                self.open.len() - 1
            }
        };
        let block = &mut self.open[position];
        let mut skipped = None;
        match kind {
            PAYLOAD if number >= 1 && number <= block.received.len() => {
                let index = number - 1;
                let start = index * block.chunk;
                let length = block.chunk.min(block.pixels.len() - start);
                if data.len() < length {
                    return None;
                }
                if index > block.next {
                    skipped = Some((block.next, index - 1));
                }
                block.next = block.next.max(index + 1);
                if !block.received[index] {
                    block.pixels[start..start + length].copy_from_slice(&data[..length]);
                    block.received[index] = true;
                    block.left -= 1;
                }
            }
            TRAILER if block.next < block.received.len() => {
                skipped = Some((block.next, block.received.len() - 1));
                block.next = block.received.len();
            }
            _ => {}
        }
        if let Some((first, last)) = skipped.filter(|_| block.requests < MAX_REQUESTS) {
            block.requests += 1;
            self.counters.requested += (last - first + 1) as u64;
            missing.push(Missing { block: id, extended, first: first as u32 + 1, last: last as u32 + 1 });
        }
        if block.left > 0 {
            return None;
        }
        // Older pictures still waiting for packets would come out in the wrong order now.
        for _ in 0..position {
            self.give_up();
        }
        let block = self.open.pop_front()?;
        self.done = Some(id);
        self.counters.complete += 1;
        Some(Frame { geometry: block.geometry, pixels: block.pixels })
    }
}

/// Cuts a picture into the datagrams a camera would send (tests and the simulated camera).
#[cfg(test)]
pub fn packets(block: u16, geometry: Geometry, pixels: &[u8], packet_size: usize) -> Vec<Vec<u8>> {
    let header = |kind: u8, number: usize| {
        let mut packet = vec![0, 0];
        packet.extend_from_slice(&block.to_be_bytes());
        packet.push(kind);
        packet.extend_from_slice(&(number as u32).to_be_bytes()[1..]);
        packet
    };
    let mut leader = header(LEADER, 0);
    leader.extend_from_slice(&[0, 0, 0, 1]);
    leader.extend_from_slice(&[0; 8]);
    for value in [geometry.pixel_format, geometry.width, geometry.height, 0, 0, 0] {
        leader.extend_from_slice(&value.to_be_bytes());
    }
    let mut out = vec![leader];
    for (index, part) in pixels.chunks(packet_size - HEADERS).enumerate() {
        let mut packet = header(PAYLOAD, index + 1);
        packet.extend_from_slice(part);
        out.push(packet);
    }
    let mut trailer = header(TRAILER, out.len());
    trailer.extend_from_slice(&[0, 0, 0, 1]);
    trailer.extend_from_slice(&geometry.height.to_be_bytes());
    out.push(trailer);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const GEOMETRY: Geometry = Geometry { pixel_format: 0x0108_0001, width: 40, height: 10 };

    fn picture(seed: u8) -> Vec<u8> {
        (0..400).map(|i| (i as u8).wrapping_mul(7).wrapping_add(seed)).collect()
    }

    fn feed(assembler: &mut Assembler, packets: &[Vec<u8>], missing: &mut Vec<Missing>) -> Vec<Vec<u8>> {
        packets.iter().filter_map(|packet| assembler.push(packet, missing)).map(|frame| frame.pixels).collect()
    }

    #[test]
    fn pictures_come_out_whole_and_in_order() {
        let mut assembler = Assembler::new(Some(136));
        let mut missing = Vec::new();
        for block in [1, 2, 3] {
            let parts = packets(block, GEOMETRY, &picture(block as u8), 136);
            assert_eq!(parts.len(), 6);
            assert_eq!(feed(&mut assembler, &parts, &mut missing), [picture(block as u8)]);
        }
        assert!(missing.is_empty());
        assert_eq!((assembler.counters.complete, assembler.counters.incomplete), (3, 0));
    }

    #[test]
    fn a_lost_packet_is_asked_for_and_fills_the_picture() {
        let mut assembler = Assembler::new(Some(136));
        let mut missing = Vec::new();
        let mut parts = packets(9, GEOMETRY, &picture(1), 136);
        let lost = parts.remove(2);
        assert!(feed(&mut assembler, &parts, &mut missing).is_empty());
        assert_eq!(missing, [Missing { block: 9, extended: false, first: 2, last: 2 }]);
        assert_eq!(assembler.push(&lost, &mut missing).unwrap().pixels, picture(1));
        // The last packet of a picture is noticed missing when the trailer comes.
        missing.clear();
        let mut parts = packets(10, GEOMETRY, &picture(2), 136);
        let lost = parts.remove(4);
        assert!(feed(&mut assembler, &parts, &mut missing).is_empty());
        assert_eq!(missing, [Missing { block: 10, extended: false, first: 4, last: 4 }]);
        assert!(assembler.push(&lost, &mut missing).is_some());
    }

    #[test]
    fn damaged_pictures_are_dropped_not_shown() {
        let mut assembler = Assembler::new(Some(136));
        let mut missing = Vec::new();
        let mut parts = packets(0xffff, GEOMETRY, &picture(1), 136);
        let late = parts.remove(1);
        assert!(feed(&mut assembler, &parts, &mut missing).is_empty());
        // The next picture (block ids wrap to 1) completes first: the damaged one is given up for good.
        assert_eq!(feed(&mut assembler, &packets(1, GEOMETRY, &picture(2), 136), &mut missing), [picture(2)]);
        assert!(assembler.push(&late, &mut missing).is_none());
        assert_eq!(assembler.counters.incomplete, 1);
    }

    #[test]
    fn a_picture_without_its_leader_uses_the_known_size() {
        let mut assembler = Assembler::new(Some(136));
        let mut missing = Vec::new();
        let first = packets(1, GEOMETRY, &picture(1), 136);
        assert!(feed(&mut assembler, &first[1..], &mut missing).is_empty(), "размер ещё неизвестен");
        assert_eq!(feed(&mut assembler, &packets(2, GEOMETRY, &picture(2), 136), &mut missing).len(), 1);
        assert_eq!(feed(&mut assembler, &packets(3, GEOMETRY, &picture(3), 136)[1..], &mut missing), [picture(3)]);
    }

    #[test]
    fn the_packet_size_is_learnt_when_none_was_negotiated() {
        let mut assembler = Assembler::new(None);
        let mut missing = Vec::new();
        for block in [1, 2] {
            assert_eq!(feed(&mut assembler, &packets(block, GEOMETRY, &picture(block as u8), 136), &mut missing), [picture(block as u8)]);
        }
        assert!(missing.is_empty());
        assert_eq!((assembler.counters.complete, assembler.counters.incomplete), (2, 0));
        // Joined in the middle of a picture: only its short last packet is seen.
        let mut assembler = Assembler::new(None);
        let first = packets(1, GEOMETRY, &picture(1), 166);
        assert!(feed(&mut assembler, &first[..1], &mut missing).is_empty());
        assert!(feed(&mut assembler, &first[4..], &mut missing).is_empty());
        // The next picture was laid out for that size and is lost, the one after it is whole.
        assert!(feed(&mut assembler, &packets(2, GEOMETRY, &picture(2), 166), &mut missing).is_empty());
        assert_eq!(feed(&mut assembler, &packets(3, GEOMETRY, &picture(3), 166), &mut missing), [picture(3)]);
    }

    #[test]
    fn test_packets_and_errors_are_ignored() {
        let mut assembler = Assembler::new(Some(136));
        let mut missing = Vec::new();
        assert!(assembler.push(&[0; 100], &mut missing).is_none());
        assert!(assembler.push(&[0x80, 0x0c, 0, 1, 3, 0, 0, 1], &mut missing).is_none());
        assert!(assembler.push(&[1, 2, 3], &mut missing).is_none());
        assert_eq!(assembler.counters, Counters::default());
    }
}
