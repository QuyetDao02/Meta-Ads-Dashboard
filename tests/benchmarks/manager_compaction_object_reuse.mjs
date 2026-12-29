#!/usr/bin/env node
/**
 * Compare the current always-copy monthly row projection with a safe reuse path.
 * The candidate returns the parsed row itself when every own field is already
 * whitelisted, and reuses raw_insights when it is already compact.
 */
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

const ROWS=120_060;
const WARMUPS=2;
const RUNS=7;
const SOURCE_FIELDS=new Set([
 "account_id","account_name","account_currency","level",
 "campaign_id","campaign_name","adset_id","adset_name",
 "ad_id","ad_name","date_start","date_stop",
 "spend","impressions","clicks",
 "message_results","results","lead_results","action_totals",
 "frequency","cost_per_thruplay","result_type","actions",
 "ctr","cpc","cpm","reach",
 "unique_clicks","inline_link_clicks","inline_link_click_ctr",
 "cost_per_inline_link_click","outbound_clicks","outbound_clicks_ctr",
 "cost_per_outbound_click",
 "video_play_actions","video_30_sec_watched_actions",
 "video_p25_watched_actions","video_p50_watched_actions",
 "video_p75_watched_actions","video_p95_watched_actions",
 "video_p100_watched_actions","purchase_roas","quality_ranking",
 "engagement_rate_ranking","conversion_rate_ranking"
]);
const RAW_FIELDS=new Set([
 "actions","video_play_actions","video_30_sec_watched_actions",
 "video_p25_watched_actions","video_p50_watched_actions",
 "video_p75_watched_actions","video_p95_watched_actions",
 "video_p100_watched_actions","quality_ranking",
 "engagement_rate_ranking","conversion_rate_ranking","purchase_roas"
]);
const hasOwn=(object,key)=>Object.prototype.hasOwnProperty.call(object,key);

function makeRows(){
 return Array.from({length:ROWS},(_,index)=>{
  const row={
   account_id:"100001",account_name:"Synthetic account",account_currency:"VND",
   level:"campaign",campaign_id:"600000000000"+(index%10_001),
   campaign_name:"Synthetic Campaign "+(index%10_001),
   date_start:"2026-01-01",date_stop:"2026-01-01",
   spend:index%10_000,impressions:index%50_000,clicks:index%500,
   action_totals:{lead:index%7,post_engagement:index%11,landing_page_view:index%5},
   frequency:1.2,cost_per_thruplay:1500,result_type:"lead",
   unique_clicks:index%300,inline_link_clicks:index%250,
   outbound_clicks:index%150,ctr:2.3,cpc:1200,cpm:3500
  };
  // About 18% of rows have an extra top-level field; other rows can be reused.
  if(index%11===0||index%17===0)row.internal_debug={discard:true,index};
  if(index%23===0)row.account_unknown="discard";
  if(index%5===0){
   row.raw_insights={
    actions:[{action_type:"lead",value:String(index%7)}],
    video_play_actions:[{action_type:"video_view",value:String(index%100)}],
    purchase_roas:[{action_type:"omni_purchase",value:String(1+index%4)}]
   };
  }else if(index%7===1){
   // Some raw objects contain an unneeded key and need a filtered copy.
   row.raw_insights={
    actions:[{action_type:"lead",value:String(index%7)}],
    purchase_roas:[{action_type:"omni_purchase",value:String(1+index%4)}],
    unneeded:{payload:"discard"}
   };
  }else if(index%19===0){
   // Some raw objects contain no supported keys and must be dropped entirely.
   row.raw_insights={unneeded:{payload:"discard"}};
  }
  return row;
 });
}

function compactAlwaysCopy(row){
 if(!row||typeof row!=="object")return row;
 const compact={};
 for(const key in row){
  if(hasOwn(row,key)&&SOURCE_FIELDS.has(key))compact[key]=row[key];
 }
 const rawInsights=row.raw_insights;
 if(rawInsights&&typeof rawInsights==="object"&&!Array.isArray(rawInsights)){
  const raw={};let found=false;
  for(const key in rawInsights){
   if(hasOwn(rawInsights,key)&&RAW_FIELDS.has(key)){raw[key]=rawInsights[key];found=true;}
  }
  if(found)compact.raw_insights=raw;
 }
 return compact;
}

