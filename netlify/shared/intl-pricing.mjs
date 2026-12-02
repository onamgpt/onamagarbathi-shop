// International pricing — the ONE place the price of an overseas order is set.
//
// The page shows these numbers and the payment function charges these numbers;
// the browser never decides an amount. Shipping is worked out from the carriers'
// own published tariffs (see intl-rates.mjs), then 18% GST, then a 5% allowance
// the owner asked for to absorb surcharges, customs paperwork and rounding.

import { RATES } from "./intl-rates.mjs";

export const PRODUCTS = [
  {id:"vaishak-premium",name:"Vaishak",brand:"Vaishak by Onam",cat:"premium",mrp:55,grams:100},
  {id:"kesar-chandan",name:"Kesar Chandan",brand:"Onam",cat:"premium",mrp:80,grams:50},
  {id:"vaishak",name:"Vaishak Special",brand:"Vaishak by Onam",cat:"premium",mrp:55,grams:100},
  {id:"golden-buddha",name:"Golden Buddha",brand:"Onam",cat:"premium",mrp:75,grams:50},
  {id:"ganesh-flora",name:"Ganesh Flora",brand:"Onam",cat:"premium",mrp:65,grams:80},
  {id:"scentsational",name:"Scentsational",brand:"Onam",cat:"premium",mrp:55,grams:90},
  {id:"lavender",name:"Lavender Premium",brand:"Onam",cat:"premium",mrp:55,grams:90},
  {id:"vismaya-rose",name:"Vismaya Rose",brand:"Onam Vismaya",cat:"premium",mrp:55,grams:90},
  {id:"serenity",name:"Serenity",brand:"Onam",cat:"premium",mrp:55,grams:90},
  {id:"ocean",name:"Ocean",brand:"Onam",cat:"premium",mrp:55,grams:90},
  {id:"suprasandal",name:"Suprasandal",brand:"Onam",cat:"premium",mrp:55,grams:90},
  {id:"black-gem",name:"Black Gem",brand:"Onam",cat:"premium",mrp:55,grams:100},
  {id:"surabhi",name:"Surabhi",brand:"Onam",cat:"premium",mrp:55,grams:90},
  {id:"nagarjuna-flora",name:"Nagarjuna Flora",brand:"Onam",cat:"premium",mrp:20,grams:25},
  {id:"musk-100",name:"Musk 100 Sticks",brand:"Onam",cat:"economy",mrp:55,grams:90},
  {id:"chandan-cones",name:"Chandan Cones",brand:"Onam",cat:"cones",mrp:40,grams:50},
  {id:"prasadam-cones",name:"Prasadam Cones",brand:"Onam",cat:"cones",mrp:40,grams:50},
  {id:"royal-cones",name:"Royal Cones",brand:"Onam",cat:"cones",mrp:40,grams:50},
  {id:"onam-cones",name:"Onam Cones",brand:"Onam",cat:"cones",mrp:40,grams:50},
  {id:"gulab-cones",name:"Gulab Cones",brand:"Onam",cat:"cones",mrp:40,grams:50},
  {id:"mysore-sandal-cones",name:"Mysore Royal Sandal Cones",brand:"Onam",cat:"cones",mrp:40,grams:50},
  {id:"kalash-cones",name:"Kalash Cones",brand:"Onam",cat:"cones",mrp:40,grams:50},
  {id:"black-gem-cones",name:"Black Gem Cones",brand:"Onam",cat:"cones",mrp:40,grams:50},
  {id:"onam-dhoop",name:"Onam Dhoop Sticks",brand:"Onam",cat:"dhoop",mrp:40,grams:50},
  {id:"black-gem-dhoop",name:"Black Gem Dhoop Sticks",brand:"Onam",cat:"dhoop",mrp:40,grams:50},
  {id:"prasadam-dhoop",name:"Prasadam Dhoop Sticks",brand:"Onam",cat:"dhoop",mrp:40,grams:50},
  {id:"mysore-sandal-dhoop",name:"Mysore Royal Sandal Dhoop",brand:"Onam",cat:"dhoop",mrp:40,grams:50},
  {id:"royal-dhoop",name:"Royal Dhoop Sticks",brand:"Onam",cat:"dhoop",mrp:40,grams:50},
  {id:"chandan-dhoop",name:"Chandan Dhoop Sticks",brand:"Onam",cat:"dhoop",mrp:40,grams:50},
  {id:"gulab-dhoop",name:"Gulab Dhoop Sticks",brand:"Onam",cat:"dhoop",mrp:40,grams:50},
  {id:"kalash-dhoop",name:"Kalash Dhoop Sticks",brand:"Onam",cat:"dhoop",mrp:40,grams:50},
  {id:"mysore-sandal-115",name:"Mysore Sandal 115gm",brand:"Onam",cat:"premium",mrp:65,grams:115},
  {id:"onam-sandal-45",name:"Onam Sandal 45g",brand:"Onam",cat:"premium",mrp:30,grams:45}
];
export const MIN_GRAMS = 900;
export const GST = 0.18;
export const BUFFER = 0.05;            // owner's 5% allowance on shipping
export const DHL_FUEL = 0.50;          // DHL jet-fuel surcharge, ~48–50% in late 2026
// Carton, filler and tape. A fixed part plus a share of the goods, because a
// 10 kg order needs a much bigger carton than a 1 kg one.
export const packedGrams = (g) => Math.round(g + 150 + g * 0.08);

