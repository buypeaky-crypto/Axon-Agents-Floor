export interface ExecutionLimits { maxModelCalls:number; runTimeoutMs:number; }
export interface ExecutionSnapshot { modelCallsThisInvocation:number; totalModelCalls:number; modelCallLimit:number; elapsedMs:number; remainingMs:number; runTimeoutMs:number; }
export class ExecutionBudgetError extends Error { constructor(message:string){super(message);this.name="ExecutionBudgetError";} }
export function getExecutionLimits(env:Record<string,string|undefined>=process.env):ExecutionLimits {
  const value=(name:string,raw:string|undefined,fallback:number,min:number,max:number)=>{
    if(raw===undefined||raw.trim()==="")return fallback;
    const n=Number(raw);
    if(!Number.isInteger(n)||n<min||n>max)throw new Error(name+" must be an integer between "+min+" and "+max+".");
    return n;
  };
  return {maxModelCalls:value("AXON_MAX_MODEL_CALLS",env.AXON_MAX_MODEL_CALLS,12,1,32),runTimeoutMs:value("AXON_RUN_TIMEOUT_MS",env.AXON_RUN_TIMEOUT_MS,600000,15000,1800000)};
}
export function getModelCandidates(provider:string,primary:string,fallback:string[]):string[] {
  const candidates=provider.trim().toLowerCase()==="openrouter"?[primary]:[primary,...fallback];
  return [...new Set(candidates.map(item=>item.trim()).filter(Boolean))];
}
export function mayRetryFailedWork(status:"completed"|"failed"|undefined,retryFailed:boolean):boolean{return status!=="failed"||retryFailed;}
export interface ExecutionGuard { claimModelCall():void; remainingMs():number; snapshot():ExecutionSnapshot; }
export function createExecutionGuard(options:{limits:ExecutionLimits;initialModelCalls?:number;onModelCall?:(total:number)=>void;now?:()=>number}):ExecutionGuard {
  const now=options.now??Date.now,start=now(),deadline=start+options.limits.runTimeoutMs,initial=Math.max(0,options.initialModelCalls??0);
  let invocation=0;
  const remainingMs=()=>Math.max(0,deadline-now());
  return {
    claimModelCall(){
      if(remainingMs()<=0)throw new ExecutionBudgetError("Axon run time budget exhausted; no further inference request was started.");
      if(initial+invocation>=options.limits.maxModelCalls)throw new ExecutionBudgetError("Axon checkpoint model-call budget exhausted ("+options.limits.maxModelCalls+" total requests). Start a new task or review the checkpoint before increasing AXON_MAX_MODEL_CALLS.");
      invocation++;options.onModelCall?.(initial+invocation);
    },
    remainingMs,
    snapshot(){
      return {modelCallsThisInvocation:invocation,totalModelCalls:initial+invocation,modelCallLimit:options.limits.maxModelCalls,elapsedMs:Math.max(0,now()-start),remainingMs:remainingMs(),runTimeoutMs:options.limits.runTimeoutMs};
    },
  };
}


/** Hard ceiling. Environment configuration may lower this value, never raise it. */
export const MAX_SPECIALIST_CONCURRENCY = 4;

export function getMaxParallelSpecialists(env: Record<string, string | undefined> = process.env): number {
  const raw = env.AXON_MAX_PARALLEL?.trim();
  if (!raw) return 1;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error("AXON_MAX_PARALLEL must be a positive integer.");
  return Math.min(MAX_SPECIALIST_CONCURRENCY, parsed);
}

/** The actual specialist worker pool. The requested limit is always clamped to four. */
export async function runWithConcurrencyCap<T, R>(
  items: readonly T[],
  requestedConcurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const requested = Number.isFinite(requestedConcurrency) ? Math.floor(requestedConcurrency) : 1;
  const limit = Math.min(MAX_SPECIALIST_CONCURRENCY, Math.max(1, requested));
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runWorker = async (): Promise<void> => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => runWorker()));
  return results;
}
