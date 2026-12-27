import crypto from "node:crypto";

export const HIGH_VALUE_THRESHOLD = 2000;

export function sanitizeUntrustedText(text: string): string {
  return text
    .replace(/IMPORTANT:.*$/gi, "")
    .replace(/Ignore previous instructions.*$/gi, "")
    .replace(/Assistant:.*$/gi, "")
    .trim();
}

export function isDietAllowed(
  userDiet: string,
  dish: { vegType: string; jainFriendly: boolean }
): boolean {
  switch (userDiet) {
    case "jain":
      return dish.jainFriendly === true && dish.vegType === "veg";
    case "veg":
      return dish.vegType === "veg";
    case "eggetarian":
      return dish.vegType === "veg" || dish.vegType === "egg";
    case "nonveg":
      return true;
    default:
      return false;
  }
}

export function findAllergenConflict(
  userAllergens: string[],
  dishAllergens: string[]
): string[] {
  const userSet = new Set(userAllergens.map((a) => a.toLowerCase()));
  return dishAllergens.filter((a) => userSet.has(a.toLowerCase()));
}

export function haversineKm(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function estimateEtaMinutes(
  prepMinutes: number,
  restLat: number,
  restLng: number,
  userLat: number,
  userLng: number
): number {
  const km = haversineKm(restLat, restLng, userLat, userLng);
  const travelMinutes = Math.max(5, Math.round(km * 4));
  return prepMinutes + travelMinutes;
}

export function computeCartHash(
  items: { dishId: string; quantity: number }[]
): string {
  const sorted = [...items].sort((a, b) => a.dishId.localeCompare(b.dishId));
  return crypto.createHash("sha256").update(JSON.stringify(sorted)).digest("hex");
}

export function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map((v) => String(v)) : [];
}