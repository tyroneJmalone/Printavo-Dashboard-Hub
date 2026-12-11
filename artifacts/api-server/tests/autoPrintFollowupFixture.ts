export const state: any = {};
export function reset() {
  state.settings = new Map(); state.categoryCalls = 0; state.statusCalls = 0;
  state.reviews = new Map(); state.claims = new Map(); state.nextReview = 0;
  state.unknown = false; state.outcomes = {}; state.statusLost = false; state.statusJob = null; state.statusJobRows = [];
  state.commitGate = null; state.active = false; state.dryRun = false; state.latest = null;
  state.job = { id: "job", runId: "run", printavoOrderId: "invoice", visualId: "22251", nickname: "123456 Shop PRINT: Front",
    docType: "workorder", status: "printed", printnodeJobId: "123", sourceStatusId: "source", sourceStatusName: "MERCH - Ordered" };
  state.live = { orderId: "invoice", visualId: 22251, statusId: "source", statusName: "MERCH - Ordered" };
  state.node = { id: "invoice", visualId: 22251, nickname: "123456 Shop PRINT: Front", lineItemGroups: {
    pageInfo: {hasNextPage:false}, nodes: [{ id:"group", lineItems: {pageInfo:{hasNextPage:false}, nodes:[
      {id:"line",itemNumber:"5000",color:"Black",items:2,category:null}]},
    imprints:{pageInfo:{hasNextPage:false},nodes:[]} }] } };
  state.config = { routingMode:"conditional", routingRules:[{id:"rule",enabled:true,decoration:"any",
    nicknameKeywords:[],sourceStatusIds:["source"],requiredMethods:["print"],dueComparator:null,dueBusinessDays:null,
    statusId:"target",statusName:"MERCH - Print Waiting 4 Blanks",merchCategoryAction:"all_lines"}] };
}
reset();
const copy = (v: any) => JSON.parse(JSON.stringify(v));
export const pool = { query: async (q: string, p: any[]) => {
  if (["BEGIN","COMMIT","ROLLBACK"].includes(q)) return {rows:[],rowCount:0};
  if(q.includes("pg_try_advisory_xact_lock"))return {rows:[{acquired:true}],rowCount:1};
  if(q.startsWith("SELECT id,state,snapshot,results"))return {rows:p[0].map((id:string)=>state.reviews.get(id)).filter(Boolean)};
  if(q.startsWith("SELECT line_item_id,review_id,state"))return {rows:p[0].map((id:string)=>state.claims.get(id)).filter(Boolean)};
  if(q.startsWith("SELECT review_id,state"))return {rows:state.claims.has(p[0])?[copy(state.claims.get(p[0]))]:[]};
  if(q.startsWith("UPDATE chipply_category_claims")){state.claims.get(p[0]).state=p[1];return {rowCount:1,rows:[]};}
  if(q.startsWith("SELECT id FROM pq_status_jobs"))return {rows:state.statusJobRows.map((id:string)=>({id}))};
  if(q.includes("value->>'state'='verified'")){
    const v=state.settings.get(p[0]);
    if(!v||v.state!=="verified"||v.actor!==p[2])return {rowCount:0,rows:[]};
    v.state=JSON.parse(p[1]);return {rowCount:1,rows:[{value:copy(v)}]};
  }
  if(q.includes("IN ('releasing','staging')")){const v=state.settings.get(p[0]);if(v&&["releasing","staging"].includes(v.state))v.state="verified";return {rowCount:1,rows:[]};}
  if(q.startsWith("SELECT state FROM pq_status_jobs"))return {rows:state.priorStatus?[{state:state.priorStatus}]:[]};
  const found = state.settings.get(p[0]);
  if(q.startsWith("SELECT value FROM app_settings WHERE key="))return {rows:found?[{value:copy(found)}]:[]};
  if(q.startsWith("UPDATE app_settings") && q.includes("value=$3::jsonb")){
    if(found?.previewId!==p[1])return {rowCount:0,rows:[]};
    state.settings.set(p[0],JSON.parse(p[2]));return {rowCount:1,rows:[{}]};
  }
  if(q.includes("ARRAY['invoices'")){
    const entry=found?.invoices?.[Number(p[2])];
    if(entry?.state!=="status_queued")return {rowCount:0,rows:[]};
    found.invoices[Number(p[2])]=JSON.parse(p[1]);return {rowCount:1,rows:[{}]};
  }
  if (q.startsWith("SELECT 1")) return {rowCount:found ? 1 : 0, rows:found ? [{}] : []};
  if (q.startsWith("INSERT")) {
    if (found) return {rowCount:0,rows:[]};
    state.settings.set(p[0],JSON.parse(p[1])); return {rowCount:1,rows:[{key:p[0]}]};
  }
  if (q.startsWith("DELETE")) {
    if (found?.previewId===p[1]) { state.settings.delete(p[0]); return {rowCount:1,rows:[{key:p[0]}]}; }
    return {rowCount:0,rows:[]};
  }
  if (q.startsWith("UPDATE") && q.includes("RETURNING value")) {
    if (!found || found.actor!==p[1] || found.state!=="preview" || found.configHash!==p[2] || Date.parse(found.expiresAt)<=Date.now()) return {rowCount:0,rows:[]};
    found.state="applying"; found.worker=p[3]; return {rowCount:1,rows:[{value:copy(found)}]};
  }
  if (q.startsWith("UPDATE")) {state.settings.set(p[0],JSON.parse(p[1]));return {rowCount:1,rows:[]};}
  if(q.startsWith("SELECT value")) return {rows:[...state.settings.values()].filter((v:any)=>v.runId===p[1]).map(value=>({value:copy(value)}))};
  throw Error("Unexpected SQL "+q);
}, connect:async()=>({query:pool.query,release:()=>{}})};
export const db = {select:(shape:any)=> {
  const result = () => shape?.job ? [{job:copy(state.job),dryRun:state.dryRun}] :
    shape?.id ? (state.active ? [{id:"active"}] : []) : [copy(state.latest ?? state.job)];
  const chain:any = {from:()=>chain,innerJoin:()=>chain,where:()=>chain,orderBy:()=>chain,limit:()=>chain,
    then:(yes:any,no:any)=>Promise.resolve(result()).then(yes,no)};
  return chain;
}};
export const getAutoPrintConfig = async()=>copy(state.config);
export const getPrintavoClient = ()=>({query:async()=>({invoice:copy(state.node)})});
export const fetchLiveOrderStatus = async()=>copy(state.live);
export const liveCategories = async()=>[{id:"cat",name:"Screen Printing"}];
export const previewReview = async(_actor:string,selections:any[])=>{
  const id=`review-${state.nextReview++}`;
  state.reviews.set(id,{id,state:"preview",snapshot:{lines:selections.map(s=>({orderId:s.orderId,lineItemId:s.lineItemId,eligible:true,recommendedCategoryId:"cat",recommendedCategoryName:"Screen Printing"}))},results:[]});
  state.lastReviewLines=selections.map(s=>s.lineItemId);
  return {previewId:id,lines:selections.map(()=>({eligible:true,statusId:state.live.statusId}))};
};
export const commitReview = async(_actor:string,id:string)=>{
  state.categoryCalls++;
  const review=state.reviews.get(id); review.state="committing";
  const results:any[]=[];
  for(const line of review.snapshot.lines){
    const outcome=state.outcomes[line.lineItemId]??(state.unknown?"unknown":"updated");
    state.categoryWrites=[...(state.categoryWrites??[]),line.lineItemId];
    state.claims.set(line.lineItemId,{line_item_id:line.lineItemId,review_id:id,state:"in_flight"});
    if(state.commitGate)await state.commitGate; // simulated restart: never resolves past here
    state.claims.get(line.lineItemId).state=outcome==="updated"?"updated":"unknown";
    if(outcome==="updated")state.node.lineItemGroups.nodes[0].lineItems.nodes.find((l:any)=>l.id===line.lineItemId).category={id:"cat",name:"Screen Printing"};
    results.push({orderId:"invoice",lineItemId:line.lineItemId,outcome,message:"fixture"});
  }
  review.state="complete";review.results=results;
  return {results};
};
export const startPqStatusJob = async(trigger:any,inputs:any)=>{
  state.statusCalls++;state.statusInputs=inputs;
  if(state.statusLost)throw Error("connection reset while starting status job");
  state.live.statusId="target";
  return {status:"started",job:{id:"status-job"}};
};
export const getPqStatusJob = async()=>state.statusJob??({id:"status-job",status:"success",lines:[{orderId:"invoice",status:"done"}]});
