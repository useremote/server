//! Dates, durations and sizes, worded as the web window's `Intl` formats wrote them in English.

/// Seconds since 1970 for an ISO 8601 time such as `2026-12-18T11:24:00.000Z` or one with a `+01:00` offset.
pub fn parse_iso(iso: &str) -> Option<f64> {
    let b = iso.as_bytes();
    let num = |a: usize, n: usize| -> Option<i64> { iso.get(a..a + n)?.parse().ok() };
    let (y, mo, d) = (num(0, 4)?, num(5, 2)?, num(8, 2)?);
    if b.get(4) != Some(&b'-') || b.get(7) != Some(&b'-') {
        return None;
    }
    let (h, mi, s) = if b.len() >= 19 { (num(11, 2)?, num(14, 2)?, num(17, 2)?) } else { (0, 0, 0) };
    let mut frac = 0.0;
    let mut i = 19;
    if b.get(i) == Some(&b'.') {
        let start = i;
        i += 1;
        while b.get(i).is_some_and(u8::is_ascii_digit) {
            i += 1;
        }
        frac = iso[start..i].parse::<f64>().unwrap_or(0.0);
    }
    let offset = match b.get(i) {
        Some(b'+') | Some(b'-') => {
            let sign = if b[i] == b'-' { -1 } else { 1 };
            sign * (num(i + 1, 2)? * 3600 + num(i + 4, 2).unwrap_or(0) * 60)
        }
        _ => 0,
    };
    Some((days_from_civil(y, mo, d) * 86400 + h * 3600 + mi * 60 + s - offset) as f64 + frac)
}

/// Days since 1970-01-01 (Howard Hinnant's algorithm).
pub fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Year, month (1-12) and day for days since 1970.
pub fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (yoe + era * 400 + i64::from(m <= 2), m, d)
}

const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS: [&str; 7] = ["Thursday", "Friday", "Saturday", "Sunday", "Monday", "Tuesday", "Wednesday"];

/// A wall-clock time in this computer's zone: `local` is seconds since 1970 with the zone's offset added.
fn split(local: f64) -> (i64, u32, u32, u32) {
    let secs = local.floor() as i64;
    let days = secs.div_euclid(86400);
    let rest = secs.rem_euclid(86400);
    (days, (rest / 3600) as u32, ((rest % 3600) / 60) as u32, (rest % 60) as u32)
}

/// "11:24 AM": hour numeric, minute two digits.
pub fn hour_minute(h: u32, m: u32) -> String {
    let (h12, ampm) = match h {
        0 => (12, "AM"),
        1..=11 => (h, "AM"),
        12 => (12, "PM"),
        _ => (h - 12, "PM"),
    };
    format!("{h12}:{m:02} {ampm}")
}

pub fn time(local: f64) -> String {
    let (_, h, m, _) = split(local);
    hour_minute(h, m)
}

/// "18:16:00": a 24-hour clock with seconds.
pub fn clock(local: f64) -> String {
    let (_, h, m, s) = split(local);
    format!("{h:02}:{m:02}:{s:02}")
}

/// "Today at 11:24 AM", "Yesterday at ...", or "Wednesday, Dec 16 at 6:24 PM".
pub fn day(local: f64, local_now: f64) -> String {
    let (d, h, m, _) = split(local);
    let (today, ..) = split(local_now);
    let name = match d - today {
        0 => "Today".to_string(),
        -1 => "Yesterday".to_string(),
        _ => {
            let (_, mo, dd) = civil_from_days(d);
            format!("{}, {} {dd}", WEEKDAYS[d.rem_euclid(7) as usize], MONTHS[(mo - 1) as usize])
        }
    };
    format!("{name} at {}", hour_minute(h, m))
}

/// A file's name for a sentence: a long one without its middle, as the end says more than that.
pub fn short(name: &str) -> String {
    let letters: Vec<char> = name.chars().collect();
    if letters.len() <= 44 {
        return name.into();
    }
    letters[..24].iter().chain(&['\u{2026}']).chain(&letters[letters.len() - 19..]).collect()
}

/// "today at ..." inside a sentence; other days keep their capital.
pub fn lower_first(s: &str) -> String {
    if s.starts_with("Today") || s.starts_with("Yesterday") {
        let mut c = s.chars();
        c.next().map(|f| f.to_lowercase().chain(c).collect()).unwrap_or_default()
    } else {
        s.to_string()
    }
}

pub fn duration(seconds: f64) -> String {
    let mut s = seconds.max(0.0).floor() as u64;
    let d = s / 86400;
    s -= d * 86400;
    let h = s / 3600;
    s -= h * 3600;
    let m = s / 60;
    s -= m * 60;
    if d > 0 {
        format!("{d}d {h}h {m}m")
    } else if h > 0 {
        format!("{h}h {m}m")
    } else if m > 0 {
        format!("{m}m {s}s")
    } else {
        format!("{s}s")
    }
}

pub fn size(n: f64) -> String {
    const MB: f64 = 1024.0 * 1024.0;
    const GB: f64 = MB * 1024.0;
    if n >= GB {
        format!("{:.1} GB", n / GB)
    } else if n >= MB {
        format!("{:.1} MB", n / MB)
    } else {
        format!("{} KB", (n / 1024.0).ceil().max(1.0))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates_read_and_word_like_the_web_window() {
        let t = parse_iso("2026-12-18T11:24:00.000Z").unwrap();
        assert_eq!(t, days_from_civil(2026, 12, 18) as f64 * 86400.0 + 11.0 * 3600.0 + 24.0 * 60.0);
        assert_eq!(parse_iso("2026-12-18T12:24:00+01:00"), Some(t));
        assert_eq!(civil_from_days(days_from_civil(2026, 12, 16)), (2026, 12, 16));
        let now = t + 7.0 * 3600.0;
        assert_eq!(day(t, now), "Today at 11:24 AM");
        assert_eq!(day(t - 86400.0, now), "Yesterday at 11:24 AM");
        assert_eq!(day(t - 2.0 * 86400.0 + 7.0 * 3600.0, now), "Wednesday, Dec 16 at 6:24 PM");
        assert_eq!(lower_first("Today at 3:00 AM"), "today at 3:00 AM");
        assert_eq!(clock(t + 7.0), "11:24:07");
        assert_eq!(duration(2.0 * 86400.0 + 14.0 * 3600.0 + 7.0 * 60.0), "2d 14h 7m");
        assert_eq!(duration(65.0), "1m 5s");
        assert_eq!(size(1_245_184.0), "1.2 MB");
        assert_eq!(size(10.0), "1 KB");
        assert_eq!(hour_minute(0, 5), "12:05 AM");
    }
}
