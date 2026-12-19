/** Cloudflare Worker adapter: credentials come from Worker secrets, not disk. */
export type HousePaypal = {
  PAYPAL_CLIENT_ID?: string;
  PAYPAL_CLIENT_SECRET?: string;
  PAYPAL_MODE?: string;
};

export function readHousePaypalFile(): HousePaypal {
  return {};
}
