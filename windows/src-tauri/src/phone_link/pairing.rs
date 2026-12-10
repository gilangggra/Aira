// The phone link's identity: a TLS certificate made once, and the pairing token.
//
// Both live in the OS keystore (Credential Manager, Secret Service), never in a
// file and never in settings.json. If the keystore is not there the link simply
// does not start — there is no fallback to disk.
//
// The certificate is self-signed and has no name: the phone does not check a
// host name or an authority, it accepts exactly the certificate whose SHA-256 it
// was given in the pairing link (certificate pinning). So it only has to be
// generated once and kept; if it is lost, phones pair again.

use ring::digest;
use ring::rand::{SecureRandom, SystemRandom};

use super::hub::hex;

pub(super) const CERT_KEY: &str = "phone-link-cert";
pub(super) const PRIVATE_KEY: &str = "phone-link-key";
pub(super) const TOKEN_KEY: &str = "phone-link-token";

/// Where the secrets are kept. The app's implementation is the OS keystore
/// (secrets.rs); tests use memory.
pub trait SecretStore: Send + Sync {
    fn get(&self, key: &str) -> Option<String>;
    fn set(&self, key: &str, value: &str) -> Result<(), String>;
}

/// The certificate and its key, as the TLS server needs them.
#[derive(Clone)]
pub struct Identity {
    pub cert_der: Vec<u8>,
    pub key_der: Vec<u8>,
    /// Lowercase hex SHA-256 of the certificate: the `fp` of the pairing link.
    pub fingerprint: String,
}

/// The certificate already made, else a new one — stored before it is used.
pub fn load_or_create_identity(store: &dyn SecretStore) -> Result<Identity, String> {
    if let (Some(cert), Some(key)) = (store.get(CERT_KEY), store.get(PRIVATE_KEY)) {
        if let (Some(cert_der), Some(key_der)) = (unhex(&cert), unhex(&key)) {
            // A key that no longer parses means a damaged entry: start over.
            if rcgen::KeyPair::try_from(key_der.as_slice()).is_ok() {
                let fingerprint = hex(digest::digest(&digest::SHA256, &cert_der).as_ref());
                return Ok(Identity { cert_der, key_der, fingerprint });
            }
        }
    }
    let key_pair = rcgen::KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256).map_err(|e| e.to_string())?;
    let mut params = rcgen::CertificateParams::new(Vec::<String>::new()).map_err(|e| e.to_string())?;
    params.distinguished_name.push(rcgen::DnType::CommonName, "Coucou phone link");
    params.not_before = rcgen::date_time_ymd(2024, 1, 1);
    params.not_after = rcgen::date_time_ymd(2124, 1, 1);
    let cert = params.self_signed(&key_pair).map_err(|e| e.to_string())?;
    let cert_der = cert.der().to_vec();
    let key_der = key_pair.serialize_der();
    // Key first: a certificate without its key is useless, the reverse is harmless.
    store.set(PRIVATE_KEY, &hex(&key_der))?;
    store.set(CERT_KEY, &hex(&cert_der))?;
    let fingerprint = hex(digest::digest(&digest::SHA256, &cert_der).as_ref());
    Ok(Identity { cert_der, key_der, fingerprint })
}

/// The pairing token: the stored one, else a new one.
pub fn token(store: &dyn SecretStore) -> Result<String, String> {
    if let Some(t) = store.get(TOKEN_KEY).filter(|t| is_token(t)) {
        return Ok(t);
    }
    new_token(store)
}

/// A fresh token. Whatever phone held the old one is locked out.
pub fn new_token(store: &dyn SecretStore) -> Result<String, String> {
    let token = random_token()?;
    store.set(TOKEN_KEY, &token)?;
    Ok(token)
}

/// 16 to 128 characters of `[A-Za-z0-9_-]` (docs/ANDROID_LINK.md).
pub fn is_token(s: &str) -> bool {
    (16..=128).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn random_token() -> Result<String, String> {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut bytes = [0u8; 32];
    SystemRandom::new().fill(&mut bytes).map_err(|_| "no secure random source".to_string())?;
    // 64 symbols, so a byte's low six bits are uniform: 32 symbols = 192 bits.
    Ok(bytes.iter().map(|b| ALPHABET[(b & 63) as usize] as char).collect())
}

/// `aira://pair?v=1&host=…&port=…&fp=…&token=…&name=…`
pub fn pairing_link(host: &str, port: u16, fingerprint: &str, token: &str, name: &str) -> String {
    format!(
        "aira://pair?v=1&host={}&port={port}&fp={fingerprint}&token={token}&name={}",
        percent_encode(host),
        percent_encode(name)
    )
}

/// What the pairing link carries so the phone can also reach this computer through the user's relay
/// (docs/RELAY_LINK.md section 2). All four are present together or not at all.
pub struct RelayLink<'a> {
    pub url: &'a str,
    pub room: &'a str,
    pub key: &'a str,
    pub access: &'a str,
}

