import "server-only";
import type { AiFoodItem } from "./parse";
import type { FoodCandidate } from "@/lib/nutrition/normalize";
import { searchOpenFoodFacts, searchUsda, searchUsdaGeneric } from "@/lib/nutrition/sources";
import { textMatch } from "@/lib/nutrition/searchText";
import { round1 } from "@/lib/fitness/units";
import { searchSavedFoods } from "@/lib/nutrition/diary";
import { rankMatches } from "@/lib/nutrition/match";
import { macroCheck } from "@/lib/nutrition/quality";

export type FoodMatch = { food: FoodCandidate; score: number };
export type GroundedItem = AiFoodItem & {
  matches?: FoodMatch[];
  // For unpackaged food: the reference food whose calories per gram were used,
  // and the AI's own numbers so the person can switch back with one tap
  basis?: { name: string; source: "USDA"; ai: { calories: number; protein_g: number; carbs_g: number; fat_g: number } };
  // How many servings of a matched food (e.g. "two of my shakes")
  suggestedServings?: number;
  // Nudged by other people's corrections of foods like this
  adjusted?: { people: number; percent: number };
};

/**
 * The AI is good at recognizing *what* a packaged food is, and bad at
 * knowing its exact calories. So for packaged items we take the brand and
 * product it read, find the real product in your foods, USDA, and Open Food
 * Facts, and offer the label values instead of the guess.
 */
export async function groundItems(userId: string, items: AiFoodItem[], opts: { referenceDensity?: boolean } = {}): Promise<GroundedItem[]> {
  return Promise.all(
    items.map(async (item) => {
      // After "Not quite right?" the person's own description wins: no swapping in USDA numbers
      if (!item.packaged) return opts.referenceDensity === false ? item : withReferenceDensity(item);
      if (!(item.product || item.name)) return item;
      const product = item.product || item.name;
      const query = [item.brand, product].filter(Boolean).join(" ").slice(0, 80);
      const [mine, usda, off] = await Promise.all([
        searchSavedFoods(userId, query).catch(() => []),
        searchUsda(query).catch(() => []),
        searchOpenFoodFacts(query).catch(() => []),
      ]);
      const pool = [...mine.filter((f) => f.source !== "AI_ESTIMATE"), ...usda, ...off].filter((f) => !macroCheck(f).flagged);
      const matches = rankMatches({ brand: item.brand, product }, pool).map(({ c, score }) => ({ food: c, score: Math.round(score * 100) / 100 }));
      return matches.length ? { ...item, matches } : item;
    }),
  );
}

/**
 * For unpackaged food the AI is decent at judging *how much* (grams) and
 * less reliable at calories per gram. When USDA has a clear match for the
 * food, use USDA's calories and macros per gram times the AI's portion.
 */
async function withReferenceDensity(item: AiFoodItem): Promise<GroundedItem> {
  if (!(item.grams > 0)) return item;
  const refs = await searchUsdaGeneric(item.name).catch(() => [] as FoodCandidate[]);
  const ref = refs
    .filter((r) => r.servingUnit === "g" && r.servingSize > 0 && !macroCheck(r).flagged && sameKindOfFood(item.name, r.name))
    .map((r) => ({ r, match: textMatch(item.name, r) }))
    .filter((x) => x.match >= 0.8)
    .sort((a, b) => b.match - a.match || a.r.name.length - b.r.name.length)[0]?.r;
  if (!ref) return item;

  const perGram = (v: number) => v / ref.servingSize;
  const calories = Math.round(perGram(ref.calories) * item.grams);
  // A very different answer means the match is probably a different food or
  // preparation (oil, sauce, a different cut); keep the AI's
  if (item.calories > 0 && (calories / item.calories > MAX_RATIO || calories / item.calories < 1 / MAX_RATIO)) return item;
  return {
    ...item,
    calories,
    protein_g: round1(perGram(ref.proteinG) * item.grams),
    carbs_g: round1(perGram(ref.carbsG) * item.grams),
    fat_g: round1(perGram(ref.fatG) * item.grams),
    basis: { name: ref.name, source: "USDA", ai: { calories: item.calories, protein_g: item.protein_g, carbs_g: item.carbs_g, fat_g: item.fat_g } },
  };
}

const MAX_RATIO = 1.6;

// USDA names put the part or state right after the food: "Chicken, skin
// (drumsticks and thighs), cooked, roasted" is the skin alone, which shares
// every word with "roasted chicken thighs, skin-on" but has twice the calories.
const PART_ONLY = ["skin", "fat", "separable fat", "giblets", "liver", "gizzard", "heart", "neck", "back", "bone", "broth", "stock", "drippings", "peel", "rind", "bran", "germ", "flour", "powder", "oil"];
const COOKED = /\b(roast(ed)?|fried|grilled|baked|boiled|steamed|cooked|saut[eé]ed|scrambled|poached|braised|smoked|toasted|stir[- ]fried)\b/;
const DRY = /\b(dry|dried|uncooked|unprepared|dehydrated|powder(ed)?|concentrate|mix)\b/;

/** Whether a USDA entry is the same kind of thing as the food on the plate (exported for tests). */
export function sameKindOfFood(itemName: string, refName: string) {
  const item = itemName.toLowerCase();
  const ref = refName.toLowerCase();
  // "Chicken, skin (...)": only right if the plate is that part on its own, not "skin-on" or "with skin"
  const second = ref.split(",")[1]?.trim() ?? "";
  const part = PART_ONLY.find((p) => second === p || second.startsWith(`${p} `) || second.startsWith(`${p}s`) || second.startsWith(`${p} (`));
  if (part) {
    const mentions = new RegExp(`\\b${part}s?\\b`).test(item);
    const attached = new RegExp(`\\b${part}[- ]on\\b|\\bwith (the )?${part}\\b|\\b(meat|thighs?|breasts?|legs?|wings?|drumsticks?) and ${part}\\b`).test(item);
    if (!mentions || attached) return false;
  }
  // "Potatoes, baked, skin only" and the like are a part too, wherever it's named
  const only = ref.match(/\b(skin|peel|fat|bones?) only\b/)?.[1];
  if (only && !item.includes(`${only} only`) && !new RegExp(`^\\W*(\\w+ )?${only}s?\\b`).test(item)) return false;
  // Raw meat for a cooked plate, or dry rice/pasta/oats for cooked: calories per gram are far off
  if (/\braw\b/.test(ref) && COOKED.test(item)) return false;
  const dry = ref.match(DRY)?.[1];
  if (dry && !item.includes(dry)) return false;
  return true;
}
