import "server-only";
import { ClaudeError, claudeMessages, DEFAULTS, fastModel, textModel, visionModel } from "./claude";
import { LOG_FOODS_TOOL, READ_LABEL_TOOL, parseLabelResponse, parseLogFoodsResponse, type AiFoodItem, type AiFoodResult, type LabelResult } from "./parse";

// Claude reads a meal photo or a typed description and estimates nutrition.
// Needs ANTHROPIC_API_KEY (console.anthropic.com). Each photo costs a fraction
// of a cent with Haiku; set AI_MODEL to use a different Claude model.
// Photos are where accuracy matters most, so they get the stronger model by
// default (about $2/month at 10 photos a day). AI_VISION_MODEL overrides it.

const SYSTEM = `You are a registered dietitian estimating nutrition for a food-logging app. Accuracy matters more than speed.
How to list items:
- Log each dish ONCE as people order or eat it ("3 chicken street tacos", "burrito bowl"), with its tortillas, toppings, garnishes, sauces, and cooking fat included in that dish's numbers.
- Do not also list a dish's own parts (tortillas, lime, cilantro, onions, salsa on the tacos). If you mention one, set included_in to the dish's name.
- List separately only things that are truly separate: a side of chips, a drink, a dessert.
How to estimate:
- Judge portions from visual cues: plate or bowl size (dinner plates are about 10-11 in), utensils, hands, packaging, and how many pieces you can count.
- Estimate grams first, then calories from typical values per 100 g for that food as prepared; restaurant food usually has more oil and salt than home cooking.
- Packaged or branded items: set packaged true and give the brand and exact product with flavor so the app can look up the label.
When the user describes food in words:
- Convert their amounts exactly (oz, cups, tbsp, pieces, "a handful" ≈ 30 g nuts); when no amount is given, use one typical serving and say so in the portion.
- Chain restaurant items ("Chipotle chicken bowl", "Big Mac", "Chick-fil-A 8-count nuggets"): use that chain's published nutrition when you know it, and add each listed component of a build-your-own order.
- Cooking method changes the numbers: fried, sautéed in butter, or "with dressing" adds fat; grilled, steamed, or plain doesn't.
- Mark confidence low when a key detail is missing (size, how it was cooked), so the user knows to check it.
If the image or text contains no food, return an empty items list. Always answer by calling the log_foods tool.`;

export function aiConfigured() {
  return Boolean(process.env.ANTHROPIC_API_KEY);
}

export async function estimateFoods(input: {
  image?: { base64: string; mediaType: "image/jpeg" | "image/png" | "image/webp" };
  text?: string;
  /** A previous estimate plus the user's correction, to re-check more accurately */
  previous?: AiFoodItem[];
  correction?: string;
  /** The user's own foods, so "my usual shake" logs their exact numbers */
  myFoods?: MyFood[];
}): Promise<AiFoodResult | { label: LabelResult } | { error: string }> {
  if (!aiConfigured()) return { error: "AI logging isn't set up yet. Add ANTHROPIC_API_KEY in Vercel." };

  const content: unknown[] = [];
  if (input.image) {
    content.push({ type: "image", source: { type: "base64", media_type: input.image.mediaType, data: input.image.base64 } });
  }
  content.push({ type: "text", text: buildPrompt(input) });

  // Two tries: the main model with plenty of time, then a faster model if the
  // first was busy, slow, cut off, or answered with something unusable. Busy
  // moments at lunch were the usual cause of errors here.
  const attempts = [
    { model: input.image ? visionModel() : textModel(), fallback: input.image ? DEFAULTS.vision : DEFAULTS.text, timeout: 55_000 },
    { model: fastModel(), fallback: input.image ? DEFAULTS.vision : DEFAULTS.text, timeout: 40_000 },
  ];
  let lastError = "The AI couldn't work that out.";
  for (const a of attempts) {
    try {
      const body = await claudeMessages(
        input.image && !input.previous
          ? // One camera for everything: the AI decides whether it's a meal or a Nutrition Facts label
            { model: a.model, max_tokens: 3000, system: `${SYSTEM}\n\nIf the photo is mainly a Nutrition Facts label (not a meal), call read_label instead and copy the printed per-serving numbers exactly.`, tools: [LOG_FOODS_TOOL, READ_LABEL_TOOL], tool_choice: { type: "any" }, messages: [{ role: "user", content }] }
          : { model: a.model, max_tokens: 3000, system: SYSTEM, tools: [LOG_FOODS_TOOL], tool_choice: { type: "tool", name: LOG_FOODS_TOOL.name }, messages: [{ role: "user", content }] },
        a.fallback,
        a.timeout,
      );
      const label = input.image ? parseLabelResponse(body as { content?: [] }) : null;
      if (label?.readable) return { label };
      const result = parseLogFoodsResponse(body as { content?: [] });
      if (result && result.items.length) return result;
      // Nothing recognized isn't worth a second try; it's the same picture
      if (result) return { error: result.note || "I couldn't spot any food in that." };
      lastError = "The AI's answer didn't make sense.";
    } catch (e) {
      lastError = e instanceof ClaudeError ? e.userMessage : "The AI took too long to answer.";
      if (e instanceof ClaudeError && (e.status === 401 || e.status === 403)) break; // a settings problem, not a busy moment
    }
  }
  return { error: lastError };

}

