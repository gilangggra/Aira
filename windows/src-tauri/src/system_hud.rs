// System HUD & live hardware privacy monitor:
// - Master audio volume & mute changes -> emits `system-hud` ({ kind: "volume", level, muted })
// - Battery plug/unplug & low-battery threshold -> emits `system-hud` ({ kind: "battery", percent, charging, low })
// - Live microphone & camera usage (Windows CapabilityAccessManager) -> emits `system-privacy` ({ mic, camera })

use serde::Serialize;
use tauri::AppHandle;
#[cfg(windows)]
use tauri::Emitter;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SystemHudEvent {
    Volume { level: u8, muted: bool },
    Battery { percent: u8, charging: bool, low: bool },
}

#[cfg(windows)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemPrivacyState {
    pub mic: bool,
    pub camera: bool,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemHudSnapshot {
    pub volume: Option<u8>,
    pub muted: bool,
    pub battery_percent: Option<u8>,
    pub charging: bool,
    pub mic: bool,
    pub camera: bool,
}

pub const LOW_BATTERY_THRESHOLD: u8 = 20;

/// Returns a volume HUD event only when the user actually changed volume or mute after startup.
pub fn detect_volume_event(
    prev: Option<(u8, bool)>,
    curr: Option<(u8, bool)>,
) -> Option<SystemHudEvent> {
    let (prev, curr) = (prev?, curr?);
    if prev != curr {
        Some(SystemHudEvent::Volume {
            level: curr.0,
            muted: curr.1,
        })
    } else {
        None
    }
}

/// Returns a battery HUD event on charger plug/unplug or when crossing into low battery.
pub fn detect_battery_event(
    prev: Option<(u8, bool)>,
    curr: Option<(u8, bool)>,
    low_notified: &mut bool,
) -> Option<SystemHudEvent> {
    let (prev, (pct, charging)) = (prev?, curr?);
    if charging || pct > LOW_BATTERY_THRESHOLD + 2 {
        *low_notified = false;
    }
    // Charger plugged in or unplugged.
    if prev.1 != charging {
        return Some(SystemHudEvent::Battery {
            percent: pct,
            charging,
            low: !charging && pct <= LOW_BATTERY_THRESHOLD,
        });
    }
    // Crossed into low battery while unplugged (fire once per discharge cycle).
    if !charging && pct <= LOW_BATTERY_THRESHOLD && !*low_notified {
        *low_notified = true;
        return Some(SystemHudEvent::Battery {
            percent: pct,
            charging: false,
            low: true,
        });
    }
    None
}

#[tauri::command]
pub fn system_hud_snapshot() -> SystemHudSnapshot {
    #[cfg(windows)]
    {
        win::snapshot()
    }
    #[cfg(not(windows))]
    {
        SystemHudSnapshot::default()
    }
}

pub fn setup(app: &AppHandle) {
    #[cfg(windows)]
    {
        win::spawn(app.clone());
    }
    #[cfg(not(windows))]
    {
        let _ = app;
    }
}

