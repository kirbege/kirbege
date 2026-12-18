/**
 * The decimal number every total is worked out in. decimal.js keeps 20 digits unless told otherwise and writes a small
 * number with an exponent ("5e-8"): a sum then lost its last digits beside one that had them, and a number this code
 * wrote was refused by the part that read it next (2026-12-16 review). Import it from here, never from decimal.js
 * (test/decimal.test.ts).
 */
import { Decimal as Base } from 'decimal.js';

export const Decimal = Base.clone({ precision: 50, toExpNeg: -60, toExpPos: 100 });
export type Decimal = Base;