/// The link with the relay fields appended. Whoever holds this link holds K: it is shown only in Settings.
pub fn pairing_link_with_relay(host: &str, port: u16, fingerprint: &str, token: &str, name: &str, relay: &RelayLink) -> String {
    format!(
        "{}&relay={}&room={}&key={}&access={}",
        pairing_link(host, port, fingerprint, token, name),
        percent_encode(relay.url),
        relay.room,
        relay.key,
        relay.access
    )
}

fn percent_encode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~' | b':') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// The link as a QR code, an SVG the settings window shows.
pub fn qr_svg(link: &str) -> Option<String> {
    let code = qrcode::QrCode::new(link.as_bytes()).ok()?;
    Some(
        code.render::<qrcode::render::svg::Color>()
            .min_dimensions(220, 220)
            .quiet_zone(true)
            .dark_color(qrcode::render::svg::Color("#000000"))
            .light_color(qrcode::render::svg::Color("#ffffff"))
            .build(),
    )
}

fn unhex(s: &str) -> Option<Vec<u8>> {
    if s.len() % 2 == 1 || s.is_empty() || !s.is_ascii() {
        return None;
    }
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).ok()).collect()
}

/// Priority score for selecting a real LAN IPv4 address over VPN/tunnel adapters
/// (lower = better; `None` excludes loopback, unspecified, link-local, or non-unicast).
pub fn lan_ipv4_priority(ip: std::net::Ipv4Addr) -> Option<u8> {
    if ip.is_loopback() || ip.is_unspecified() || ip.is_link_local() || ip.is_multicast() || ip.is_broadcast() {
        return None;
    }
    let o = ip.octets();
    // Cloudflare WARP virtual tunnel interface is always 172.16.0.2 (/32)
    if ip == std::net::Ipv4Addr::new(172, 16, 0, 2) {
        return Some(200);
    }
    // Tailscale / CGNAT VPN tunnels (100.64.0.0/10)
    if o[0] == 100 && (64..=127).contains(&o[1]) {
        return Some(190);
    }
    let is_rfc1918 = (o[0] == 192 && o[1] == 168)
        || o[0] == 10
        || (o[0] == 172 && (16..=31).contains(&o[1]));
    if !is_rfc1918 {
        return Some(180);
    }
    // Virtual host bridges (Hyper-V/WSL/Docker/ICS) typically use host octet .1
    if o[3] == 1 {
        return Some(40);
    }
    if o[0] == 192 && o[1] == 168 {
        return Some(10);
    }
    if o[0] == 10 {
        return Some(15);
    }
    Some(20)
}

/// Candidate IPv4 addresses on this machine ordered by likelihood of being the real LAN/Wi-Fi adapter.
pub fn lan_ipv4_candidates() -> Vec<std::net::Ipv4Addr> {
    use std::net::{IpAddr, ToSocketAddrs, UdpSocket};

    let mut found: Vec<std::net::Ipv4Addr> = Vec::new();
    let mut push = |ip: IpAddr| {
        if let IpAddr::V4(v4) = ip {
            if lan_ipv4_priority(v4).is_some() && !found.contains(&v4) {
                found.push(v4);
            }
        }
    };

    // Probe RFC1918 routes first so VPN default gateways (e.g. Cloudflare WARP 0.0.0.0/0 -> 172.16.0.2)
    // do not mask the real Wi-Fi/Ethernet adapter.
    for target in ["192.168.1.1:9", "192.168.0.1:9", "10.0.0.1:9", "172.20.10.1:9", "192.0.2.1:9"] {
        if let Ok(sock) = UdpSocket::bind("0.0.0.0:0") {
            if sock.connect(target).is_ok() {
                if let Ok(addr) = sock.local_addr() {
                    push(addr.ip());
                }
            }
        }
    }

    // Also inspect all addresses resolved for the local hostname (covers custom LAN subnets / hotspots).
    let host = computer_name();
    if !host.is_empty() {
        if let Ok(addrs) = (host.as_str(), 0u16).to_socket_addrs() {
            for sa in addrs {
                push(sa.ip());
            }
        }
    }

    found.sort_by_key(|ip| lan_ipv4_priority(*ip).unwrap_or(u8::MAX));
    found
}

