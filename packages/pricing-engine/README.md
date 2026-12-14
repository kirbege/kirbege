# @kirbege/pricing-engine

Exact usage pricing (per unit, graduated and volume tiers, packages, included units, minimums) in decimal arithmetic, used by Kirbege to price findings.

The rules (order of operations, tier ranges, minor units per currency, credit rounding down, the effective unit price
per unit consumed) and the invariants checked on every invoice are documented in
[docs/pricing-engine.md](https://github.com/Kirbege/kirbege/blob/main/docs/pricing-engine.md).

This is a library inside [Kirbege](https://www.npmjs.com/package/kirbege). Most people want the CLI:

```
npx kirbege scan
```

MIT licensed.
