#!/usr/bin/env node
/**
 * Compare the current two-scan Manager action path with a fused pass that
 * derives Results/Leads while accumulating all source action totals.
 */
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

const MONTHS=12, OBJECTS=10_001, ROWS=OBJECTS*MONTHS;
const MESSAGE_PRIORITY=[
 "onsite_conversion.messaging_conversation_started_7d",
 "messaging_conversation_started_7d",
 "onsite_conversion.messaging_conversation_started",
 "messaging_conversation_started"
];
const LEAD_PRIORITY=[
 "lead","onsite_conversion.lead_grouped","onsite_conversion.lead",
 "offsite_conversion.fb_pixel_lead"
];
const ACTION_TYPES=[
 ...MESSAGE_PRIORITY,...LEAD_PRIORITY,"post_engagement","post_save",
 "purchase","landing_page_view","mobile_app_install","add_to_cart",
 "comment","post_reaction","video_view","link_click"
];
const ACTION_PRIORITY_INDEX=new Map([
 ...MESSAGE_PRIORITY.map((key,index)=>[key,index]),
 ...LEAD_PRIORITY.map((key,index)=>[key,index+4])
]);
const WARMUPS=2,RUNS=9;
const hasOwn=(object,key)=>Object.prototype.hasOwnProperty.call(object,key);

function makeRows(){
 return Array.from({length:ROWS},(_,index)=>{
  const objectId=index%OBJECTS,month=Math.floor(index/OBJECTS);
  const row={
   campaign_id:"campaign-"+objectId,
   account_currency:index%211===0?"USD":"VND",
   spend:(objectId+5)*(month+3),
   impressions:(objectId+7)*(month+11),
   clicks:(objectId+3)*(month+2),
   message_results:index%17,lead_results:index%13,
   action_totals:null,raw_insights:null
  };
  if(index%5!==0){
   const totals={},count=3+(index*7)%10,first=(index*5)%ACTION_TYPES.length;
   for(let offset=0;offset<count;offset++){
    const type=ACTION_TYPES[(first+offset*3)%ACTION_TYPES.length];
    totals[type]=(index+offset*19)%37===0?0:((index*11+offset*17)%9001)/10;
   }
   row.action_totals=totals;
  }else{
   const actions=[],count=6+(index%9);
   for(let offset=0;offset<count;offset++){
    const type=ACTION_TYPES[(index*3+offset*5)%ACTION_TYPES.length];
    actions.push({action_type:type,value:(index+offset*13)%29===0?0:String((index*7+offset*11)%1001)});
   }
   actions.push({action_type:MESSAGE_PRIORITY[index%4],value:"0"});
   actions.push({action_type:LEAD_PRIORITY[(index+1)%4],value:"2"});
   row.raw_insights={actions};
  }
  return row;
 });
}
const rows=makeRows();

