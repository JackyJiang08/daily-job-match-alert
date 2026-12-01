// The nightly run's default local time. The installed LaunchAgent (scripts/install-launchd.sh [hour] [minute])
// is the source of truth: the dispatcher reads its hour and minute from the plist's environment and the hub
// reads them from the plist itself. Without a plist, config.schedule { hour, minute } (written by npm run
// setup, 2026-12-01) names the time the install command should use; without either, this default applies.
export const DEFAULT_SCHEDULE = Object.freeze({ hour: 18, minute: 0 });

// "18:00"
export function scheduleClock({ hour, minute } = DEFAULT_SCHEDULE) {
  return `${String(Number(hour)).padStart(2, '0')}:${String(Number(minute)).padStart(2, '0')}`;
}

// config.schedule when it is a valid { hour, minute }; null otherwise (a config without the key).
export function configuredSchedule(config = {}) {
  const value = config?.schedule;
  if (!value || typeof value !== 'object') return null;
  const hour = Number(value.hour);
  const minute = Number(value.minute ?? 0);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) return null;
  return { hour, minute };
}

// The time a LaunchAgent install should use: config.schedule, else the default.
export function plannedSchedule(config = {}) {
  return configuredSchedule(config) || { ...DEFAULT_SCHEDULE };
}

// "zsh scripts/install-launchd.sh 18 0"
export function installCommand({ hour, minute } = DEFAULT_SCHEDULE) {
  return `zsh scripts/install-launchd.sh ${Number(hour)} ${Number(minute)}`;
}

// launchd fires on this Mac's clock; config.timeZone only sets how the hub and the reports show times.
export function timeZoneNote(machineZone, configuredZone) {
  return `The nightly run follows this Mac's clock (${machineZone}); times in the hub are shown in ${configuredZone}.`;
}

// Two names for the same zone (America/Chicago and US/Central) count as the same: same offsets in January
// and July.
export function timeZoneMatches(a, b) {
  if (a === b) return true;
  try {
    const offset = (zone, month) => new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longOffset' }).formatToParts(new Date(Date.UTC(2026, month, 15, 12))).find(part => part.type === 'timeZoneName')?.value;
    return [0, 6].every(month => offset(a, month) === offset(b, month));
  } catch {
    return false;
  }
}
