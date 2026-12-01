import {describe,it,expect} from "vitest";
import {bpsOf} from "@gov-hris/contracts";
describe("integer ratio rounding",()=>{
 it.each([[1,5000,1],[1,4999,0],[-1,5000,0],[-1,5001,-1],[1234567,300,37037]])("rounds %s x %s bps exactly",(basis,bps,expected)=>expect(bpsOf(basis,bps)).toBe(expected));
 it("avoids intermediate overflow",()=>expect(bpsOf(Number.MAX_SAFE_INTEGER,9999)).toBe(Number((BigInt(Number.MAX_SAFE_INTEGER)*9999n+5000n)/10000n)));
 it("rejects unsafe output",()=>expect(()=>bpsOf(Number.MAX_SAFE_INTEGER,10001)).toThrow());
});
