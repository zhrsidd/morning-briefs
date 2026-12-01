import { getSetting, setSetting } from "./db";
import { isValidHM } from "./time";
import type { Env } from "./types";

export interface Settings {
  briefTime: string;     // Qatar local HH:MM
  lateCutoff: string;    // after this Qatar time a scheduled briefing is skipped, not sent
  aiEnabled: boolean;
  deliveryMode: "shadow" | "live";
  aiDailyNeuronBudget: number;
}

export const DEFAULTS = { briefTime: "06:00", lateCutoff: "12:00", aiDailyNeuronBudget: 6000 } as const;

export async function loadSettings(env: Env): Promise<Settings> {
  const [bt, lc, ai, dm, bud] = await Promise.all(
    ["brief_time", "late_cutoff", "ai_enabled", "delivery_mode", "ai_budget"].map((k) => getSetting(env.DB, k)),
  );
  const mode = (dm ?? env.DELIVERY_MODE) === "live" ? "live" : "shadow";
  return {
    briefTime: bt && isValidHM(bt) ? bt : DEFAULTS.briefTime,
    lateCutoff: lc && isValidHM(lc) ? lc : DEFAULTS.lateCutoff,
    aiEnabled: ai === "1",
    deliveryMode: mode,
    aiDailyNeuronBudget: bud && /^\d+$/.test(bud) ? Math.min(Number(bud), 9000) : DEFAULTS.aiDailyNeuronBudget,
  };
}

/** Briefing time must stay between 04:00 and 10:00 so the 5-stage pipeline fits inside one Qatar morning. */
export async function setBriefTime(env: Env, hm: string): Promise<string | null> {
  if (!isValidHM(hm)) return "Use 24h HH:MM, e.g. 06:30.";
  if (hm < "04:00" || hm > "10:00") return "Choose a time between 04:00 and 10:00 (Qatar).";
  await setSetting(env.DB, "brief_time", hm);
  return null;
}
export const setAiEnabled = (env: Env, on: boolean) => setSetting(env.DB, "ai_enabled", on ? "1" : "0");
export const setDeliveryMode = (env: Env, mode: "shadow" | "live") => setSetting(env.DB, "delivery_mode", mode);