#[cfg(windows)]
mod win {
    use super::*;
    use std::time::Duration;
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume;
    use windows::Win32::Media::Audio::{eConsole, eRender, IMMDeviceEnumerator, MMDeviceEnumerator};
    use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_ALL, COINIT_MULTITHREADED};
    use windows::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};
    use windows::Win32::System::Registry::{
        RegCloseKey, RegEnumKeyExW, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER,
        KEY_READ, REG_QWORD, REG_VALUE_TYPE,
    };

    fn to_wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn read_master_volume() -> Option<(u8, bool)> {
        unsafe {
            let enumerator: IMMDeviceEnumerator =
                CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).ok()?;
            let device = enumerator.GetDefaultAudioEndpoint(eRender, eConsole).ok()?;
            let endpoint: IAudioEndpointVolume = device.Activate(CLSCTX_ALL, None).ok()?;
            let scalar = endpoint.GetMasterVolumeLevelScalar().ok()?;
            let muted = endpoint.GetMute().ok()?.as_bool();
            let level = (scalar.clamp(0.0, 1.0) * 100.0).round() as u8;
            Some((level, muted))
        }
    }

    fn read_battery_status() -> Option<(u8, bool)> {
        unsafe {
            let mut status = SYSTEM_POWER_STATUS::default();
            if GetSystemPowerStatus(&mut status).is_err() {
                return None;
            }
            // Bit 7 (128) = No system battery; 255 = unknown.
            if (status.BatteryFlag & 128) != 0 || status.BatteryLifePercent > 100 {
                return None;
            }
            let charging = status.ACLineStatus == 1;
            Some((status.BatteryLifePercent, charging))
        }
    }

    fn query_qword(key: HKEY, name: &str) -> Option<u64> {
        unsafe {
            let wname = to_wide(name);
            let mut kind = REG_VALUE_TYPE(0);
            let mut val: u64 = 0;
            let mut size = std::mem::size_of::<u64>() as u32;
            let err = RegQueryValueExW(
                key,
                PCWSTR(wname.as_ptr()),
                None,
                Some(&mut kind),
                Some((&mut val as *mut u64).cast::<u8>()),
                Some(&mut size),
            );
            if err.is_ok() && kind == REG_QWORD {
                Some(val)
            } else {
                None
            }
        }
    }

    fn has_active_consent_entry(root_path: &str, depth: u8) -> bool {
        if depth > 2 {
            return false;
        }
        unsafe {
            let wpath = to_wide(root_path);
            let mut hkey = HKEY::default();
            if RegOpenKeyExW(
                HKEY_CURRENT_USER,
                PCWSTR(wpath.as_ptr()),
                Some(0),
                KEY_READ,
                &mut hkey,
            )
            .is_err()
            {
                return false;
            }

            let mut active = false;
            if let (Some(start), Some(stop)) = (
                query_qword(hkey, "LastUsedTimeStart"),
                query_qword(hkey, "LastUsedTimeStop"),
            ) {
                if start > 0 && stop == 0 {
                    active = true;
                }
            }

            if !active && depth < 2 {
                let mut idx = 0u32;
                let mut buf = [0u16; 260];
                loop {
                    let mut len = buf.len() as u32;
                    let res = RegEnumKeyExW(
                        hkey,
                        idx,
                        Some(PWSTR(buf.as_mut_ptr())),
                        &mut len,
                        None,
                        None,
                        None,
                        None,
                    );
                    if res.is_err() {
                        break;
                    }
                    idx += 1;
                    let sub = String::from_utf16_lossy(&buf[..len as usize]);
                    let child = format!("{root_path}\\{sub}");
                    if has_active_consent_entry(&child, depth + 1) {
                        active = true;
                        break;
                    }
                }
            }

            let _ = RegCloseKey(hkey);
            active
        }
    }

    fn read_privacy_state() -> SystemPrivacyState {
        const BASE: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore";
        SystemPrivacyState {
            mic: has_active_consent_entry(&format!(r"{BASE}\microphone"), 0),
            camera: has_active_consent_entry(&format!(r"{BASE}\webcam"), 0),
        }
    }

    pub fn snapshot() -> SystemHudSnapshot {
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        }
        let vol = read_master_volume();
        let bat = read_battery_status();
        let priv_state = read_privacy_state();
        SystemHudSnapshot {
            volume: vol.map(|v| v.0),
            muted: vol.map(|v| v.1).unwrap_or(false),
            battery_percent: bat.map(|b| b.0),
            charging: bat.map(|b| b.1).unwrap_or(false),
            mic: priv_state.mic,
            camera: priv_state.camera,
        }
    }

    pub fn spawn(app: AppHandle) {
        std::thread::Builder::new()
            .name("system-hud".into())
            .spawn(move || {
                unsafe {
                    let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
                }
                let mut prev_vol = read_master_volume();
                let mut prev_bat = read_battery_status();
                let mut prev_priv = read_privacy_state();
                let mut low_notified = prev_bat
                    .map(|(p, c)| !c && p <= LOW_BATTERY_THRESHOLD)
                    .unwrap_or(false);

                let _ = app.emit("system-privacy", prev_priv);

                let mut tick = 0u32;
                loop {
                    std::thread::sleep(Duration::from_millis(160));
                    tick = tick.wrapping_add(1);

                    let curr_vol = read_master_volume();
                    if let Some(ev) = detect_volume_event(prev_vol, curr_vol) {
                        let _ = app.emit("system-hud", ev);
                    }
                    if curr_vol.is_some() {
                        prev_vol = curr_vol;
                    }

                    if tick % 10 == 0 {
                        let curr_bat = read_battery_status();
                        if let Some(ev) = detect_battery_event(prev_bat, curr_bat, &mut low_notified)
                        {
                            let _ = app.emit("system-hud", ev);
                        }
                        if curr_bat.is_some() {
                            prev_bat = curr_bat;
                        }

                        let curr_priv = read_privacy_state();
                        if curr_priv != prev_priv {
                            prev_priv = curr_priv;
                            let _ = app.emit("system-privacy", curr_priv);
                        }
                    }
                }
            })
            .ok();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn volume_event_fires_only_on_change() {
        assert_eq!(detect_volume_event(None, Some((50, false))), None);
        assert_eq!(detect_volume_event(Some((50, false)), Some((50, false))), None);
        assert_eq!(
            detect_volume_event(Some((50, false)), Some((56, false))),
            Some(SystemHudEvent::Volume {
                level: 56,
                muted: false
            })
        );
        assert_eq!(
            detect_volume_event(Some((56, false)), Some((56, true))),
            Some(SystemHudEvent::Volume {
                level: 56,
                muted: true
            })
        );
    }

    #[test]
    fn battery_event_fires_on_plug_unplug_and_low_once() {
        let mut low_notified = false;
        // Plug in
        assert_eq!(
            detect_battery_event(Some((75, false)), Some((75, true)), &mut low_notified),
            Some(SystemHudEvent::Battery {
                percent: 75,
                charging: true,
                low: false
            })
        );
        // Steady charging -> silent
        assert_eq!(
            detect_battery_event(Some((75, true)), Some((76, true)), &mut low_notified),
            None
        );
        // Unplug
        assert_eq!(
            detect_battery_event(Some((76, true)), Some((76, false)), &mut low_notified),
            Some(SystemHudEvent::Battery {
                percent: 76,
                charging: false,
                low: false
            })
        );
        // Drop to 20% -> low alert once
        assert_eq!(
            detect_battery_event(Some((21, false)), Some((20, false)), &mut low_notified),
            Some(SystemHudEvent::Battery {
                percent: 20,
                charging: false,
                low: true
            })
        );
        assert!(low_notified);
        // Still 19% -> do not spam
        assert_eq!(
            detect_battery_event(Some((20, false)), Some((19, false)), &mut low_notified),
            None
        );
    }
}