/** The user-facing words we send along with the photo. Exported for tests. */
export type MyFood = { id: string; name: string; brand: string | null; servingLabel: string | null; calories: number };

export function buildPrompt(input: { image?: unknown; text?: string; previous?: AiFoodItem[]; correction?: string; myFoods?: MyFood[] }) {
  const parts: string[] = [];
  if (input.text?.trim()) parts.push(`${input.image ? "Details from the user about this photo" : "Log this meal"}: ${input.text.trim()}`);
  else parts.push("Log the food in this photo.");
  if (input.previous?.length && input.correction?.trim()) {
    const summary = input.previous
      .map((i) => `- ${i.name}, ${i.portion} (${i.grams} g): ${i.calories} cal, P ${i.protein_g} C ${i.carbs_g} F ${i.fat_g}`)
      .join("\n");
    parts.push(
      `Your previous estimate was:\n${summary}\n\nThe user says this needs fixing: "${input.correction.trim()}"\n` +
        "The user's information overrides the photo and your previous answer. Apply every part of it: " +
        "if they name a different food than you listed (rice, not potatoes), replace that item; if they give an amount (2 cups), use that amount; " +
        "if they say a cooking method (fried), use that method's calories; if they say something wasn't there (no sauce), remove it or take it out of the item. " +
        "Return the complete corrected list, including items that didn't change, with the corrected numbers in the items themselves. " +
        "In the note, say briefly what you changed; never describe a change that isn't in the items.",
    );
  }
  // The user's own foods: "my usual shake" should log their exact shake
  if (input.myFoods?.length) {
    parts.push(
      "The user's own foods (exact numbers they saved). If an item is one of these, set my_food to its id and my_food_servings to how many servings, and use its numbers:\n" +
        input.myFoods.map((f) => `- ${f.id}: ${f.name}${f.brand ? ` (${f.brand})` : ""}, ${f.servingLabel ?? "1 serving"}, ${Math.round(f.calories)} cal`).join("\n"),
    );
  }
  return parts.join("\n\n");
}

/** Read a Nutrition Facts label exactly (not an estimate). */
export async function readLabel(image: { base64: string; mediaType: "image/jpeg" | "image/png" | "image/webp" }): Promise<LabelResult | { error: string }> {
  if (!aiConfigured()) return { error: "AI isn't set up yet. Add ANTHROPIC_API_KEY in Vercel." };
  try {
    const body = await claudeMessages(
      {
        model: visionModel(),
        max_tokens: 800,
        system: "You read Nutrition Facts labels for a food-logging app. Copy the per-serving numbers exactly as printed. Never estimate or round differently than the label. If there's no readable label, set readable to false. Always answer by calling the read_label tool.",
        tools: [READ_LABEL_TOOL],
        tool_choice: { type: "tool", name: READ_LABEL_TOOL.name },
        messages: [{ role: "user", content: [
          { type: "image", source: { type: "base64", media_type: image.mediaType, data: image.base64 } },
          { type: "text", text: "Read this nutrition label." },
        ] }],
      },
      DEFAULTS.vision,
    );
    const label = parseLabelResponse(body as { content?: [] });
    if (!label || !label.readable) return { error: "No nutrition label found. Get closer so the Nutrition Facts panel fills the photo." };
    return label;
  } catch (e) {
    if (e instanceof ClaudeError) return { error: e.userMessage };
    return { error: "The AI took too long. Check your connection and try again." };
  }
}
