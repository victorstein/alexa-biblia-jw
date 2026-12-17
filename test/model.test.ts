import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LOCALES, INVOCATION, model, modelText } from "../scripts/model.ts";

describe("interaction model", () => {
  it.each(LOCALES)("models/%s.json is up to date (run npm run models)", (locale) => {
    const file = readFileSync(new URL(`../models/${locale}.json`, import.meta.url), "utf8");
    expect(file).toBe(modelText());
  });

  it("follows Alexa's limits", () => {
    const lm = model().interactionModel.languageModel;
    expect(INVOCATION.split(" ").length).toBeGreaterThanOrEqual(2);
    expect(INVOCATION).toBe(INVOCATION.toLowerCase());
    const samples = lm.intents.flatMap((i) => i.samples);
    for (const s of samples) {
      expect(s).not.toMatch(/[0-9]/);
      expect(s).not.toMatch(/[.,!?¿¡]/);
    }
    // Unique across every intent, not just within one.
    expect(new Set(samples).size).toBe(samples.length);
    const values = lm.types.find((t) => t.name === "BIBLE_BOOK")!.values;
    expect(values).toHaveLength(66);
    const all = values.flatMap((v) => [v.name.value, ...v.name.synonyms].map((n) => n.toLowerCase()));
    expect(new Set(all).size).toBe(all.length);
  });
});
