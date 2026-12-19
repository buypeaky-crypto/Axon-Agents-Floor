import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type HousePaypal = {
  PAYPAL_CLIENT_ID?: string;
  PAYPAL_CLIENT_SECRET?: string;
  PAYPAL_MODE?: string;
};

/** Local/Vercel compatibility for the gitignored .grok/paypal.json file. */
export function readHousePaypalFile(): HousePaypal {
  const paths = [join(process.cwd(), ".grok/paypal.json"), "/workspace/.grok/paypal.json"];
  for (const path of paths) {
    try {
      if (!existsSync(path)) continue;
      return JSON.parse(readFileSync(path, "utf8")) as HousePaypal;
    } catch {
      /* skip */
    }
  }
  return {};
}
