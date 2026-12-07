// Live local weather & air quality via Open-Meteo (zero API key required).
// All external HTTP calls run in Rust with bounded reads (net::read_capped)
// so the webview's strict CSP stays untouched.

use std::time::Duration;

use reqwest::Url;
use serde::{Deserialize, Serialize};

use crate::net;

const WEATHER_TIMEOUT: Duration = Duration::from_secs(10);
const GEO_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_WEATHER_BODY: usize = 512 * 1024;
const MAX_CITY_QUERY_LEN: usize = 80;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WeatherLocation {
    pub name: String,
    pub admin1: Option<String>,
    #[serde(default)]
    pub admin2: Option<String>,
    #[serde(default)]
    pub admin3: Option<String>,
    pub country: Option<String>,
    #[serde(default)]
    pub feature_code: Option<String>,
    pub latitude: f64,
    pub longitude: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WeatherHourlyPoint {
    pub time: String,
    pub temp_c: f64,
    pub weather_code: i32,
    pub precip_prob: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WeatherDailyPoint {
    pub date: String,
    pub temp_max_c: f64,
    pub temp_min_c: f64,
    pub weather_code: i32,
    pub sunrise: Option<String>,
    pub sunset: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WeatherSnapshot {
    pub city: String,
    pub latitude: f64,
    pub longitude: f64,
    pub fetched_at: u64,
    pub temp_c: f64,
    pub feels_like_c: f64,
    pub humidity: i32,
    pub wind_kmh: f64,
    pub uv_index: f64,
    pub cloud_cover: i32,
    pub precipitation_mm: f64,
    pub is_day: bool,
    pub weather_code: i32,
    pub us_aqi: Option<i32>,
    pub pm25: Option<f64>,
    pub pm10: Option<f64>,
    pub hourly: Vec<WeatherHourlyPoint>,
    pub daily: Vec<WeatherDailyPoint>,
    #[serde(default)]
    pub source: Option<String>,
}

#[derive(Deserialize)]
struct ForecastResponse {
    current: ForecastCurrent,
    hourly: Option<ForecastHourly>,
    daily: Option<ForecastDaily>,
}

#[derive(Deserialize)]
struct ForecastCurrent {
    temperature_2m: f64,
    apparent_temperature: f64,
    relative_humidity_2m: i32,
    wind_speed_10m: f64,
    #[serde(default)]
    uv_index: Option<f64>,
    #[serde(default)]
    cloud_cover: i32,
    #[serde(default)]
    precipitation: f64,
    is_day: i32,
    weather_code: i32,
}

#[derive(Deserialize)]
struct ForecastHourly {
    time: Vec<String>,
    temperature_2m: Vec<f64>,
    weather_code: Vec<i32>,
    #[serde(default)]
    precipitation_probability: Vec<Option<i32>>,
}

#[derive(Deserialize)]
struct ForecastDaily {
    time: Vec<String>,
    temperature_2m_max: Vec<f64>,
    temperature_2m_min: Vec<f64>,
    weather_code: Vec<i32>,
    #[serde(default)]
    sunrise: Vec<String>,
    #[serde(default)]
    sunset: Vec<String>,
}

#[derive(Deserialize)]
struct AirQualityResponse {
    current: Option<AirQualityCurrent>,
}

#[derive(Deserialize)]
struct AirQualityCurrent {
    us_aqi: Option<i32>,
    pm2_5: Option<f64>,
    pm10: Option<f64>,
    #[serde(default)]
    uv_index: Option<f64>,
}

#[derive(Deserialize)]
struct BmkgResponse {
    data: Vec<BmkgDataGroup>,
}

#[derive(Deserialize)]
struct BmkgDataGroup {
    cuaca: Vec<Vec<BmkgCuacaItem>>,
}

#[derive(Deserialize)]
struct BmkgCuacaItem {
    #[serde(default)]
    local_datetime: String,
    #[serde(default)]
    t: f64,
    #[serde(default)]
    hu: i32,
    #[serde(default)]
    ws: f64,
    #[serde(default)]
    tcc: i32,
    #[serde(default)]
    tp: f64,
    #[serde(default)]
    weather: i32,
}

#[derive(Deserialize)]
struct SunDailyOnlyResponse {
    daily: Option<SunDailyOnly>,
}

#[derive(Deserialize)]
struct SunDailyOnly {
    #[serde(default)]
    sunrise: Vec<String>,
    #[serde(default)]
    sunset: Vec<String>,
}

struct BmkgStation {
    adm4: &'static str,
    name: &'static str,
    lat: f64,
    lon: f64,
}

const BMKG_STATIONS: &[BmkgStation] = &[
    BmkgStation { adm4: "32.04.08.2001", name: "bojongsoang", lat: -6.9803, lon: 107.6516 },
    BmkgStation { adm4: "32.73.05.1001", name: "bandung", lat: -6.9175, lon: 107.6191 },
    BmkgStation { adm4: "32.77.02.1001", name: "cimahi", lat: -6.8722, lon: 107.5425 },
    BmkgStation { adm4: "31.71.03.1001", name: "jakarta", lat: -6.1751, lon: 106.8650 },
    BmkgStation { adm4: "31.74.01.1001", name: "jakarta selatan", lat: -6.2615, lon: 106.8106 },
    BmkgStation { adm4: "31.73.01.1001", name: "jakarta barat", lat: -6.1683, lon: 106.7588 },
    BmkgStation { adm4: "31.75.01.1001", name: "jakarta timur", lat: -6.2250, lon: 106.9004 },
    BmkgStation { adm4: "31.72.01.1001", name: "jakarta utara", lat: -6.1384, lon: 106.8639 },
    BmkgStation { adm4: "32.71.03.1001", name: "bogor", lat: -6.5971, lon: 106.8060 },
    BmkgStation { adm4: "32.76.01.1001", name: "depok", lat: -6.4025, lon: 106.7942 },
    BmkgStation { adm4: "36.71.01.1001", name: "tangerang", lat: -6.1783, lon: 106.6319 },
    BmkgStation { adm4: "32.75.01.1001", name: "bekasi", lat: -6.2383, lon: 106.9756 },
    BmkgStation { adm4: "35.78.01.1001", name: "surabaya", lat: -7.2575, lon: 112.7521 },
    BmkgStation { adm4: "33.74.01.1001", name: "semarang", lat: -6.9667, lon: 110.4167 },
    BmkgStation { adm4: "34.71.01.1001", name: "yogyakarta", lat: -7.7956, lon: 110.3695 },
    BmkgStation { adm4: "33.72.01.1001", name: "surakarta", lat: -7.5755, lon: 110.8243 },
    BmkgStation { adm4: "35.73.01.1001", name: "malang", lat: -7.9666, lon: 112.6326 },
    BmkgStation { adm4: "51.71.01.1001", name: "denpasar", lat: -8.6705, lon: 115.2126 },
    BmkgStation { adm4: "12.71.01.1001", name: "medan", lat: 3.5952, lon: 98.6722 },
    BmkgStation { adm4: "16.71.01.1001", name: "palembang", lat: -2.9761, lon: 104.7754 },
    BmkgStation { adm4: "73.71.01.1001", name: "makassar", lat: -5.1477, lon: 119.4327 },
    BmkgStation { adm4: "64.71.01.1001", name: "balikpapan", lat: -1.2379, lon: 116.8529 },
    BmkgStation { adm4: "63.71.01.1001", name: "banjarmasin", lat: -3.3194, lon: 114.5908 },
    BmkgStation { adm4: "61.71.01.1001", name: "pontianak", lat: -0.0263, lon: 109.3425 },
    BmkgStation { adm4: "71.71.01.1001", name: "manado", lat: 1.4748, lon: 124.8421 },
    BmkgStation { adm4: "13.71.01.1001", name: "padang", lat: -0.9471, lon: 100.4172 },
    BmkgStation { adm4: "14.71.01.1001", name: "pekanbaru", lat: 0.5071, lon: 101.4478 },
    BmkgStation { adm4: "21.71.01.1001", name: "batam", lat: 1.0456, lon: 104.0305 },
    BmkgStation { adm4: "18.71.01.1001", name: "bandar lampung", lat: -5.4292, lon: 105.2610 },
    BmkgStation { adm4: "32.74.01.1001", name: "cirebon", lat: -6.7320, lon: 108.5523 },
    BmkgStation { adm4: "32.78.01.1001", name: "tasikmalaya", lat: -7.3274, lon: 108.2207 },
    BmkgStation { adm4: "32.72.01.1001", name: "sukabumi", lat: -6.9277, lon: 106.9300 },
    BmkgStation { adm4: "32.05.01.1001", name: "garut", lat: -7.2279, lon: 107.9087 },
    BmkgStation { adm4: "32.15.01.1001", name: "karawang", lat: -6.3227, lon: 107.3376 },
    BmkgStation { adm4: "32.14.01.1001", name: "purwakarta", lat: -6.5569, lon: 107.4433 },
    BmkgStation { adm4: "52.71.01.1001", name: "mataram", lat: -8.5833, lon: 116.1167 },
    BmkgStation { adm4: "91.71.01.1001", name: "jayapura", lat: -2.5916, lon: 140.6690 },
];

fn resolve_bmkg_adm4(lat: f64, lon: f64, city: &str) -> Option<&'static str> {
    // Only match inside Indonesia bounding box
    if !(-11.5..=6.5).contains(&lat) || !(94.5..=141.5).contains(&lon) {
        return None;
    }
    let q = city.trim().to_lowercase();
    if !q.is_empty() {
        for s in BMKG_STATIONS {
            if q == s.name || q.contains(s.name) {
                return Some(s.adm4);
            }
        }
    }
    // Nearest station within ~0.45 deg (~50km)
    let mut best: Option<(&'static str, f64)> = None;
    for s in BMKG_STATIONS {
        let d2 = (lat - s.lat).powi(2) + (lon - s.lon).powi(2);
        if d2 <= 0.45 * 0.45 && best.map_or(true, |(_, bd)| d2 < bd) {
            best = Some((s.adm4, d2));
        }
    }
    best.map(|(adm4, _)| adm4)
}

fn bmkg_code_to_wmo(code: i32) -> i32 {
    match code {
        0 => 0,
        1 | 2 => 2,
        3 | 4 => 3,
        5 | 10 | 45 => 45,
        60 => 51,
        61 => 61,
        63 => 65,
        80 => 80,
        95 | 97 => 95,
        other => other,
    }
}

fn bmkg_precip_prob(code: i32, tp: f64) -> i32 {
    if tp >= 2.0 {
        90
    } else if tp >= 0.5 {
        70
    } else if tp > 0.0 {
        50
    } else {
        match code {
            95 | 97 => 85,
            63 => 80,
            61 | 80 => 65,
            60 => 45,
            3 | 4 => 20,
            _ => 0,
        }
    }
}

fn estimate_feels_like_c(temp_c: f64, rh: i32, wind_kmh: f64) -> f64 {
    let rh_f = (rh as f64).clamp(0.0, 100.0);
    let e = (rh_f / 100.0) * 6.105 * (17.27 * temp_c / (237.7 + temp_c)).exp();
    let ws_ms = (wind_kmh / 3.6).max(0.0);
    let at = temp_c + 0.33 * e - 0.70 * ws_ms - 4.0;
    (at * 10.0).round() / 10.0
}

fn bmkg_local_to_iso_hour(local_dt: &str) -> String {
    // "2026-12-07 12:00:00" -> "2026-12-07T12:00"
    let trimmed = local_dt.trim();
    if trimmed.len() >= 16 {
        trimmed[..16].replace(' ', "T")
    } else {
        trimmed.replace(' ', "T")
    }
}

fn build_bmkg_snapshot(
    city: String,
    lat: f64,
    lon: f64,
    bmkg: BmkgResponse,
    air: Option<AirQualityResponse>,
    sun: Option<SunDailyOnlyResponse>,
) -> Option<WeatherSnapshot> {
    let items: Vec<&BmkgCuacaItem> = bmkg
        .data
        .first()?
        .cuaca
        .iter()
        .flat_map(|day| day.iter())
        .collect();
    let cur = *items.first()?;

    let now_unix = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);

    let cur_iso = bmkg_local_to_iso_hour(&cur.local_datetime);
    let cur_hour: i32 = cur_iso
        .split('T')
        .nth(1)
        .and_then(|t| t.split(':').next())
        .and_then(|h| h.parse().ok())
        .unwrap_or(12);
    let is_day = (6..18).contains(&cur_hour);

    let hourly: Vec<WeatherHourlyPoint> = items
        .iter()
        .take(24)
        .map(|it| WeatherHourlyPoint {
            time: bmkg_local_to_iso_hour(&it.local_datetime),
            temp_c: it.t,
            weather_code: bmkg_code_to_wmo(it.weather),
            precip_prob: bmkg_precip_prob(it.weather, it.tp),
        })
        .collect();

    let sun_daily = sun.and_then(|s| s.daily);
    let mut daily = Vec::new();
    for (idx, day_items) in bmkg.data[0].cuaca.iter().take(3).enumerate() {
        let Some(first) = day_items.first() else {
            continue;
        };
        let date = first.local_datetime.split(' ').next().unwrap_or("").to_string();
        let mut lo = f64::INFINITY;
        let mut hi = f64::NEG_INFINITY;
        let mut worst_code = 0;
        for it in day_items {
            if it.t < lo {
                lo = it.t;
            }
            if it.t > hi {
                hi = it.t;
            }
            let wmo = bmkg_code_to_wmo(it.weather);
            if wmo > worst_code {
                worst_code = wmo;
            }
        }
        let sunrise = sun_daily.as_ref().and_then(|s| s.sunrise.get(idx).cloned());
        let sunset = sun_daily.as_ref().and_then(|s| s.sunset.get(idx).cloned());
        daily.push(WeatherDailyPoint {
            date,
            temp_max_c: if hi.is_finite() { hi } else { cur.t },
            temp_min_c: if lo.is_finite() { lo } else { cur.t },
            weather_code: worst_code,
            sunrise,
            sunset,
        });
    }

    let air_cur = air.and_then(|a| a.current);
    Some(WeatherSnapshot {
        city,
        latitude: lat,
        longitude: lon,
        fetched_at: now_unix,
        temp_c: cur.t,
        feels_like_c: estimate_feels_like_c(cur.t, cur.hu, cur.ws),
        humidity: cur.hu,
        wind_kmh: cur.ws,
        uv_index: air_cur.as_ref().and_then(|c| c.uv_index).unwrap_or(0.0),
        cloud_cover: cur.tcc,
        precipitation_mm: cur.tp,
        is_day,
        weather_code: bmkg_code_to_wmo(cur.weather),
        us_aqi: air_cur.as_ref().and_then(|c| c.us_aqi),
        pm25: air_cur.as_ref().and_then(|c| c.pm2_5),
        pm10: air_cur.as_ref().and_then(|c| c.pm10),
        hourly,
        daily,
        source: Some("BMKG".to_string()),
    })
}

#[derive(Deserialize)]
struct GeocodingResponse {
    results: Option<Vec<GeocodingItem>>,
}

#[derive(Deserialize)]
struct GeocodingItem {
    name: String,
    admin1: Option<String>,
    admin2: Option<String>,
    admin3: Option<String>,
    country: Option<String>,
    feature_code: Option<String>,
    latitude: f64,
    longitude: f64,
}

#[derive(Deserialize)]
struct GeoIpResponse {
    city: Option<String>,
    country: Option<String>,
    latitude: Option<String>,
    longitude: Option<String>,
}

fn validate_coords(lat: f64, lon: f64) -> Result<(), String> {
    if !lat.is_finite() || !(-90.0..=90.0).contains(&lat) {
        return Err("Invalid latitude".to_string());
    }
    if !lon.is_finite() || !(-180.0..=180.0).contains(&lon) {
        return Err("Invalid longitude".to_string());
    }
    Ok(())
}

async fn get_json(url: Url, timeout: Duration) -> Result<Vec<u8>, String> {
    let client = net::client(&url, timeout)?;
    let resp = client
        .get(url)
        .header("User-Agent", concat!("Aira/", env!("CARGO_PKG_VERSION")))
        .send()
        .await
        .map_err(|e| format!("Network error: {e}"))?;

    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let body = net::read_capped(resp, net::MAX_ERROR_BODY).await.unwrap_or_default();
        let detail = net::error_detail(&body);
        return Err(if detail.is_empty() {
            format!("HTTP {status}")
        } else {
            format!("HTTP {status}: {detail}")
        });
    }
    net::read_capped(resp, MAX_WEATHER_BODY).await
}

fn build_snapshot(
    city: String,
    lat: f64,
    lon: f64,
    forecast: ForecastResponse,
    air: Option<AirQualityResponse>,
    source: &str,
) -> WeatherSnapshot {
    let now_unix = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);

    let mut hourly = Vec::new();
    if let Some(h) = forecast.hourly {
        let count = h.time.len().min(h.temperature_2m.len()).min(h.weather_code.len()).min(48);
        for i in 0..count {
            let prob = h.precipitation_probability.get(i).copied().flatten().unwrap_or(0);
            hourly.push(WeatherHourlyPoint {
                time: h.time[i].clone(),
                temp_c: h.temperature_2m[i],
                weather_code: h.weather_code[i],
                precip_prob: prob,
            });
        }
    }

    let mut daily = Vec::new();
    if let Some(d) = forecast.daily {
        let count = d
            .time
            .len()
            .min(d.temperature_2m_max.len())
            .min(d.temperature_2m_min.len())
            .min(d.weather_code.len())
            .min(3);
        for i in 0..count {
            daily.push(WeatherDailyPoint {
                date: d.time[i].clone(),
                temp_max_c: d.temperature_2m_max[i],
                temp_min_c: d.temperature_2m_min[i],
                weather_code: d.weather_code[i],
                sunrise: d.sunrise.get(i).cloned(),
                sunset: d.sunset.get(i).cloned(),
            });
        }
    }

    let air_cur = air.and_then(|a| a.current);

    WeatherSnapshot {
        city,
        latitude: lat,
        longitude: lon,
        fetched_at: now_unix,
        temp_c: forecast.current.temperature_2m,
        feels_like_c: forecast.current.apparent_temperature,
        humidity: forecast.current.relative_humidity_2m,
        wind_kmh: forecast.current.wind_speed_10m,
        uv_index: forecast
            .current
            .uv_index
            .or_else(|| air_cur.as_ref().and_then(|c| c.uv_index))
            .unwrap_or(0.0),
        cloud_cover: forecast.current.cloud_cover,
        precipitation_mm: forecast.current.precipitation,
        is_day: forecast.current.is_day != 0,
        weather_code: forecast.current.weather_code,
        us_aqi: air_cur.as_ref().and_then(|c| c.us_aqi),
        pm25: air_cur.as_ref().and_then(|c| c.pm2_5),
        pm10: air_cur.as_ref().and_then(|c| c.pm10),
        hourly,
        daily,
        source: Some(source.to_string()),
    }
}

