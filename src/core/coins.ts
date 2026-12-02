/**
 * Reference-coin presets (diameter in mm) used for scale calibration.
 *
 * Sources: National Bank of Serbia "Coins in circulation" (RSD), European Commission / ECB
 * common-side specifications (EUR), US Mint specifications (USD), Royal Mint specifications (GBP).
 * Only ROUND coins are listed: the UK 20p / 50p (heptagonal) and the 12-sided GBP 1 are not usable
 * as an ellipse reference.
 */
export interface CoinPreset {
  id: string;
  label: string;
  diameterMm: number;
}

export const COIN_PRESETS: CoinPreset[] = [
  // Serbian dinar
  { id: 'rsd-1', label: '1 RSD (Serbia)', diameterMm: 20 },
  { id: 'rsd-2', label: '2 RSD (Serbia)', diameterMm: 22 },
  { id: 'rsd-5', label: '5 RSD (Serbia)', diameterMm: 24 },
  { id: 'rsd-10', label: '10 RSD (Serbia)', diameterMm: 26 },
  { id: 'rsd-20', label: '20 RSD (Serbia)', diameterMm: 28 },
  // Euro
  { id: 'eur-0.01', label: '1 euro cent', diameterMm: 16.25 },
  { id: 'eur-0.02', label: '2 euro cent', diameterMm: 18.75 },
  { id: 'eur-0.05', label: '5 euro cent', diameterMm: 21.25 },
  { id: 'eur-0.10', label: '10 euro cent', diameterMm: 19.75 },
  { id: 'eur-0.20', label: '20 euro cent', diameterMm: 22.25 },
  { id: 'eur-0.50', label: '50 euro cent', diameterMm: 24.25 },
  { id: 'eur-1', label: '1 euro', diameterMm: 23.25 },
  { id: 'eur-2', label: '2 euro', diameterMm: 25.75 },
  // United States
  { id: 'usd-0.01', label: 'US cent (penny)', diameterMm: 19.05 },
  { id: 'usd-0.05', label: 'US nickel', diameterMm: 21.21 },
  { id: 'usd-0.10', label: 'US dime', diameterMm: 17.91 },
  { id: 'usd-0.25', label: 'US quarter', diameterMm: 24.26 },
  // United Kingdom (round coins only)
  { id: 'gbp-0.01', label: 'UK 1p', diameterMm: 20.3 },
  { id: 'gbp-0.02', label: 'UK 2p', diameterMm: 25.9 },
  { id: 'gbp-0.05', label: 'UK 5p', diameterMm: 18.0 },
  { id: 'gbp-0.10', label: 'UK 10p', diameterMm: 24.5 },
  { id: 'gbp-2', label: 'UK 2 pounds', diameterMm: 28.4 },
];

/** Default reference coin: the Serbian 10 dinar coin (26 mm). */
export const DEFAULT_COIN_ID = 'rsd-10';

/** Look up a preset by id. */
export function findCoinPreset(id: string): CoinPreset | undefined {
  return COIN_PRESETS.find((c) => c.id === id);
}

/** Diameter of the default reference coin (10 RSD), in mm. */
export const DEFAULT_COIN_DIAMETER_MM: number = findCoinPreset(DEFAULT_COIN_ID)!.diameterMm;