/// This computer's address on the local network, preferring real Wi-Fi/Ethernet
/// RFC1918 interfaces over VPN tunnels (e.g. Cloudflare WARP 172.16.0.2) or link-local.
pub fn lan_address() -> Option<std::net::IpAddr> {
    if let Some(best) = lan_ipv4_candidates().into_iter().next() {
        return Some(std::net::IpAddr::V4(best));
    }
    let socket = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("192.0.2.1:9").ok()?;
    let ip = socket.local_addr().ok()?.ip();
    (!ip.is_unspecified() && !ip.is_loopback()).then_some(ip)
}

/// The name the phone shows for this computer.
pub fn computer_name() -> String {
    let name = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .filter(|n| !n.trim().is_empty())
        .or_else(|| std::fs::read_to_string("/etc/hostname").ok().map(|n| n.trim().to_string()))
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| "Coucou".to_string());
    name.chars().take(48).collect()
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::Mutex;

    #[derive(Default)]
    pub struct MemStore(pub Mutex<HashMap<String, String>>);
    impl SecretStore for MemStore {
        fn get(&self, key: &str) -> Option<String> {
            self.0.lock().unwrap().get(key).cloned()
        }
        fn set(&self, key: &str, value: &str) -> Result<(), String> {
            self.0.lock().unwrap().insert(key.into(), value.into());
            Ok(())
        }
    }

    /// A store that accepts only what the real keystore accepts (`secrets::INTERNAL_KEYS`), and can be told to refuse every write.
    #[derive(Default)]
    pub struct StrictStore {
        pub inner: MemStore,
        pub refuse_writes: std::sync::atomic::AtomicBool,
    }
    impl SecretStore for StrictStore {
        fn get(&self, key: &str) -> Option<String> {
            if !crate::secrets::is_internal(key) {
                return None;
            }
            self.inner.get(key)
        }
        fn set(&self, key: &str, value: &str) -> Result<(), String> {
            if !crate::secrets::is_internal(key) {
                return Err(format!("unknown key {key}"));
            }
            if self.refuse_writes.load(std::sync::atomic::Ordering::SeqCst) {
                return Err("the keystore is locked".into());
            }
            self.inner.set(key, value)
        }
    }

    #[test]
    fn the_certificate_is_made_once_and_then_kept() {
        let store = MemStore::default();
        let first = load_or_create_identity(&store).unwrap();
        let again = load_or_create_identity(&store).unwrap();
        assert_eq!(first.cert_der, again.cert_der);
        assert_eq!(first.fingerprint, again.fingerprint);
        assert_eq!(first.fingerprint.len(), 64);
        // It is the SHA-256 of the DER, which is what the phone pins.
        assert_eq!(first.fingerprint, hex(digest::digest(&digest::SHA256, &first.cert_der).as_ref()));
    }

    #[test]
    fn a_damaged_key_means_a_new_identity_not_a_crash() {
        let store = MemStore::default();
        let first = load_or_create_identity(&store).unwrap();
        store.set(PRIVATE_KEY, "zz-not-hex").unwrap();
        let next = load_or_create_identity(&store).unwrap();
        assert_ne!(first.fingerprint, next.fingerprint);
        // And the new one is what is kept from now on.
        assert_eq!(load_or_create_identity(&store).unwrap().fingerprint, next.fingerprint);
    }

    #[test]
    fn nothing_secret_is_written_anywhere_but_the_store() {
        let store = MemStore::default();
        let id = load_or_create_identity(&store).unwrap();
        let t = token(&store).unwrap();
        let kept = store.0.lock().unwrap();
        assert_eq!(kept.get(PRIVATE_KEY).unwrap(), &hex(&id.key_der));
        assert_eq!(kept.get(TOKEN_KEY).unwrap(), &t);
    }

    #[test]
    fn tokens_are_valid_random_and_replaced_on_demand() {
        let store = MemStore::default();
        let a = token(&store).unwrap();
        assert!(is_token(&a), "{a}");
        assert_eq!(token(&store).unwrap(), a, "the token is kept");
        let b = new_token(&store).unwrap();
        assert!(is_token(&b));
        assert_ne!(a, b);
        assert_eq!(token(&store).unwrap(), b);
        // A damaged stored token is replaced rather than used.
        store.set(TOKEN_KEY, "short").unwrap();
        assert!(is_token(&token(&store).unwrap()));
    }

    #[test]
    fn the_token_alphabet_matches_the_protocol() {
        assert!(is_token(&"a".repeat(16)));
        assert!(is_token(&"A-_9".repeat(32)));
        assert!(!is_token(&"a".repeat(15)));
        assert!(!is_token(&"a".repeat(129)));
        assert!(!is_token("aaaaaaaaaaaaaaa!"));
        assert!(!is_token("aaaaaaaaaaaaaaa "));
        assert!(!is_token(""));
    }

    #[test]
    fn the_link_has_every_field_and_encodes_the_name() {
        let link = pairing_link("192.168.1.20", 47821, &"ab".repeat(32), "tok_en-1234567890abcd", "Léa's PC & co");
        assert_eq!(
            link,
            format!(
                "aira://pair?v=1&host=192.168.1.20&port=47821&fp={}&token=tok_en-1234567890abcd&name=L%C3%A9a%27s%20PC%20%26%20co",
                "ab".repeat(32)
            )
        );
    }

    #[test]
    fn the_relay_fields_follow_the_lan_ones_and_nothing_is_lost() {
        let base = pairing_link("192.168.1.20", 47821, &"ab".repeat(32), "tok_en-1234567890abcd", "PC");
        let relay = RelayLink {
            url: "wss://relay.example.workers.dev:8443",
            room: "AAAAAAAAAAAAAAAAAAAAAA",
            key: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
            access: "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC",
        };
        let link = pairing_link_with_relay("192.168.1.20", 47821, &"ab".repeat(32), "tok_en-1234567890abcd", "PC", &relay);
        assert!(link.starts_with(&base), "an older phone reads the same LAN part");
        assert_eq!(
            &link[base.len()..],
            "&relay=wss:%2F%2Frelay.example.workers.dev:8443&room=AAAAAAAAAAAAAAAAAAAAAA&key=BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB&access=CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC"
        );
    }

    #[test]
    fn the_longest_realistic_link_still_fits_what_the_phone_accepts_and_a_qr_code() {
        // 48 accented characters in the name (9 characters each once percent-encoded) and a long relay host.
        let name = "é".repeat(48);
        let host = format!("{}.{}.workers.dev", "a".repeat(63), "b".repeat(63));
        let relay = RelayLink {
            url: &format!("wss://{host}:8443"),
            room: &"A".repeat(22),
            key: &"B".repeat(43),
            access: &"C".repeat(43),
        };
        let link = pairing_link_with_relay("2001:db8:aaaa:bbbb:cccc:dddd:eeee:ffff", 47821, &"ab".repeat(32), &"t".repeat(128), &name, &relay);
        assert!(link.len() < 2048, "the phone refuses a link of 2,048 characters or more (PairingScan.MAX_LINK): {}", link.len());
        assert!(qr_svg(&link).is_some(), "and the QR code can hold it");
        // The ordinary case is far shorter, so the code stays easy to scan.
        let usual = pairing_link_with_relay("192.168.1.20", 47821, &"ab".repeat(32), &"t".repeat(32), "My PC", &RelayLink { url: "wss://coucou-link.me.workers.dev", room: &"A".repeat(22), key: &"B".repeat(43), access: &"C".repeat(43) });
        assert!(usual.len() < 450, "{}", usual.len());
    }

    #[test]
    fn the_qr_is_an_svg_of_the_link() {
        let svg = qr_svg(&pairing_link("192.168.1.20", 47821, &"ab".repeat(32), &"t".repeat(32), "PC")).unwrap();
        assert!(svg.starts_with("<?xml") || svg.contains("<svg"));
        assert!(!svg.contains("script"));
    }

    #[test]
    fn real_lan_ipv4_beats_warp_tailscale_and_link_local() {
        use std::net::Ipv4Addr;
        assert_eq!(lan_ipv4_priority(Ipv4Addr::new(127, 0, 0, 1)), None);
        assert_eq!(lan_ipv4_priority(Ipv4Addr::new(169, 254, 42, 194)), None);

        let wifi = lan_ipv4_priority(Ipv4Addr::new(192, 168, 1, 4)).unwrap();
        let corp = lan_ipv4_priority(Ipv4Addr::new(10, 0, 4, 22)).unwrap();
        let bridge = lan_ipv4_priority(Ipv4Addr::new(172, 22, 0, 1)).unwrap();
        let tailscale = lan_ipv4_priority(Ipv4Addr::new(100, 100, 10, 2)).unwrap();
        let warp = lan_ipv4_priority(Ipv4Addr::new(172, 16, 0, 2)).unwrap();

        assert!(wifi < corp);
        assert!(corp < bridge);
        assert!(bridge < tailscale);
        assert!(tailscale < warp);
    }
}