#[tauri::command]
pub async fn fetch_weather(
    lat: f64,
    lon: f64,
    city: String,
    provider: Option<String>,
) -> Result<WeatherSnapshot, String> {
    validate_coords(lat, lon)?;
    let city_clean = city.trim();
    let city_name = if city_clean.is_empty() {
        format!("{lat:.2}, {lon:.2}")
    } else {
        city_clean.chars().take(64).collect()
    };

    let lat_s = format!("{lat:.4}");
    let lon_s = format!("{lon:.4}");
    let mode = provider.as_deref().unwrap_or("auto").trim().to_lowercase();

    let air_url = Url::parse_with_params(
        "https://air-quality-api.open-meteo.com/v1/air-quality",
        &[
            ("latitude", lat_s.as_str()),
            ("longitude", lon_s.as_str()),
            ("current", "us_aqi,pm2_5,pm10,uv_index"),
            ("timezone", "auto"),
        ],
    )
    .map_err(|e| e.to_string())?;

    // Try official BMKG first when provider is "auto" or "bmkg" and location is in Indonesia
    if mode == "bmkg" || mode == "auto" {
        if let Some(adm4) = resolve_bmkg_adm4(lat, lon, &city_name) {
            if let (Ok(bmkg_url), Ok(sun_url)) = (
                Url::parse_with_params(
                    "https://api.bmkg.go.id/publik/prakiraan-cuaca",
                    &[("adm4", adm4)],
                ),
                Url::parse_with_params(
                    "https://api.open-meteo.com/v1/forecast",
                    &[
                        ("latitude", lat_s.as_str()),
                        ("longitude", lon_s.as_str()),
                        ("daily", "sunrise,sunset"),
                        ("timezone", "auto"),
                        ("forecast_days", "3"),
                    ],
                ),
            ) {
                let (bmkg_res, air_res, sun_res) = tokio::join!(
                    get_json(bmkg_url, WEATHER_TIMEOUT),
                    get_json(air_url.clone(), WEATHER_TIMEOUT),
                    get_json(sun_url, WEATHER_TIMEOUT),
                );
                if let Ok(bmkg_bytes) = bmkg_res {
                    if let Ok(bmkg) = serde_json::from_slice::<BmkgResponse>(&bmkg_bytes) {
                        let air = air_res
                            .ok()
                            .and_then(|b| serde_json::from_slice::<AirQualityResponse>(&b).ok());
                        let sun = sun_res
                            .ok()
                            .and_then(|b| serde_json::from_slice::<SunDailyOnlyResponse>(&b).ok());
                        if let Some(snap) =
                            build_bmkg_snapshot(city_name.clone(), lat, lon, bmkg, air, sun)
                        {
                            return Ok(snap);
                        }
                    }
                }
            }
        }
    }

    // High-resolution ECMWF IFS 0.25° via Open-Meteo (default global + fallback)
    let forecast_url = Url::parse_with_params(
        "https://api.open-meteo.com/v1/forecast",
        &[
            ("latitude", lat_s.as_str()),
            ("longitude", lon_s.as_str()),
            (
                "current",
                "temperature_2m,relative_humidity_2m,apparent_temperature,is_day,weather_code,wind_speed_10m,uv_index,cloud_cover,precipitation",
            ),
            ("hourly", "temperature_2m,weather_code,precipitation_probability"),
            ("daily", "temperature_2m_max,temperature_2m_min,weather_code,sunrise,sunset"),
            ("timezone", "auto"),
            ("forecast_days", "3"),
            ("models", "ecmwf_ifs025"),
        ],
    )
    .map_err(|e| e.to_string())?;

    let (forecast_res, air_res) = tokio::join!(
        get_json(forecast_url, WEATHER_TIMEOUT),
        get_json(air_url, WEATHER_TIMEOUT),
    );

    let forecast_bytes = forecast_res?;
    let forecast: ForecastResponse = serde_json::from_slice(&forecast_bytes)
        .map_err(|e| format!("Invalid weather data: {e}"))?;

    let air = air_res
        .ok()
        .and_then(|bytes| serde_json::from_slice::<AirQualityResponse>(&bytes).ok());

    Ok(build_snapshot(city_name, lat, lon, forecast, air, "ECMWF"))
}

