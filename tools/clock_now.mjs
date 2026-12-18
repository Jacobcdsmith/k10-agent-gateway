import { simulatedNow, isExperimentActive } from "../lib/experiment.mjs";

const HOME_TIME_ZONE = "America/New_York";

function zonedIso(date, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
    timeZoneName: "longOffset",
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value ?? "";
  const offsetRaw = get("timeZoneName").replace("GMT", "") || "+00:00";
  return (
    `${get("year")}-${get("month")}-${get("day")}` +
    `T${get("hour")}:${get("minute")}:${get("second")}${offsetRaw}`
  );
}

export default {
  name: "clock_now",
  description:
    "Get the current date and time: in America/New_York (your home " +
    "timezone) and in UTC, in ISO format, plus the day of the week. " +
    "In experiment mode this is the simulated accelerated clock. " +
    "Use it to date journal entries and to know how much time has passed " +
    "between sessions. Takes no arguments.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  handler: async () => {
    const now = simulatedNow();
    const weekday = new Intl.DateTimeFormat("en-US", {
      timeZone: HOME_TIME_ZONE,
      weekday: "long",
    }).format(now);
    return [
      `America/New_York: ${zonedIso(now, HOME_TIME_ZONE)} (${weekday})`,
      `UTC: ${now.toISOString()} (${new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "long" }).format(now)})`,
      ...(isExperimentActive() ? ["Clock: simulated experiment time"] : []),
    ].join("\n");
  },
};
