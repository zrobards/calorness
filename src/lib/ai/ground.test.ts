import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/nutrition/diary", () => ({ searchSavedFoods: async () => [] }));
vi.mock("@/lib/nutrition/sources", () => ({
  searchUsda: async () => [],
  searchOpenFoodFacts: async () => [],
  // USDA reference: cooked white rice, 130 cal per 100 g
  searchUsdaGeneric: async () => [
    { source: "USDA", externalId: "1", barcode: null, name: "Rice, white, cooked", brand: null, servingSize: 100, servingUnit: "g", servingLabel: "100 g", calories: 130, proteinG: 2.7, carbsG: 28, fatG: 0.3, fiberG: null, sugarG: null, sodiumMg: null },
  ],
}));

import { groundItems } from "./ground";

const rice = { name: "White rice", portion: "1 cup", grams: 186, calories: 300, protein_g: 5, carbs_g: 60, fat_g: 1, confidence: "medium" as const };

describe("groundItems", () => {
  it("uses USDA calories per gram at the AI's portion for unpackaged food", async () => {
    const [r] = await groundItems("u1", [rice]);
    expect(r.calories).toBe(242); // 186 g × 1.30 cal/g, not the AI's 300
    expect(r.carbs_g).toBe(52.1);
    expect(r.basis?.name).toBe("Rice, white, cooked");
  });

  it("keeps the AI's numbers when the match is clearly a different food", async () => {
    const [r] = await groundItems("u1", [{ ...rice, name: "Fried rice with pork", calories: 900 }]);
    expect(r.basis).toBeUndefined();
  });
});

import { sameKindOfFood } from "./ground";

describe("sameKindOfFood (choosing a USDA reference)", () => {
  it("never uses the skin alone for skin-on thighs (the 924-calorie bug)", () => {
    expect(sameKindOfFood("Roasted chicken thighs, skin-on", "Chicken, skin (drumsticks and thighs), cooked, roasted")).toBe(false);
    expect(sameKindOfFood("Chicken thighs with skin", "Chicken, skin (drumsticks and thighs), cooked, roasted")).toBe(false);
    expect(sameKindOfFood("Roasted chicken thighs, skin-on", "Chicken, broilers or fryers, thigh, meat and skin, cooked, roasted")).toBe(true);
    expect(sameKindOfFood("Fried chicken skin", "Chicken, skin (drumsticks and thighs), cooked, fried, batter")).toBe(true);
  });
  it("doesn't use raw or dry values for cooked food", () => {
    expect(sameKindOfFood("Grilled chicken breast", "Chicken, broilers or fryers, breast, meat only, raw")).toBe(false);
    expect(sameKindOfFood("White rice", "Rice, white, long-grain, regular, dry")).toBe(false);
    expect(sameKindOfFood("Banana", "Bananas, raw")).toBe(true);
    expect(sameKindOfFood("Dried mango", "Mango, dried, sweetened")).toBe(true);
  });
});

describe("groundItems after a correction", () => {
  it("keeps the AI's corrected numbers (no USDA swap) when re-checking", async () => {
    const [r] = await groundItems("u1", [rice], { referenceDensity: false });
    expect(r.calories).toBe(300);
    expect(r.basis).toBeUndefined();
  });
  it("remembers the AI's own numbers so the person can switch back", async () => {
    const [r] = await groundItems("u1", [rice]);
    expect(r.basis?.ai).toEqual({ calories: 300, protein_g: 5, carbs_g: 60, fat_g: 1 });
  });
});

describe("sameKindOfFood, parts named later", () => {
  it("skips 'skin only' entries for whole potatoes", () => {
    expect(sameKindOfFood("Roasted baby potatoes", "Potatoes, baked, skin only, without salt")).toBe(false);
    expect(sameKindOfFood("Roasted baby potatoes", "Potatoes, baked, flesh and skin, without salt")).toBe(true);
  });
});