function compactReuseCleanObjects(row,stats){
 if(!row||typeof row!=="object")return row;
 let needsTopLevelCopy=false;
 for(const key in row){
  if(!hasOwn(row,key)||key==="raw_insights") {
   if(!hasOwn(row,key))needsTopLevelCopy=true;
   continue;
  }
  if(!SOURCE_FIELDS.has(key)){needsTopLevelCopy=true;break;}
 }
 let compact=row;
 if(needsTopLevelCopy){
  compact={};
  stats.newTopLevelObjects++;
  for(const key in row){
   if(hasOwn(row,key)&&SOURCE_FIELDS.has(key))compact[key]=row[key];
  }
 }

 const rawInsights=row.raw_insights;
 if(rawInsights&&typeof rawInsights==="object"&&!Array.isArray(rawInsights)){
  let hasUnknown=false,hasAllowed=false;
  for(const key in rawInsights){
   if(!hasOwn(rawInsights,key)){hasUnknown=true;continue;}
   if(RAW_FIELDS.has(key))hasAllowed=true;
   else hasUnknown=true;
  }
  if(!hasAllowed){
   delete compact.raw_insights;
  }else if(!hasUnknown){
   // The source JSON row is privately owned until this function completes.
   // Reusing this already-compact nested object does not expose shared state.
   compact.raw_insights=rawInsights;
   stats.reusedRawInsights++;
  }else{
   const raw={};
   for(const key in rawInsights){
    if(hasOwn(rawInsights,key)&&RAW_FIELDS.has(key))raw[key]=rawInsights[key];
   }
   compact.raw_insights=raw;
   stats.newRawInsights++;
  }
 }else{
  delete compact.raw_insights;
 }
 return compact;
}

function assertEquivalent(actual,expected,index){
 const actualKeys=Object.keys(actual).sort(),expectedKeys=Object.keys(expected).sort();
 assert.deepEqual(actualKeys,expectedKeys,"top-level keys row "+index);
 for(const key of expectedKeys){
  if(key!=="raw_insights"){
   assert.strictEqual(actual[key],expected[key],key+" row "+index);
   continue;
  }
  const actualRaw=actual.raw_insights,expectedRaw=expected.raw_insights;
  const actualRawKeys=Object.keys(actualRaw).sort(),expectedRawKeys=Object.keys(expectedRaw).sort();
  assert.deepEqual(actualRawKeys,expectedRawKeys,"raw keys row "+index);
  for(const rawKey of expectedRawKeys){
   assert.strictEqual(actualRaw[rawKey],expectedRaw[rawKey],rawKey+" row "+index);
  }
 }
}

function median(values){
 const sorted=[...values].sort((a,b)=>a-b);
 return sorted[Math.floor(sorted.length/2)];
}

const timings={always_copy:[],reuse_clean_objects:[]};
const allocationCounts={always_copy:[],reuse_clean_objects:[]};
for(let run=0;run<WARMUPS+RUNS;run++){
 const strategies=run%2===0?["always_copy","reuse_clean_objects"]:["reuse_clean_objects","always_copy"];
 for(const strategy of strategies){
  const rows=makeRows();
  const expected=rows.map(compactAlwaysCopy);
  const originalRows=rows.slice();
  const stats={newTopLevelObjects:0,newRawInsights:0,reusedRawInsights:0};
  const started=performance.now();
  for(let index=0;index<rows.length;index++){
   rows[index]=strategy==="always_copy"
    ?compactAlwaysCopy(rows[index])
    :compactReuseCleanObjects(rows[index],stats);
  }
  const elapsed=performance.now()-started;
  for(let index=0;index<rows.length;index++)assertEquivalent(rows[index],expected[index],index);
  if(strategy==="always_copy"){
   assert.equal(rows.every((row,index)=>row!==originalRows[index]),true);
   allocationCounts[strategy].push({newTopLevelObjects:rows.length,newRawInsights:expected.filter(row=>row.raw_insights).length,reusedRawInsights:0});
  }else{
   allocationCounts[strategy].push(stats);
   assert.ok(stats.newTopLevelObjects<rows.length);
  }
  if(run>=WARMUPS)timings[strategy].push(elapsed);
 }
}
const oldMedian=median(timings.always_copy);
const newMedian=median(timings.reuse_clean_objects);
const avg=key=>Math.round(allocationCounts.reuse_clean_objects.reduce((sum,item)=>sum+item[key],0)/allocationCounts.reuse_clean_objects.length);
console.log(JSON.stringify({
 benchmark:"monthly_json_compaction_reuse_clean_objects",
 source_rows:ROWS,
 distribution:"mostly allowlisted top-level records; 18% contain extra top-level keys; raw_insights range from already-clean to unsupported-only",
 runs_per_strategy:RUNS,warmup_runs:WARMUPS,
 median_ms:{always_copy:Number(oldMedian.toFixed(2)),reuse_clean_objects:Number(newMedian.toFixed(2))},
 elapsed_reduction_percent:Number(((1-newMedian/oldMedian)*100).toFixed(1)),
 average_candidate_allocations_per_run:{
  new_top_level_objects:avg("newTopLevelObjects"),
  new_raw_insights_objects:avg("newRawInsights"),
  reused_clean_raw_insights:avg("reusedRawInsights")
 },
 exact_compacted_keys_and_values:true,
 input_ownership_note:"The candidate reuses/mutates only row objects freshly returned by JSON.parse inside loadAccountMonth, before they enter shared cache state. Any object with inherited or unsupported enumerable fields is copied/filtered.",
 scope_note:"Synthetic JavaScript CPU benchmark of compaction only; excludes JSON.parse, network, browser rendering and live Meta payload distribution."
},null,2));
