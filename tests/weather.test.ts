import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_SETTINGS, rank, savingsVsCar, summarize, type ModeSummary } from "../lib/metrics";
import { createTripWeather } from "../lib/server/weather";

const pos: [number, number] = [54.68, 25.28];
const hour = (ms: number) => new Date(ms).toISOString().replace("T", " ").slice(0, 19);

/** Fake Meteo.lt + Open-Meteo answering with one hourly point at `start`. */
function service(start: number, point: Record<string, unknown>, chance: number | null) {
  return createTripWeather(async (url) => {
    const u = String(url);
    if (u.endsWith("/places")) return Response.json([{ code: "vilnius", name: "Vilnius", coordinates: { latitude: 54.68, longitude: 25.28 } }]);
    if (u.includes("meteo.lt")) return Response.json({ forecastCreationTimeUtc: hour(start - 3600000), forecastTimestamps: [{ forecastTimeUtc: hour(start), ...point }] });
    if (chance === null) throw new Error("offline");
    return Response.json({ hourly: { time: [new Date(start).toISOString().slice(0, 16)], precipitation_probability: [chance] } });
  });
}

const start = Math.floor(Date.now() / 3600000) * 3600000 + 3600000;
const dry = { conditionCode: "cloudy", airTemperature: 12, feelsLikeTemperature: 11, windSpeed: 3, windGust: 6, totalPrecipitation: 0 };

test("high rain chance makes riding a bad idea even under a dry-looking sky", async () => {
  const w = (await service(start, dry, 75)(pos, start, 1200))!;
  assert.equal(w.risk, "bad");
  assert.equal(w.rainChance, 75);
  assert.match(w.reasons.join(), /75 %/);
  assert.match(w.label, /tikėtinas lietus/);
});

test("rain, ice and gales are bad; a light breeze is fine", async () => {
  assert.equal((await service(start, { ...dry, conditionCode: "rain", totalPrecipitation: 1.2 }, null)(pos, start, 1200))!.risk, "bad");
  assert.equal((await service(start, { ...dry, airTemperature: -1, conditionCode: "light-snow", totalPrecipitation: 0.1 }, 20)(pos, start, 1200))!.risk, "bad");
  assert.equal((await service(start, { ...dry, windGust: 17 }, 5)(pos, start, 1200))!.risk, "bad");
  assert.equal((await service(start, dry, 10)(pos, start, 1200))!.risk, "ok");
  assert.equal((await service(start, dry, 40)(pos, start, 1200))!.risk, "caution");
});

test("no forecast at all leaves the plan without weather", async () => {
  const offline = createTripWeather(async () => {
    throw new Error("offline");
  });
  assert.equal(await offline(pos, start, 1200), null);
});

const mode = (id: ModeSummary["id"], duration: number, cost: number, extra: Partial<ModeSummary> = {}): ModeSummary => ({
  id, duration, distance: 4000, cost, costLines: [], co2: 0, kcal: 0, feasible: true, ...extra,
});

test("bad weather keeps the bike from being recommended, unless nothing else is left", () => {
  const bike = mode("bike", 900, 0, { weatherWarning: "Nerekomenduojama: lietus" });
  // On its own numbers the bike would win easily (fastest and free).
  assert.notEqual(rank([bike, mode("transit", 1500, 1), mode("car", 1200, 4)], "balanced").best, "bike");
  assert.equal(rank([bike, mode("walk", 3600, 0, { feasible: false })], "balanced").best, "bike");
});

test("in bad weather a long walk is not recommended either, a short one is", () => {
  const plan = (walkMin: number) =>
    ({
      from: pos, to: pos, depart: { date: "2026-10-12", sec: 8 * 3600, weekday: 1, isNow: false, at: new Date().toISOString() }, straight: 3000,
      car: null, bike: null, bikeshare: null, bikeshareNote: null, scooter: null, transit: null, transitNote: null,
      walk: { distance: 3000, duration: walkMin * 60, geometry: [pos, pos] },
      timetable: { built: "", window: "", shifted: false },
      weather: { place: null, condition: "rain", label: "Lietus", temp: 9, feelsLike: 7, wind: 4, gust: 8, precip: 1.5, rainChance: 90, risk: "bad", reasons: ["lietus"], forecastCreatedAt: null },
    }) as unknown as Parameters<typeof summarize>[0];
  assert.ok(summarize(plan(40), DEFAULT_SETTINGS).find((m) => m.id === "walk")?.weatherWarning);
  assert.equal(summarize(plan(10), DEFAULT_SETTINGS).find((m) => m.id === "walk")?.weatherWarning, undefined);
});

test("a year of savings counts parking once per day, not on the way back too", () => {
  const car = mode("car", 1800, 12, { costLines: [{ label: "Benzinas", value: 2 }, { label: "Parkavimas", value: 10, perStay: true }] });
  const bus = mode("transit", 2400, 1.25, { costLines: [{ label: "Bilietas", value: 1.25 }] });
  const s = { ...DEFAULT_SETTINGS, tripsPerWeek: 10 };
  const y = savingsVsCar(car, bus, s, 8000).perYear;
  // 460 trips: fuel and tickets every trip, parking on 230 days.
  assert.equal(Math.round(y.money), Math.round((2 - 1.25) * 460 + 10 * 230));
});
