use crate::types::BackupSettings;

#[derive(PartialEq, Eq)]
pub struct Draft {
    pub choice: &'static str,
    pub every: String,
    pub unit: &'static str,
    pub time: String,
    pub interval_error: &'static str,
    pub time_error: &'static str,
}

impl Default for Draft {
    fn default() -> Self {
        Self {
            choice: "day",
            every: "1".into(),
            unit: "days",
            time: crate::fmt::hour_minute(3, 0),
            interval_error: "",
            time_error: "",
        }
    }
}

impl From<&BackupSettings> for Draft {
    fn from(settings: &BackupSettings) -> Self {
        let every = settings.every.unwrap_or(1);
        let unit = match settings.unit.as_deref() {
            Some("hours") => "hours",
            Some("weeks") => "weeks",
            _ => "days",
        };
        let choice = match (every, unit) {
            (6, "hours") => "six",
            (1, "days") => "day",
            (1, "weeks") => "week",
            _ => "custom",
        };
        Self {
            choice,
            every: every.to_string(),
            unit,
            time: crate::fmt::hour_minute(settings.hour as u32, settings.minute as u32),
            ..Self::default()
        }
    }
}

impl Draft {
    pub fn preset(&mut self, choice: &'static str) {
        self.choice = choice;
        self.interval_error = "";
        self.time_error = "";
        let (every, unit) = match choice {
            "six" => ("6", "hours"),
            "day" => ("1", "days"),
            "week" => ("1", "weeks"),
            _ => return,
        };
        self.every = every.into();
        self.unit = unit;
    }

    pub fn settings(&mut self) -> Option<Vec<(&'static str, String)>> {
        self.interval_error = "";
        self.time_error = "";
        let Some(every) = self.every.trim().parse::<u32>().ok().filter(|n| (1..=365).contains(n)) else {
            self.interval_error = "Enter a whole number from 1 to 365.";
            return None;
        };
        let mut pairs = vec![("backups.every", every.to_string()), ("backups.unit", self.unit.into())];
        if self.unit != "hours" {
            let Some((hour, minute)) = parse_time(&self.time) else {
                self.time_error = "Enter a time such as 3:00 AM or 15:00.";
                return None;
            };
            pairs.push(("backups.hour", hour.to_string()));
            pairs.push(("backups.minute", minute.to_string()));
        }
        Some(pairs)
    }
}

/// "3:00 AM", "3 pm" or a 24-hour "15:00".
fn parse_time(value: &str) -> Option<(u8, u8)> {
    let value = value.trim().to_ascii_uppercase();
    let (clock, half) = match value.strip_suffix("AM").map(|c| (c, 0)).or_else(|| value.strip_suffix("PM").map(|c| (c, 12))) {
        Some((clock, half)) => (clock.trim_end(), Some(half)),
        None => (value.as_str(), None),
    };
    let (hour, minute) = match clock.split_once(':') {
        Some(parts) => parts,
        None => (clock, half.map(|_| "00")?),
    };
    if !(1..=2).contains(&hour.len()) || minute.len() != 2 || !hour.bytes().chain(minute.bytes()).all(|c| c.is_ascii_digit()) {
        return None;
    }
    let (hour, minute): (u8, u8) = (hour.parse().ok()?, minute.parse().ok()?);
    let hour = match half {
        Some(half) if (1..=12).contains(&hour) => hour % 12 + half,
        Some(_) => return None,
        None => hour,
    };
    (hour < 24 && minute < 60).then_some((hour, minute))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_time_is_read_with_am_and_pm_or_as_24_hours() {
        for (typed, time) in [("3:00 AM", (3, 0)), ("12:05 am", (0, 5)), ("12:30 PM", (12, 30)), ("3pm", (15, 0)), ("15:45", (15, 45)), ("03:00", (3, 0)), ("0:00", (0, 0))] {
            assert_eq!(parse_time(typed), Some(time), "{typed}");
        }
        for typed in ["", "3", "13:00 PM", "0:10 AM", "24:00", "3:60", "3:0", "AM", "noon", "+3:00"] {
            assert_eq!(parse_time(typed), None, "{typed}");
        }
        // What the field shows is read back as the same time.
        for hour in 0..24 {
            assert_eq!(parse_time(&crate::fmt::hour_minute(hour, 7)), Some((hour as u8, 7)));
        }
    }
}