#[tauri::command]
pub async fn search_weather_city(query: String) -> Result<Vec<WeatherLocation>, String> {
    let q: String = query.trim().chars().take(MAX_CITY_QUERY_LEN).collect();
    if q.len() < 2 {
        return Ok(Vec::new());
    }

    let url = Url::parse_with_params(
        "https://geocoding-api.open-meteo.com/v1/search",
        &[
            ("name", q.as_str()),
            ("count", "5"),
            ("language", "en"),
            ("format", "json"),
        ],
    )
    .map_err(|e| e.to_string())?;

    let bytes = get_json(url, WEATHER_TIMEOUT).await?;
    let resp: GeocodingResponse =
        serde_json::from_slice(&bytes).map_err(|e| format!("Invalid geocoding data: {e}"))?;

    Ok(resp
        .results
        .unwrap_or_default()
        .into_iter()
        .map(|item| WeatherLocation {
            name: item.name,
            admin1: item.admin1,
            admin2: item.admin2,
            admin3: item.admin3,
            country: item.country,
            feature_code: item.feature_code,
            latitude: item.latitude,
            longitude: item.longitude,
        })
        .collect())
}

#[tauri::command]
pub async fn detect_weather_location() -> Option<WeatherLocation> {
    let url = Url::parse("https://get.geojs.io/v1/ip/geo.json").ok()?;
    let bytes = get_json(url, GEO_TIMEOUT).await.ok()?;
    let geo: GeoIpResponse = serde_json::from_slice(&bytes).ok()?;
    let lat: f64 = geo.latitude?.parse().ok()?;
    let lon: f64 = geo.longitude?.parse().ok()?;
    validate_coords(lat, lon).ok()?;
    let name = geo.city.filter(|c| !c.trim().is_empty())?;
    Some(WeatherLocation {
        name,
        admin1: None,
        admin2: None,
        admin3: None,
        country: geo.country,
        feature_code: None,
        latitude: lat,
        longitude: lon,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_invalid_coordinates() {
        assert!(validate_coords(95.0, 106.0).is_err());
        assert!(validate_coords(-91.0, 0.0).is_err());
        assert!(validate_coords(0.0, 181.0).is_err());
        assert!(validate_coords(f64::NAN, 106.0).is_err());
        assert!(validate_coords(-6.2088, 106.8456).is_ok());
    }

    #[test]
    fn builds_snapshot_from_sample_json() {
        let forecast_json = br#"{
            "current": {
                "temperature_2m": 30.4,
                "apparent_temperature": 34.1,
                "relative_humidity_2m": 72,
                "wind_speed_10m": 11.2,
                "uv_index": 6.5,
                "cloud_cover": 42,
                "precipitation": 0.0,
                "is_day": 1,
                "weather_code": 2
            },
            "hourly": {
                "time": ["2026-11-18T18:00", "2026-11-18T19:00"],
                "temperature_2m": [29.8, 28.4],
                "weather_code": [2, 3],
                "precipitation_probability": [20, 45]
            },
            "daily": {
                "time": ["2026-11-18"],
                "temperature_2m_max": [32.0],
                "temperature_2m_min": [24.5],
                "weather_code": [2],
                "sunrise": ["2026-11-18T05:25"],
                "sunset": ["2026-11-18T17:48"]
            }
        }"#;
        let air_json = br#"{"current":{"us_aqi":68,"pm2_5":20.1,"pm10":31.5}}"#;

        let f: ForecastResponse = serde_json::from_slice(forecast_json).unwrap();
        let a: AirQualityResponse = serde_json::from_slice(air_json).unwrap();
        let snap = build_snapshot("Jakarta".into(), -6.2088, 106.8456, f, Some(a), "ECMWF");

        assert_eq!(snap.city, "Jakarta");
        assert_eq!(snap.temp_c, 30.4);
        assert!(snap.is_day);
        assert_eq!(snap.us_aqi, Some(68));
        assert_eq!(snap.hourly.len(), 2);
        assert_eq!(snap.hourly[1].precip_prob, 45);
        assert_eq!(snap.daily.len(), 1);
        assert_eq!(snap.source.as_deref(), Some("ECMWF"));
    }

    #[test]
    fn resolves_bmkg_stations_and_maps_codes() {
        assert_eq!(resolve_bmkg_adm4(-6.9733, 107.6303, "Bojongsoang"), Some("32.04.08.2001"));
        assert_eq!(resolve_bmkg_adm4(-6.2088, 106.8456, "Jakarta"), Some("31.71.03.1001"));
        assert_eq!(resolve_bmkg_adm4(35.6762, 139.6503, "Tokyo"), None);
        assert_eq!(bmkg_code_to_wmo(61), 61);
        assert_eq!(bmkg_code_to_wmo(95), 95);
        assert_eq!(bmkg_code_to_wmo(3), 3);
    }
}
