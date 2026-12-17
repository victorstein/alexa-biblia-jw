// Writes models/<locale>.json. Usage (Node 22.18+): npm run models
import { mkdirSync, writeFileSync } from "node:fs";
import { LOCALES, modelText } from "./model.ts";

mkdirSync(new URL("../models/", import.meta.url), { recursive: true });
for (const locale of LOCALES) {
  writeFileSync(new URL(`../models/${locale}.json`, import.meta.url), modelText());
  console.log(`wrote models/${locale}.json`);
}
