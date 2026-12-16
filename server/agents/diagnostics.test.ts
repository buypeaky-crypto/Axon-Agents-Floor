import assert from "node:assert/strict";
import test from "node:test";
import {agentRegistry} from "./registry.ts";
import {classifyInferenceCatalog,summarizeAgentPermissions,summarizeAgentStatuses} from "./diagnostics.ts";
test("catalog availability is separate from inference execution",()=>{
 assert.equal(classifyInferenceCatalog("ollama","qwen3:4b",["qwen3:4b"]).modelAvailability,"installed");
 assert.equal(classifyInferenceCatalog("openrouter","x/model:free",[]).modelAvailability,"not-listed");
 const route=classifyInferenceCatalog("openrouter","openrouter/free",[]);
 assert.equal(route.modelAvailability,"dynamic-free-router");assert.match(route.detail,/does not send an inference request/i);
});
test("agent registration is distinct from recorded execution result",()=>{
 const rows=summarizeAgentStatuses([{id:"run-a",updated_at:"2026-12-16T10:00:00Z",leadershipSteps:{intake:{agentId:"velmbot",status:"completed"}},specialistRuns:{"security-assay":{agentId:"security-assay",status:"failed"}}}]);
 assert.equal(rows.length,Object.keys(agentRegistry).length);
 assert.equal(rows.find(x=>x.agentId==="velmbot")?.registryStatus,"registered");
 assert.equal(rows.find(x=>x.agentId==="velmbot")?.lastExecutionStatus,"completed");
 assert.equal(rows.find(x=>x.agentId==="security-assay")?.lastExecutionStatus,"failed");
 assert.equal(rows.find(x=>x.agentId==="project-manager")?.lastExecutionStatus,"never-run");
});
test("latest checkpoint observation wins",()=>{
 const rows=summarizeAgentStatuses([{id:"old",updated_at:"2026-12-15",leadershipSteps:{intake:{agentId:"velmbot",status:"failed"}}},{id:"new",updated_at:"2026-12-16",leadershipSteps:{intake:{agentId:"velmbot",status:"completed"}}}]);
 const row=rows.find(x=>x.agentId==="velmbot");assert.equal(row?.lastExecutionStatus,"completed");assert.equal(row?.lastRunId,"new");
});
test("permission inspector includes every agent and only effective grants",()=>{
 const result=summarizeAgentPermissions("local-owner",{listTools:({agentId}:{tenantId:string;agentId:string;runId:string})=>agentId==="velmbot"?[{name:"filesystem.read_file",risk:"read",openWorld:false}]:[]} as never);
 assert.equal(result.tenantPolicy,"inspected");assert.equal(result.agents.length,Object.keys(agentRegistry).length);
 assert.deepEqual(result.agents.find(x=>x.agentId==="velmbot")?.grantedTools.map(x=>x.name),["filesystem.read_file"]);
 assert.deepEqual(result.agents.find(x=>x.agentId==="security-assay")?.grantedTools,[]);
});
test("permissions remain visibly uninspected without tenant identity",()=>{
 const result=summarizeAgentPermissions(undefined);assert.equal(result.tenantPolicy,"not-inspected");
 assert.equal(result.agents.length,Object.keys(agentRegistry).length);assert.ok(result.agents.every(x=>x.grantedTools.length===0));
});
