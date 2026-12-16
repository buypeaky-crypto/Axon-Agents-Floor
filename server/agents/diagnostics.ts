import {existsSync,readdirSync,readFileSync} from "node:fs";
import {resolve} from "node:path";
import {agentRegistry} from "./registry.ts";
import {getLocalOllamaConfig} from "./local-runtime.ts";
import {getOpenRouterFreeConfig} from "./hosted-runtime.ts";
import {createLocalMcpToolRuntime,type TenantMcpToolRuntime} from "./mcp/registry.ts";
type ExecutionRecord={agentId?:string;status?:"completed"|"failed"};
type CheckpointRecord={id?:string;updated_at?:string;leadershipSteps?:Record<string,ExecutionRecord|undefined>;specialistRuns?:Record<string,ExecutionRecord|undefined>};
export type AgentStatusRow={agentId:string;name:string;role:string;registryStatus:"registered";lastExecutionStatus:"never-run"|"completed"|"failed";lastRunId?:string;lastExecutionAt?:string};
export function summarizeAgentStatuses(checkpoints:CheckpointRecord[]):AgentStatusRow[]{
 const last=new Map<string,{status:"completed"|"failed";runId?:string;at?:string}>();
 for(const cp of [...checkpoints].sort((a,b)=>String(a.updated_at??"").localeCompare(String(b.updated_at??"")))){
  for(const run of [...Object.values(cp.leadershipSteps??{}),...Object.values(cp.specialistRuns??{})]){
   if(!run?.agentId||(run.status!=="completed"&&run.status!=="failed")||!agentRegistry[run.agentId])continue;
   last.set(run.agentId,{status:run.status,runId:cp.id,at:cp.updated_at});
  }
 }
 return Object.values(agentRegistry).map(agent=>{const row=last.get(agent.id);return {
  agentId:agent.id,name:agent.name,role:agent.role,registryStatus:"registered",
  lastExecutionStatus:row?.status??"never-run",...(row?.runId?{lastRunId:row.runId}:{}),...(row?.at?{lastExecutionAt:row.at}:{})
 };});
}
export function summarizeAgentPermissions(tenantId:string|undefined,runtime?:Pick<TenantMcpToolRuntime,"listTools">){
 const inspected=Boolean(tenantId&&runtime);
 return {tenantPolicy:inspected?"inspected" as const:"not-inspected" as const,agents:Object.values(agentRegistry).map(agent=>{
  const tools=inspected?runtime!.listTools({tenantId:tenantId!,agentId:agent.id,runId:"diagnostics"}):[];
  return {agentId:agent.id,name:agent.name,grantedTools:tools.map(tool=>({name:tool.name,risk:tool.risk,openWorld:tool.openWorld}))};
 })};
}
export type InferenceHealth={provider:string;providerApi:"reachable"|"unreachable"|"not-checked"|"invalid-configuration";configuredModel:string;modelAvailability:"installed"|"listed"|"dynamic-free-router"|"not-listed"|"unknown";inferenceTested:false;detail:string};
export function classifyInferenceCatalog(provider:string,model:string,models:string[]){
 if(provider==="openrouter"&&model==="openrouter/free")return {modelAvailability:"dynamic-free-router" as const,detail:"The free router chooses a compatible free model dynamically; this check does not send an inference request."};
 return models.includes(model)?{modelAvailability:(provider==="ollama"?"installed":"listed") as "installed"|"listed",detail:"The configured model is present in the provider catalog. Inference itself has not been tested."}:{modelAvailability:"not-listed" as const,detail:"The configured model was not found in the provider catalog. Inference itself has not been tested."};
}
export async function checkInferenceHealth(env:Record<string,string|undefined>=process.env,fetcher:typeof fetch=fetch):Promise<InferenceHealth>{
 const provider=(env.AXON_MODEL_PROVIDER||"ollama").trim().toLowerCase();
 try{
  if(provider==="openrouter"){
   const cfg=getOpenRouterFreeConfig(env),res=await fetcher("https://openrouter.ai/api/v1/models",{method:"GET",headers:{Authorization:cfg.headers.Authorization,"Content-Type":"application/json"},signal:AbortSignal.timeout(5000)});
   if(!res.ok)return {provider,providerApi:"unreachable",configuredModel:cfg.model,modelAvailability:"unknown",inferenceTested:false,detail:"OpenRouter model catalog returned HTTP "+res.status+". No inference request was sent."};
   const body=await res.json() as {data?:Array<{id?:string}>},models=(body.data??[]).map(m=>m.id).filter((id):id is string=>Boolean(id));
   return {provider,providerApi:"reachable",configuredModel:cfg.model,...classifyInferenceCatalog(provider,cfg.model,models),inferenceTested:false};
  }
  if(provider==="ollama"){
   const cfg=getLocalOllamaConfig(agentRegistry.velmbot.model.primary,env),res=await fetcher(cfg.tagsUrl,{method:"GET",signal:AbortSignal.timeout(5000)});
   if(!res.ok)return {provider,providerApi:"unreachable",configuredModel:cfg.model,modelAvailability:"unknown",inferenceTested:false,detail:"Ollama /api/tags returned HTTP "+res.status+". No inference request was sent."};
   const body=await res.json() as {models?:Array<{name?:string;model?:string}>},models=(body.models??[]).flatMap(m=>[m.name,m.model]).filter((id):id is string=>Boolean(id));
   return {provider,providerApi:"reachable",configuredModel:cfg.model,...classifyInferenceCatalog(provider,cfg.model,models),inferenceTested:false};
  }
  return {provider,providerApi:"invalid-configuration",configuredModel:env.AXON_OPENROUTER_MODEL?.trim()||"not configured",modelAvailability:"unknown",inferenceTested:false,detail:"Unsupported AXON_MODEL_PROVIDER. Supported values are ollama and openrouter."};
 }catch(error){
  const message=error instanceof Error?error.message:"Provider health check failed.",missing=provider==="openrouter"&&/API key is missing/i.test(message);
  return {provider,providerApi:missing?"not-checked":"invalid-configuration",configuredModel:provider==="openrouter"?(env.AXON_OPENROUTER_MODEL?.trim()||"openrouter/free"):"unavailable",modelAvailability:"unknown",inferenceTested:false,detail:missing?"OPENROUTER_API_KEY is not set; no network request was made.":message};
 }
}
function readCheckpoints():{checkpoints:CheckpointRecord[];warnings:string[]}{
 const dir=resolve(process.cwd(),".axon","runs");if(!existsSync(dir))return {checkpoints:[],warnings:[]};
 const checkpoints:CheckpointRecord[]=[],warnings:string[]=[];
 for(const name of readdirSync(dir).filter(n=>n.endsWith(".checkpoint.json")).sort().slice(-500)){
  try{checkpoints.push(JSON.parse(readFileSync(resolve(dir,name),"utf8")) as CheckpointRecord);}catch{warnings.push("Ignored unreadable checkpoint: "+name);}
 }
 return {checkpoints,warnings};
}
export async function collectDiagnostics(env:Record<string,string|undefined>=process.env,fetcher:typeof fetch=fetch){
 const tenantId=env.AXON_TENANT_ID?.trim()||undefined;let runtime:TenantMcpToolRuntime|undefined,permissionError:string|undefined;
 if(tenantId){try{runtime=createLocalMcpToolRuntime(tenantId);}catch(e){permissionError=e instanceof Error?e.message:"Tenant policy could not be loaded.";}}
 const {checkpoints,warnings}=readCheckpoints(),inference=await checkInferenceHealth(env,fetcher);
 const permissions=permissionError?{tenantPolicy:"not-inspected" as const,agents:Object.values(agentRegistry).map(a=>({agentId:a.id,name:a.name,grantedTools:[] as Array<{name:string;risk:string;openWorld:boolean}>})),error:permissionError}:summarizeAgentPermissions(tenantId,runtime);
 return {checkedAt:new Date().toISOString(),inference,agentRegistry:{status:"loaded" as const,registeredCount:Object.keys(agentRegistry).length,agents:summarizeAgentStatuses(checkpoints)},permissions,warnings};
}
if(process.argv[1]?.replaceAll("\\","/").endsWith("/diagnostics.ts")){
 collectDiagnostics().then(result=>process.stdout.write(JSON.stringify(result,null,2)+"\n")).catch(error=>{process.stderr.write((error instanceof Error?error.message:String(error))+"\n");process.exitCode=1;});
}
