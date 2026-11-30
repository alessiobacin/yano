// Misure della QA visuale: desktop prima (mouse), poi telefono e tablet (touch, emulazione mobile).
// L'ordine è quello in cui vanno provate: se il desktop non passa, il touch non si prova.
export const MEASURES = [
  { id: "desktop-1280x800", phase: "desktop", size: "1280×800", width: 1280, height: 800, input: "mouse" },
  { id: "desktop-1440x900", phase: "desktop", size: "1440×900", width: 1440, height: 900, input: "mouse" },
  { id: "desktop-1920x1080", phase: "desktop", size: "1920×1080", width: 1920, height: 1080, input: "mouse" },
  { id: "phone-360x740", phase: "mobile", size: "360×740", width: 360, height: 740, input: "touch" },
  { id: "phone-390x844", phase: "mobile", size: "390×844", width: 390, height: 844, input: "touch" },
  { id: "phone-430x932", phase: "mobile", size: "430×932", width: 430, height: 932, input: "touch" },
  { id: "phone-844x390", phase: "mobile", size: "844×390", width: 844, height: 390, input: "touch", orientation: "landscape" },
  { id: "tablet-820x1180", phase: "mobile", size: "820×1180", width: 820, height: 1180, input: "touch" },
  { id: "tablet-1180x820", phase: "mobile", size: "1180×820", width: 1180, height: 820, input: "touch" },
];

// I due campioni che il modello di visione guarda: uno per fase, chiaro.
export const SAMPLE = { desktop: "desktop-1280x800", mobile: "phone-390x844" };

// Il piano dichiara l'ambito della QA visuale: "solo desktop", "solo mobile" o niente (completo).
export function scopeFromPlan(plan) {
  const text = String(plan ?? "");
  if (/QA\s+visuale\s*:\s*solo\s+desktop/i.test(text)) return "desktop";
  if (/QA\s+visuale\s*:\s*solo\s+mobile/i.test(text)) return "mobile";
  return "full";
}

export function measuresFor(scope) {
  return scope === "desktop" ? MEASURES.filter((m) => m.phase === "desktop")
    : scope === "mobile" ? MEASURES.filter((m) => m.phase === "mobile")
    : [...MEASURES];
}
