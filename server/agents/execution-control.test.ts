import assert from "node:assert/strict";
import test from "node:test";
import {createExecutionGuard,ExecutionBudgetError,getExecutionLimits,getModelCandidates} from "./execution-control.ts";
test("execution guardrails use conservative bounded defaults",()=>assert.deepEqual(getExecutionLimits({}),{maxModelCalls:12,runTimeoutMs:600000}));
test("execution guardrails reject malformed or excessive limits",()=>{
 assert.throws(()=>getExecutionLimits({AXON_MAX_MODEL_CALLS:"0"}),/AXON_MAX_MODEL_CALLS/);
 assert.throws(()=>getExecutionLimits({AXON_MAX_MODEL_CALLS:"33"}),/AXON_MAX_MODEL_CALLS/);
 assert.throws(()=>getExecutionLimits({AXON_RUN_TIMEOUT_MS:"1000"}),/AXON_RUN_TIMEOUT_MS/);
 assert.throws(()=>getExecutionLimits({AXON_RUN_TIMEOUT_MS:"bad"}),/AXON_RUN_TIMEOUT_MS/);
});
test("model-call budget persists cumulatively across checkpoint resumes",()=>{
 const saved:number[]=[];
 const guard=createExecutionGuard({limits:{maxModelCalls:3,runTimeoutMs:60000},initialModelCalls:1,now:()=>1000,onModelCall:n=>saved.push(n)});
 guard.claimModelCall();guard.claimModelCall();assert.deepEqual(saved,[2,3]);assert.throws(()=>guard.claimModelCall(),ExecutionBudgetError);
 assert.equal(guard.snapshot().totalModelCalls,3);assert.equal(guard.snapshot().modelCallsThisInvocation,2);
});
test("active invocation timeout blocks subsequent model calls",()=>{
 let now=10000;const guard=createExecutionGuard({limits:{maxModelCalls:10,runTimeoutMs:1000},now:()=>now});
 guard.claimModelCall();now+=1001;assert.equal(guard.remainingMs(),0);assert.throws(()=>guard.claimModelCall(),/time budget exhausted/);
});
test("OpenRouter fallback list cannot repeat its configured hosted route",()=>assert.deepEqual(getModelCandidates("openrouter","ollama:qwen3:4b",["ollama:qwen3:4b","x/y:free"]),["ollama:qwen3:4b"]));
test("local fallback IDs are deduplicated while preserving order",()=>assert.deepEqual(getModelCandidates("ollama","ollama:qwen3:4b",["ollama:qwen3:4b","ollama:other"]),["ollama:qwen3:4b","ollama:other"]));
