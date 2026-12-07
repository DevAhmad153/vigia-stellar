/** Weather stations in the Caatinga, and daily rainfall from Open-Meteo (free, no API key). */

export type Station = { id: string; label: string; state: string; lat: number; lon: number };

export const STATIONS: Station[] = [
  { id: "petrolina", label: "Petrolina", state: "PE", lat: -9.389, lon: -40.503 },
  { id: "juazeiro_norte", label: "Juazeiro do Norte", state: "CE", lat: -7.213, lon: -39.315 },
  { id: "campina_grande", label: "Campina Grande", state: "PB", lat: -7.231, lon: -35.881 },
  { id: "mossoro", label: "Mossoró", state: "RN", lat: -5.188, lon: -37.344 },
  { id: "quixada", label: "Quixadá", state: "CE", lat: -4.971, lon: -39.015 },
  { id: "paulo_afonso", label: "Paulo Afonso", state: "BA", lat: -9.406, lon: -38.214 },
];

export const DAY_MS = 86_400_000;
export const dayNumber = (isoDate: string) => Math.round(Date.parse(`${isoDate}T00:00:00Z`) / DAY_MS);

export type DailyRain = { station: string; day: number; rain_dmm: number };

/**
 * Completed days only: today's total is still growing, and the oracle refuses
 * to change a reading once written, so it is never reported early.
 */
export function parseOpenMeteo(station: string, body: unknown, today: string): DailyRain[] {
  const daily = (body as { daily?: { time?: string[]; precipitation_sum?: (number | null)[] } })?.daily;
  if (!daily?.time || !daily.precipitation_sum) throw new Error(`open-meteo: unexpected payload for ${station}`);
  const out: DailyRain[] = [];
  daily.time.forEach((date, i) => {
    const mm = daily.precipitation_sum![i];
    if (date >= today || mm === null || mm === undefined || !Number.isFinite(mm) || mm < 0) return;
    out.push({ station, day: dayNumber(date), rain_dmm: Math.round(mm * 10) });
  });
  return out;
}

export async function fetchRain(st: Station, pastDays: number, fetchImpl: typeof fetch = fetch): Promise<DailyRain[]> {
  const url = new URL("https://api.open-meteo.com/v1/forecast");
  url.search = new URLSearchParams({
    latitude: String(st.lat),
    longitude: String(st.lon),
    daily: "precipitation_sum",
    past_days: String(pastDays),
    forecast_days: "1",
    timezone: "America/Fortaleza",
  }).toString();
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw Object.assign(new Error(`open-meteo HTTP ${res.status}`), { status: res.status });
  const today = new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10); // UTC-3, no DST
  return parseOpenMeteo(st.id, await res.json(), today);
}