function preferredValueFromTotals(totals,priority){
 for(const key of priority)if(hasOwn(totals,key))return Number(totals[key])||0;
 return null;
}
function getPreferredRawActions(actions,target){
 target.results=null;target.lead_results=null;
 if(!Array.isArray(actions)||actions.length===0)return target;
 let values=target.actionPriorityValues;
 if(!values)values=target.actionPriorityValues=new Float64Array(8);
 else values.fill(0);
 let mask=0;
 for(const action of actions){
  if(!action||action.action_type==null)continue;
  const slot=ACTION_PRIORITY_INDEX.get(action.action_type);
  if(slot===undefined)continue;
  values[slot]+=Number(action.value)||0;mask|=1<<slot;
 }
 for(let i=0;i<4;i++)if(mask&(1<<i)){target.results=values[i];break;}
 for(let i=4;i<8;i++)if(mask&(1<<i)){target.lead_results=values[i];break;}
 return target;
}
function getMetricValuesLegacy(row,target){
 const totals=row.action_totals;
 if(totals&&typeof totals==="object"&&!Array.isArray(totals)){
  target.results=preferredValueFromTotals(totals,MESSAGE_PRIORITY);
  target.lead_results=preferredValueFromTotals(totals,LEAD_PRIORITY);
 }else getPreferredRawActions(row.raw_insights?.actions,target);
 if(target.results===null)target.results=Number(row.message_results??row.results)||0;
 if(target.lead_results===null)target.lead_results=Number(row.lead_results)||0;
}
function createSummary(){
 return {spend:Object.create(null),impressions:0,clicks:0,results:0,leads:0,groups:new Map()};
}
function createGroup(){return{spend:0,impressions:0,clicks:0,results:0,leads:0,actionTotals:null};}
function addSourceActionsLegacy(group,row){
 const totals=row.action_totals;let target=group.actionTotals;
 if(totals&&typeof totals==="object"&&!Array.isArray(totals)){
  for(const type of Object.keys(totals)){
   if(!target)target=group.actionTotals=Object.create(null);
   target[type]=(target[type]||0)+(Number(totals[type])||0);
  }
 }else{
  const actions=row.raw_insights?.actions;
  if(Array.isArray(actions))for(const action of actions){
   if(!action||action.action_type==null)continue;
   if(!target)target=group.actionTotals=Object.create(null);
   const type=String(action.action_type);
   target[type]=(target[type]||0)+(Number(action.value)||0);
  }
 }
}
function updateKpis(summary,row,metrics){
 const spend=Number(row.spend)||0,impressions=Number(row.impressions)||0,clicks=Number(row.clicks)||0;
 const currency=row.account_currency||"UNKNOWN";
 summary.spend[currency]=(summary.spend[currency]||0)+spend;
 summary.impressions+=impressions;summary.clicks+=clicks;
 summary.results+=metrics.results;summary.leads+=metrics.lead_results;
}
function buildLegacy(){
 const summary=createSummary(),metrics={results:0,lead_results:0};
 for(const row of rows){
  getMetricValuesLegacy(row,metrics);updateKpis(summary,row,metrics);
  let group=summary.groups.get(row.campaign_id);
  if(!group){group=createGroup();summary.groups.set(row.campaign_id,group);}
  group.spend+=Number(row.spend)||0;group.impressions+=Number(row.impressions)||0;
  group.clicks+=Number(row.clicks)||0;group.results+=metrics.results;group.leads+=metrics.lead_results;
  addSourceActionsLegacy(group,row);
 }
 return summary;
}
function resolvePriorityValues(target,mask){
 target.results=null;target.lead_results=null;
 const values=target.actionPriorityValues;
 for(let i=0;i<4;i++)if(mask&(1<<i)){target.results=values[i];break;}
 for(let i=4;i<8;i++)if(mask&(1<<i)){target.lead_results=values[i];break;}
}
function addSourceActionsAndMetricsFused(group,row,target){
 target.results=null;target.lead_results=null;
 let priorityValues=target.actionPriorityValues;
 if(!priorityValues)priorityValues=target.actionPriorityValues=new Float64Array(8);
 else priorityValues.fill(0);
 let mask=0,actionTarget=group.actionTotals;
 const totals=row.action_totals;
 if(totals&&typeof totals==="object"&&!Array.isArray(totals)){
  for(const type of Object.keys(totals)){
   const value=Number(totals[type])||0;
   if(!actionTarget)actionTarget=group.actionTotals=Object.create(null);
   actionTarget[type]=(actionTarget[type]||0)+value;
   const slot=ACTION_PRIORITY_INDEX.get(type);
   if(slot!==undefined){priorityValues[slot]=value;mask|=1<<slot;}
  }
 }else{
  const actions=row.raw_insights?.actions;
  if(Array.isArray(actions))for(const action of actions){
   if(!action||action.action_type==null)continue;
   const type=String(action.action_type),value=Number(action.value)||0;
   if(!actionTarget)actionTarget=group.actionTotals=Object.create(null);
   actionTarget[type]=(actionTarget[type]||0)+value;
   const slot=ACTION_PRIORITY_INDEX.get(type);
   if(slot!==undefined){priorityValues[slot]+=value;mask|=1<<slot;}
  }
 }
 resolvePriorityValues(target,mask);
 if(target.results===null)target.results=Number(row.message_results??row.results)||0;
 if(target.lead_results===null)target.lead_results=Number(row.lead_results)||0;
}
function buildFused(){
 const summary=createSummary(),metrics={results:0,lead_results:0};
 for(const row of rows){
  let group=summary.groups.get(row.campaign_id);
  if(!group){group=createGroup();summary.groups.set(row.campaign_id,group);}
  addSourceActionsAndMetricsFused(group,row,metrics);
  updateKpis(summary,row,metrics);
  group.spend+=Number(row.spend)||0;group.impressions+=Number(row.impressions)||0;
  group.clicks+=Number(row.clicks)||0;group.results+=metrics.results;group.leads+=metrics.lead_results;
 }
 return summary;
}
function snapshot(summary){
 return{
  kpis:{spend:Object.entries(summary.spend).sort(),impressions:summary.impressions,clicks:summary.clicks,results:summary.results,leads:summary.leads},
  groups:[...summary.groups].map(([id,row])=>[id,row.spend,row.impressions,row.clicks,row.results,row.leads,Object.entries(row.actionTotals||{}).sort()])
 };
}
function median(values){return [...values].sort((a,b)=>a-b)[Math.floor(values.length/2)];}
const expected=buildLegacy(),candidate=buildFused();
assert.deepEqual(snapshot(candidate),snapshot(expected),"fused path must preserve KPI and action aggregation");
const timings={two_scan:[],fused:[]};
for(let run=0;run<WARMUPS+RUNS;run++){
 const strategies=run%2===0?[["two_scan",buildLegacy],["fused",buildFused]]:[["fused",buildFused],["two_scan",buildLegacy]];
 for(const[name,fn]of strategies){
  const started=performance.now(),result=fn(),elapsed=performance.now()-started;
  assert.deepEqual(snapshot(result),snapshot(expected));
  if(run>=WARMUPS)timings[name].push(elapsed);
 }
}
const oldMedian=median(timings.two_scan),fusedMedian=median(timings.fused);
console.log(JSON.stringify({
 benchmark:"ads_manager_fused_action_metrics_and_accumulation",
 source_rows:ROWS,unique_objects:OBJECTS,monthly_partitions:MONTHS,
 action_types:ACTION_TYPES.length,
 normalized_action_totals_rows:rows.filter(row=>row.action_totals).length,
 legacy_raw_actions_rows:rows.filter(row=>!row.action_totals).length,
 runs_per_strategy:RUNS,warmup_runs:WARMUPS,
 median_ms:{two_scans:Number(oldMedian.toFixed(2)),fused_single_pass:Number(fusedMedian.toFixed(2))},
 elapsed_reduction_percent:Number(((1-fusedMedian/oldMedian)*100).toFixed(1)),
 exact_kpi_and_aggregate_match:true,
 scope_note:"Synthetic JavaScript CPU benchmark over prebuilt source rows; excludes JSON parsing, browser render, network and live Meta API timing."
},null,2));
