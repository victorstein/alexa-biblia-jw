import { readFileSync } from "node:fs";
import { describe, expect, it } from "bun:test";
import { LOCALES, INVOCATION, MAX_VERSE, model, modelText, spanishNumber } from "../scripts/model.ts";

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

describe("spoken verse numbers", () => {
  it("writes the numbers in Spanish words", () => {
    expect([1, 16, 18, 21, 22, 30, 31, 83, 100, 101, 116, 119, 176].map(spanishNumber)).toEqual([
      "uno",
      "dieciséis",
      "dieciocho",
      "veintiuno",
      "veintidós",
      "treinta",
      "treinta y uno",
      "ochenta y tres",
      "cien",
      "ciento uno",
      "ciento dieciséis",
      "ciento diecinueve",
      "ciento setenta y seis",
    ]);
  });

  it("lists every verse number once, with its digits as a synonym", () => {
    const type = model().interactionModel.languageModel.types.find((t) => t.name === "VERSE_NUMBER")!;
    expect(type.values).toHaveLength(MAX_VERSE);
    const all = type.values.flatMap((v) => [v.name.value, ...v.name.synonyms]);
    expect(new Set(all).size).toBe(all.length);
    expect(type.values[17]).toEqual({ id: "18", name: { value: "dieciocho", synonyms: ["18"] } });
  });
});
