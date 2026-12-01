import type { ContributionRule, TaxBracket } from "@gov-hris/contracts";

/** Structural validation of the configured model, not certification of legal rates. */
export function validateContribution(rule: ContributionRule, taxable = false): void {
  for (const rate of [rule.employeeBps, rule.employerBps]) {
    if (rate !== undefined && (!Number.isSafeInteger(rate) || rate < 0 || rate > 10_000))
      throw new Error("Invalid contribution basis points");
  }
  if (!taxable && rule.employeeBps === undefined) throw new Error("Missing explicit employee contribution rate");
  for (const amount of [rule.monthlyFloorCents, rule.monthlyCapCents]) {
    if (amount !== undefined && (!Number.isSafeInteger(amount) || amount < 0))
      throw new Error("Invalid contribution boundary");
  }
  if (rule.monthlyFloorCents !== undefined && rule.monthlyCapCents !== undefined && rule.monthlyFloorCents > rule.monthlyCapCents)
    throw new Error("Inverted contribution boundaries");
}
export function validateTaxBrackets(brackets: TaxBracket[]): void {
  if (!brackets.length) throw new Error("Missing withholding brackets");
  const sorted = [...brackets].sort((a,b) => a.fromCents - b.fromCents);
  if (sorted[0].fromCents !== 0 || sorted[0].baseCents !== 0) throw new Error("Withholding brackets must start at zero");
  for (let i=0;i<sorted.length;i++) {
    const b=sorted[i], next=sorted[i+1];
    if (![b.fromCents,b.baseCents,b.rateBps].every(Number.isSafeInteger) || b.fromCents<0 || b.baseCents<0 || b.rateBps<0 || b.rateBps>10_000)
      throw new Error("Invalid withholding bracket");
    if (next) {
      if (next.fromCents<=b.fromCents || b.toCents!==next.fromCents) throw new Error("Withholding bracket gap or overlap");
      // Engine uses excess over a threshold. Check continuity at the next threshold.
      const expected=BigInt(b.baseCents)+(BigInt(next.fromCents-b.fromCents)*BigInt(b.rateBps)+5000n)/10000n;
      if(expected!==BigInt(next.baseCents))throw new Error("Discontinuous withholding base");
    } else if (b.toCents!==null) throw new Error("Withholding brackets lack an open upper boundary");
  }
}
export function validatePeriodRuleVersions<T extends {effectiveFrom:Date}>(rules:T[],from:Date,to:Date):void{
  if (from>to) throw new Error("Invalid payroll period");
  if(rules.some(r=>r.effectiveFrom>from&&r.effectiveFrom<=to))throw new Error("Partial-period contribution rule requires review");
}
export function productionPayrollEnabled(env:NodeJS.ProcessEnv):boolean {
  return env.NODE_ENV!=="production" || env.HRIS_PAYROLL_POLICY_APPROVED==="1";
}