const up10 = (n) => Math.ceil(n / 10) * 10;
const byName = {};
RATES.countries.forEach((c) => { byName[c[0]] = c; });

export function countryInfo(name) {
  const c = byName[name];
  if (!c) return null;
  return { name: c[0], currency: c[1], group: c[2], post: c[3], dhlZone: c[4] };
}

function dhlBase(zone, kg) {
  const i = zone - 1;
  for (const [w, row] of RATES.dhlSteps) if (kg <= w + 1e-9) return row[i];
  for (const [lo, hi, row] of RATES.dhlPerKg) if (kg > lo - 0.1 - 1e-9 && kg <= hi + 1e-9) return Math.ceil(kg) * row[i];
  return null;
}

export function shippingOptions(country, goodsGrams) {
  const c = countryInfo(country);
  if (!c || goodsGrams <= 0) return [];
  const packed = packedGrams(goodsGrams);
  const opts = [];
  if (c.post) {
    const [first, add, maxKg] = c.post;
    if (packed <= maxKg * 1000) {
      const slabs = Math.max(1, Math.ceil(packed / 250));
      const base = first + (slabs - 1) * add;
      opts.push({
        id: "post", label: "India Post Speed Post (EMS)", days: "7–12 days",
        packedGrams: packed, base, total: up10(base * (1 + GST) * (1 + BUFFER)),
      });
    }
  }
  if (c.dhlZone) {
    const kg = Math.ceil(packed / 500) * 0.5;
    const base = dhlBase(c.dhlZone, kg);
    if (base) {
      opts.push({
        id: "dhl", label: "DHL Express", days: "3–5 working days",
        packedGrams: packed, base, total: up10(base * (1 + DHL_FUEL) * (1 + GST) * (1 + BUFFER)),
      });
    }
  }
  return opts;
}

// lines: [{id, qty}] from the browser. Only ids and quantities are trusted.
export function priceOrder(rawLines, country, method) {
  const byId = {};
  PRODUCTS.forEach((p) => { byId[p.id] = p; });
  const lines = [];
  for (const l of Array.isArray(rawLines) ? rawLines.slice(0, 60) : []) {
    const p = byId[String(l && l.id)];
    const qty = Math.min(500, Math.max(0, Math.floor(Number(l && l.qty) || 0)));
    if (p && qty) lines.push({ id: p.id, name: p.name, qty, grams: p.grams, price: p.mrp, value: p.mrp * qty });
  }
  const grams = lines.reduce((s, l) => s + l.grams * l.qty, 0);
  const goods = lines.reduce((s, l) => s + l.value, 0);
  const options = shippingOptions(country, grams);
  const chosen = options.find((o) => o.id === method) || null;
  return {
    lines, grams, goods, options, chosen,
    total: chosen ? goods + chosen.total : null,
    error: !lines.length ? "Add at least one item"
         : grams < MIN_GRAMS ? "Minimum order is " + MIN_GRAMS + "g"
         : !countryInfo(country) ? "Choose your country"
         : !options.length ? "We can't ship to this country automatically yet — please email customercare@onamagarbathi.com"
         : null,
  };
}
