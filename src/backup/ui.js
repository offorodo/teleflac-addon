// Dashboard section "Backup & recovery". Spliced into the manager page: no backticks, no dollar-brace and no
// backslashes inside the markup or script below. All dynamic text goes through textContent (never innerHTML).
//
// Layout, top to bottom: 1 Backup health · 2 Backup progress · 3 Main controls · 4 Automatic backup settings ·
// 5 Snapshots & recovery · 6 Backup activity · 7 Advanced diagnostics (collapsed; holds the technical detail and
// the dangerous Reset action). Every control, endpoint, confirmation and diagnostic that existed before is still here.
const tabButton = '<button class="tab" data-tab="backup">Backup & recovery</button>';

const overviewHtml = `
<div class="card panel ovcard" id="backupOverview" aria-label="Backup and recovery overview"><div class="ovhead"><div><strong>Backup &amp; recovery<button type="button" class="info" aria-label="More information" aria-expanded="false" data-info="How much of your music is safely copied to the private archive.">i</button></strong></div><span id="bkOverviewStatus" class="ovpill tone-idle">Loading…</span></div>
<div><div class="ovbig" id="bkOverviewVerified">—</div><div class="ovbiglabel">Archive variants verified and safe <span id="bkOverviewOf"></span></div></div>
<div><div class="ovhead" style="align-items:center"><span class="sub">Archive scan progress</span><strong id="bkOverviewScanPct">—</strong></div><div class="ovbar" role="progressbar" aria-label="Archive scan progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" id="bkOverviewBar"><i style="width:0%"></i></div></div>
<div class="ovstats"><div class="ovstat"><b id="bkOverviewCount">—</b><span>Archive variants</span><small>indexed in the archive</small></div><div class="ovstat"><b id="bkOverviewMissing">—</b><span>Missing</span><small>gone from the archive</small></div><div class="ovstat"><b id="bkOverviewWaiting">—</b><span>Waiting</span><small>in the transfer queue</small></div><div class="ovstat"><b id="bkOverviewFailed">—</b><span>Failed</span><small>need a retry</small></div></div>
<div class="ovrows"><div class="ovrow"><span>Last successful backup</span><strong id="bkOverviewLast">—</strong></div><div class="ovrow"><span>Latest verified snapshot</span><strong id="bkOverviewSnapshot">—</strong></div><div class="ovrow"><span>Recovery</span><strong id="bkOverviewRecovery">—</strong></div></div>
<div class="hint" id="bkOverviewNote">Backup status will appear here. A song saved as FLAC and MP3 counts as two variants.</div>
<div class="ovlinks"><button class="quiet" data-goto="backup">Open Backup &amp; Recovery →</button></div></div>`;

const sectionHtml = `
<section id="backup" class="view"><div class="sectionhead"><div><strong>Backup &amp; recovery<button type="button" class="info" aria-label="More information" aria-expanded="false" data-info="Keeps your music in a private archive channel and saves daily snapshots of your indexes so you can recover.">i</button></strong></div><button id="bkRefresh" class="quiet">↻ Refresh</button></div>

<div class="card section ovcard" id="bkHealth"><div class="ovhead"><div><strong>1 · Backup health<button type="button" class="info" aria-label="More information" aria-expanded="false" data-info="Each number counts something different, so none of them are added together. Verified = confirmed safe in the archive. Missing = was in the archive but has been deleted. Waiting = queued to be copied. Failed = copy attempts that need a retry.">i</button></strong><p class="sub" id="bkHealthWhy">Loading backup status…</p></div><span id="bkHealthPill" class="ovpill tone-idle">Loading…</span></div>
<div id="bkBanner" class="ovhelp" hidden></div>
<div class="ovstats" id="bkHealthGrid"></div>
<div class="ovrows"><div class="ovrow"><span>Last successful backup</span><strong id="bkLastBackup">—</strong></div><div class="ovrow"><span>Next backup window</span><strong id="bkNextWindow">—</strong></div></div>
</div>

<div class="card section"><div class="sectionhead"><div><strong>2 · Backup progress</strong></div></div><div id="bkProgress"><div class="ovloading">Loading progress…</div></div><div id="bkReconHelp" class="ovhelp" hidden>TeleFLAC checks the main library against the archive and identifies anything still missing or incomplete.</div></div>

<div class="card section"><strong>3 · Main backup controls<button type="button" class="info" aria-label="More information" aria-expanded="false" data-info="Only the actions that make sense right now are shown. While something is running, the buttons that would start more work are switched off.">i</button></strong>
<div class="bkctl" style="margin-top:12px">
<div id="bkBoxScan"><button id="bkScan">Scan archive</button><p>Check the private Telegram archive for stored music.</p></div>
<div id="bkBoxCompare"><button id="bkCompare">Find missing music</button><p>Compare the main library with the backup archive and queue what is missing.</p></div>
<div id="bkBoxPause"><button id="bkPause">Pause backup</button><p>Stop copying music until you resume. Nothing is lost.</p></div>
<div id="bkBoxResume" hidden><button id="bkResume" class="primary">Resume backup</button><p>Start copying music again.</p></div>
<div id="bkBoxRetry" hidden><button id="bkRetry">Retry failed transfers</button><p>Try transferring failed files again.</p></div>
</div>
<div class="toolbar" style="margin-top:12px"><span id="bkCtlStatus" class="status" role="status" aria-live="polite"></span></div><div id="bkCtlHint" class="sub"></div></div>

<div class="card section"><strong>4 · Snapshots &amp; recovery</strong>
<div class="bkexplain"><div><b>Archive</b><br>Stores the actual audio files in your private Telegram archive channel.</div><div><b>Snapshot</b><br>Stores the index data (the list of what is where) that TeleFLAC needs to recover after a restart or wipe.</div></div>
<div id="bkSnapGrid" class="ovstats"></div><div id="bkSnapEmpty" class="ovempty" hidden></div>
<div class="toolbar" style="margin-top:14px"><button id="bkSnap" class="primary">Create both snapshots now</button><button id="bkRestore" class="danger">Restore from snapshot…</button><span id="bkSnapStatus" class="status" role="status" aria-live="polite"></span></div>
<p class="sub">Creating snapshots exports records TeleFLAC already has. It does not rescan Telegram. <b>Restore</b> replaces the current backup index and queue with the newest valid snapshot, then rescans the archive. It does not touch Telegram messages or the main index, and always asks you to confirm first.</p>
<details class="section"><summary class="sub" style="cursor:pointer">View snapshot history</summary><div id="bkSnapHistory"></div></details></div>

<div class="card section"><strong>5 · Automatic backup settings<button type="button" class="info" aria-label="More information" aria-expanded="false" data-info="TeleFLAC automatically checks for missing music and backs it up during your selected schedule.">i</button></strong>
<div class="tmp-form" style="margin-top:10px">
<div><label class="label" for="bkArchive">Archive Telegram channel</label><input id="bkArchive" class="input" maxlength="200" placeholder="-1001234567890 or @username or t.me link"><div class="fielderr" id="bkArchiveErr"></div></div>
<div><label class="label" for="bkSnapChan">Shared snapshot destination channel</label><input id="bkSnapChan" class="input" maxlength="200" placeholder="-1009876543210 (must differ from the archive)"><div class="fielderr" id="bkSnapChanErr"></div></div>
<div><label class="label" for="bkTz">Timezone</label><input id="bkTz" class="input" maxlength="64" placeholder="Asia/Kathmandu"><div class="fielderr" id="bkTzErr"></div></div>
<div class="toolbar" style="align-items:start"><div style="flex:1"><label class="label" for="bkStart">Backup window start</label><input id="bkStart" class="input" maxlength="5" placeholder="00:00"><div class="fielderr" id="bkStartErr"></div></div><div style="flex:1"><label class="label" for="bkEnd">Backup window end</label><input id="bkEnd" class="input" maxlength="5" placeholder="06:00"><div class="fielderr" id="bkEndErr"></div></div></div>
</div>
<p class="sub">Defaults: Asia/Kathmandu, 00:00 to 06:00. Both channels must be private channels the TeleFLAC Telegram account can post in. Saving checks this with Telegram.</p>
<div class="toolbar" style="margin-top:8px"><button id="bkSave" class="primary">Save settings</button><span id="bkSaveStatus" class="status" role="status" aria-live="polite"></span></div></div>

<div class="card section"><div class="sectionhead"><div><strong>6 · Backup activity<button type="button" class="info" aria-label="More information" aria-expanded="false" data-info="What happened recently, newest first. Kept while the service is running.">i</button></strong></div><div class="toolbar"><select id="bkLevel" class="input" style="width:150px" aria-label="Filter backup activity"><option value="">All events</option><option value="error">Errors</option><option value="warn">Warnings</option></select></div></div><div id="bkEvents"><div class="ovloading">Loading activity…</div></div></div>

<details class="card section bkadv" id="bkAdvanced"><summary>7 · Advanced diagnostics</summary>

<strong>FloodWait and memory protection</strong><div id="bkFloodGrid" class="tmp-grid"></div>
<strong>Archive index</strong><div id="bkArchiveGrid" class="tmp-grid"></div>
<strong>Reconciliation (main index vs archive)</strong><div id="bkReconGrid" class="tmp-grid"></div>
<strong>Backup queue</strong><div id="bkActGrid" class="tmp-grid"></div><div id="bkCurrent" class="sub"></div>
<strong>Timing and estimates</strong><div id="bkEtaGrid" class="tmp-grid"></div><div id="bkEtaNote" class="sub"></div>
<strong>Recovery internals</strong><div id="bkRecoveryGrid" class="tmp-grid"></div>
<strong>Failed jobs and retries</strong><div id="bkFailed"><div class="sub">No failed jobs.</div></div>
<strong>Recent errors and warnings</strong><div id="bkErrors"><div class="sub">None.</div></div>
<strong>Technical activity log</strong><div id="bkTech" class="activity"></div>
<div class="bkdanger"><strong>Danger zone</strong><p class="sub">Reset clears the backup index and queue so the archive must be scanned again. It does not delete Telegram messages or touch the main index. You will be asked to confirm.</p><button id="bkReset" class="danger">Reset backup index…</button></div></details>
</section>`;

const js = `
(function(){
var BK={st:null,busy:false,lock:false};
function el(tag,props,kids){var n=document.createElement(tag);if(props)for(var k in props){var v=props[k];if(v==null)continue;if(k==="text")n.textContent=v;else if(k==="class")n.className=v;else if(k.slice(0,2)==="on")n[k]=v;else n.setAttribute(k,v)}(kids||[]).forEach(function(c){if(c!=null)n.appendChild(typeof c==="string"?document.createTextNode(c):c)});return n}
function jpost(path,body){return api("backup/"+path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body||{})})}
function when(ms){return ms?new Date(ms).toLocaleString():"never"}
function dur(ms){if(ms==null)return "unknown";var s=Math.round(ms/1000);if(s<60)return s+"s";var m=Math.round(s/60);if(m<90)return m+" min";var h=Math.floor(m/60);if(h<48)return h+" h "+(m%60)+" min";return Math.round(h/24)+" days"}
function stat(label,value,sub){return el("div",{class:"tmp-stat"},[el("b",{text:String(value)}),el("span",{text:label+(sub?" · "+sub:"")})])}
function fill(id,rows){var g=$(id);g.textContent="";rows.forEach(function(r){g.appendChild(stat(r[0],r[1],r[2]))})}
function big(label,value,note){return el("div",{class:"ovstat"},[el("b",{text:String(value)}),el("span",{text:label}),note?el("small",{text:note}):null])}
function fillBig(id,rows){var g=$(id);g.textContent="";rows.forEach(function(r){g.appendChild(big(r[0],r[1],r[2]))})}
function set(id,v){var n=$(id);if(n)n.textContent=v}
function pbar(percent,label){var p=Math.max(0,Math.min(100,Number(percent)||0));return el("div",{class:"ovbar",role:"progressbar","aria-label":label,"aria-valuemin":"0","aria-valuemax":"100","aria-valuenow":String(p)},[el("i",{style:"width:"+p+"%"})])}
function gateText(g){if(!g)return "Ready to transfer";var m={not_configured:"Archive channel not configured",paused:"Paused by you",awaiting_scan:"Waiting for the initial archive scan to finish",blocked:"Blocked: "+(g.reason||""),floodwait:"Telegram asked TeleFLAC to wait: resumes in "+dur(g.waitMs),waiting_window:"Waiting for the backup window (opens in "+dur(g.opensInMs)+")",memory_pause:"Paused to protect memory",yielding_to_playback:"Yielding to active playback"};return m[g.state]||g.state}

/* One place decides the overall state, so the Overview card and this tab can never disagree. */
function bkState(st){
  var a=st.archive||{},act=st.activity||{},gate=st.gate||{},snap=st.snapshots||{},rec=snap.recovery||{};
  if(st.initializationError)return {tone:"bad",label:"Startup issue",why:"Backup data is available, but startup did not finish: "+st.initializationError};
  if(st.initializing)return {tone:"run",label:"Connecting",why:"Backup data is loading while TeleFLAC connects to Telegram. Existing backup counts and progress remain available."};
  if(!st.configured)return {tone:"warn",label:"Needs attention",why:"Backup is not set up yet. Add the archive channel in Automatic backup settings below."};
  if(gate.state==="paused")return {tone:"pause",label:"Paused",why:"Backups are paused. Press Resume backup when you want copying to continue."};
  if(gate.state==="blocked")return {tone:"bad",label:"Needs attention",why:"Telegram refused a transfer ("+(gate.reason||"unknown reason")+"). Check the archive channel and the account's permission to post there."};
  if(a.scanError)return {tone:"bad",label:"Needs attention",why:"The last archive scan failed: "+a.scanError};
  if(rec.status==="failed"||rec.error)return {tone:"bad",label:"Needs attention",why:"The last recovery did not finish: "+(rec.error||"see Advanced diagnostics")};
  if(st.task)return {tone:"run",label:"Running",why:"Working now: "+String(st.task).replace(/_/g," ")+"."};
  if(st.memory&&st.memory.level==="critical")return {tone:"wait",label:"Waiting",why:"Backups are paused briefly to protect memory."};
  if(gate.state==="floodwait"||gate.state==="waiting_window"||gate.state==="yielding_to_playback"||gate.state==="awaiting_scan"){
    if(gate.state!=="awaiting_scan"||(act.queued||0)>0)return {tone:"wait",label:"Waiting",why:gateText(gate)+"."}}
  if((act.failed||0)>0)return {tone:"warn",label:"Needs attention",why:num(act.failed)+" transfer(s) failed. Use Retry failed transfers, or look at Advanced diagnostics for the reason."};
  if(a.scanStatus!=="complete")return {tone:"warn",label:"Needs attention",why:"The archive has not been scanned yet. Press Scan archive."};
  if((act.queued||0)>0)return {tone:"wait",label:"Waiting",why:num(act.queued)+" file(s) are queued and will be copied during the backup window."};
  if((a.missing||0)>0)return {tone:"warn",label:"Needs attention",why:num(a.missing)+" variant(s) are missing from the archive and none are queued. Press Find missing music."};
  return {tone:"ok",label:"Healthy",why:"Everything we know about is safely backed up and verified."};
}
function pill(node,tone,text){if(typeof ovPill==="function")ovPill(node,tone,text);else{node.className="ovpill tone-"+tone;node.textContent=text}}

function renderOverview(st){
  var a=st.archive||{},snap=st.snapshots||{},latest=snap.latest||{},rec=snap.recovery||{},act=st.activity||{},S=bkState(st),cfg=st.configured;
  pill($("#bkOverviewStatus"),S.tone,S.label);
  set("#bkOverviewVerified",cfg?num(a.verified||0):"—");
  set("#bkOverviewOf",cfg&&a.totalVariants?"of "+num(a.totalVariants)+" indexed":"");
  set("#bkOverviewCount",cfg?num(a.totalVariants||0):"—");
  set("#bkOverviewMissing",cfg?num(a.missing||0):"—");
  set("#bkOverviewWaiting",cfg?num(act.queued||0):"—");
  set("#bkOverviewFailed",cfg?num(act.failed||0):"—");
  var pct=cfg?(a.scanPercent||0):0;set("#bkOverviewScanPct",cfg?pct+"%":"—");
  var bar=$("#bkOverviewBar");bar.setAttribute("aria-valuenow",String(pct));bar.firstChild.style.width=pct+"%";
  set("#bkOverviewLast",st.lastBackupAt?when(st.lastBackupAt):(cfg?"Nothing copied yet":"—"));
  set("#bkOverviewSnapshot",snap.lastSuccessAt?when(snap.lastSuccessAt)+" · verified":(latest.created_at?when(latest.created_at)+" · "+(latest.status||"pending"):"None yet"));
  set("#bkOverviewRecovery",rec.status||"Idle");
  set("#bkOverviewNote",S.why+" A song saved as FLAC and MP3 counts as two variants.");
  if(typeof ovHealth==="function")ovHealth("backup",S.tone==="ok"?"ok":S.tone==="bad"?"bad":S.tone==="warn"?"warn":"ok","Backup: "+S.label,S.tone==="warn"||S.tone==="bad"?S.why:"");
}

var STAGE_HELP="TeleFLAC checks the main library against the archive and identifies anything still missing or incomplete.";
function stageTone(s,paused){
  var status=s.status;
  if(status==="failed")return ["bad","Failed"];
  if(paused&&(status==="running"||status==="waiting"||status==="paused"))return ["pause","Paused"];
  if(status==="paused")return ["pause","Paused"];
  if(status==="running")return ["run","Running"];
  if(status==="complete"||(s.total>0&&s.done>=s.total&&status!=="waiting"))return ["ok","Completed"];
  if(status==="waiting"||status==="needed")return ["wait","Waiting"];
  return ["idle","Not started"];
}
function stageRow(title,sub,s,paused,extra,help){
  var t=stageTone(s,paused),row=el("div",{class:"bkstage"});
  var head=el("div",{class:"bkstagehead"},[el("div",null,[el("strong",{text:title}),help,sub?el("div",{class:"sub",text:sub}):null]),el("span",{class:"ovpill tone-"+t[0],text:t[1]})]);
  row.appendChild(head);row.appendChild(el("div",{style:"margin-top:8px"},[pbar(s.percent,title)]));
  var meta=s.total>0?num(s.done)+" of "+num(s.total)+" done · "+s.percent+"% · "+(s.remaining?num(s.remaining)+" remaining":"nothing remaining"):"Nothing to do yet";
  row.appendChild(el("div",{class:"bkstagemeta",text:meta+(extra?" · "+extra:"")}));
  return row;
}
function renderProgress(st){
  var p=st.progress,box=$("#bkProgress"),paused=st.config&&st.config.paused,e=st.eta||{};
  box.textContent="";
  if(!st.configured){box.appendChild(el("div",{class:"ovempty",text:"Nothing is running yet. Add the archive channel in Automatic backup settings, then press Scan archive to begin."}));return}
  var helpBtn=el("button",{class:"info",type:"button","aria-label":"What is final verification?",title:STAGE_HELP,text:"ⓘ",onclick:function(){var h=$("#bkReconHelp");h.hidden=!h.hidden}});
  box.appendChild(stageRow("1. Scan the archive","Read the private archive to see what is already stored.",p.archiveIndexing,paused,p.archiveIndexing.verified?"verified":""));
  box.appendChild(stageRow("2. Compare with the main library","Find music in your library that the archive does not have yet.",p.comparison,paused,""));
  var eta=p.transfer.remaining>0&&e.etaMs!=null?"about "+dur(e.etaMs)+" left":"";
  var fail=st.activity&&st.activity.failed?num(st.activity.failed)+" failed (see Retry failed transfers)":"";
  box.appendChild(stageRow("3. Copy and verify missing music","Copy missing files to the archive and check each one.",p.transfer,paused,[eta,fail].filter(Boolean).join(" · ")));
  box.appendChild(stageRow("4. Final verification — checking that all expected music is safely backed up.",null,p.finalReconciliation,paused,"",helpBtn));
}

function renderControls(st){
  var cfgd=st.configured,paused=!!(st.config&&st.config.paused),running=!!st.task||BK.lock,scanDone=st.archive.scanStatus==="complete",failed=(st.activity&&st.activity.failed)||0;
  $("#bkBoxPause").hidden=paused||!cfgd;$("#bkBoxResume").hidden=!paused;$("#bkBoxRetry").hidden=!failed;
  $("#bkScan").textContent=scanDone?"Scan archive again":"Scan archive";
  $("#bkScan").disabled=running||!cfgd;$("#bkCompare").disabled=running||!cfgd||!scanDone;
  $("#bkPause").disabled=BK.lock;$("#bkResume").disabled=BK.lock;$("#bkRetry").disabled=BK.lock;
  $("#bkSnap").disabled=running||!st.config.snapshotChannelId;$("#bkRestore").disabled=running||!st.config.snapshotChannelId;$("#bkReset").disabled=running;
  var hint="";
  if(!cfgd)hint="Set the archive channel below to enable these actions.";
  else if(st.task)hint="Busy: "+String(st.task).replace(/_/g," ")+". Start-type actions are switched off until it finishes.";
  else if(!scanDone)hint="Run Scan archive first. Find missing music unlocks when the scan is complete.";
  set("#bkCtlHint",hint);
}

function renderSnapshots(st){
  var s=st.snapshots,rec=s.recovery||{},latest=s.latest,main=(typeof stats!=="undefined"&&stats)?stats.snapshotSaved:null;
  fillBig("#bkSnapGrid",[
    ["Main index snapshot",main==null?"Unknown":main?"Saved":"Not confirmed","from the main library status"],
    ["Backup index snapshot",latest?when(latest.created_at):"None yet",latest?"upload: "+(latest.status==="failed"?"failed":"done")+" · "+latest.status:""],
    ["Verification",s.verification==="verified"?"Verified":s.verification==="none"?"Not yet":s.verification,""],
    ["Latest successful snapshot",s.lastSuccessAt?when(s.lastSuccessAt):"None yet",s.recordCount==null?"":num(s.recordCount)+" archive records"],
    ["Retained snapshots",num(s.retained),"verified copies kept"],
    ["Recovery status",rec.status||"idle",rec.restoredFrom?"from "+rec.restoredFrom:(rec.error||"")]]);
  var em=$("#bkSnapEmpty");
  if(!latest){em.hidden=false;em.textContent=st.config.snapshotChannelId?"No snapshot yet. Press Create both snapshots now to save your first recovery point.":"No snapshot channel is set. Add one in Automatic backup settings, then create your first snapshot."}else em.hidden=true;
  var h=$("#bkSnapHistory");h.textContent="";
  if(!s.history||!s.history.length)h.appendChild(el("div",{class:"sub",text:"No snapshots recorded yet."}));
  else s.history.forEach(function(x){h.appendChild(el("div",{class:"ovrow"},[el("span",{text:when(x.created_at)}),el("strong",{text:(x.status==="verified"?"Verified":x.status==="failed"?"Failed":x.status)+(x.archive_count!=null?" · "+num(x.archive_count)+" records":"")+(x.error?" · "+x.error:"")})]))});
}

function render(st){
  BK.st=st;renderOverview(st);
  var c=st.config,S=bkState(st);
  if(document.activeElement!==$("#bkArchive"))$("#bkArchive").value=c.archiveChannel||"";
  if(document.activeElement!==$("#bkSnapChan"))$("#bkSnapChan").value=c.snapshotChannel||"";
  if(document.activeElement!==$("#bkTz"))$("#bkTz").value=c.timezone;
  if(document.activeElement!==$("#bkStart"))$("#bkStart").value=c.windowStart;
  if(document.activeElement!==$("#bkEnd"))$("#bkEnd").value=c.windowEnd;
  pill($("#bkHealthPill"),S.tone,S.label);set("#bkHealthWhy",S.why);
  var b=$("#bkBanner");b.hidden=false;b.textContent=st.configured?"Right now: "+gateText(st.gate)+(st.task?" · running: "+String(st.task).replace(/_/g," "):""):"Set the archive channel below to begin.";
  var a=st.archive,t=st.activity,e=st.eta||{};
  fillBig("#bkHealthGrid",[["Archive variants",st.configured?num(a.totalVariants):"—","indexed in the archive"],["Verified",st.configured?num(a.verified):"—","confirmed safe"],["Missing",st.configured?num(a.missing):"—","deleted from the archive"],["Waiting",st.configured?num(t.queued):"—","queued to transfer"],["Failed",st.configured?num(t.failed):"—","need a retry"]]);
  set("#bkLastBackup",st.lastBackupAt?when(st.lastBackupAt):(st.configured?"Nothing copied yet":"—"));
  set("#bkNextWindow",!st.configured?"—":e.windowOpen?"Open now (until "+c.windowEnd+" "+c.timezone+")":(e.nextWindowAt?when(e.nextWindowAt)+" ("+c.windowStart+"-"+c.windowEnd+" "+c.timezone+")":"unknown"));
  renderProgress(st);renderControls(st);renderSnapshots(st);
  /* Advanced diagnostics: everything that used to be on the main page */
  var fw=e.floodWaitMs||0,m=st.memory||{};
  fill("#bkFloodGrid",[["Telegram FloodWait",fw?dur(fw):"none",e.floodUntil?"until "+when(e.floodUntil):""],["Memory protection",m.level||"unknown","batch size shrinks when memory is high"],["Adaptive batch size",num(m.batchSize||0),"records per step"]]);
  fill("#bkArchiveGrid",[["Archive audio variants",num(a.totalVariants),""],["Verified records",num(a.verified),""],["Missing records",num(a.missing),"deleted from the archive"],["Duplicate variants",num(a.duplicates),"flagged, never deleted"],["Last archive scan",when(a.lastScanAt),a.scanStatus],["Scan progress",a.scanPercent+"%",a.scanError||""],["Unidentifiable files",num(a.unidentifiable||0),"could not be matched"]]);
  var r=st.reconciliation;
  fill("#bkReconGrid",[["Main records checked",num(r.checked),""],["Matched in archive",num(r.matched),""],["Missing variants found",num(r.missingIdentified),""],["Remaining to compare",num(r.remaining),""],["Progress",r.percent+"%",r.status],["Skipped (no size)",num(r.skipped),"cannot be matched safely"],["Queued by comparison",num(r.queuedTotal||0),""],["Re-queued",num(r.requeued||0),""]]);
  var rows=[["Queued",num(t.queued),""],["Transferred",num(t.transferred),""],["Verified",num(t.verified),""],["Failed",num(t.failed),""],["Waiting for FloodWait",num(t.waitingFloodWait),""],["Waiting for next window",num(t.waitingWindow),""],["Needs reconciliation",num(t.needsReconciliation),"after a restart"],["Missing from archive",num(t.missingFromArchive),""]];
  fill("#bkActGrid",rows);
  set("#bkCurrent",t.current?("Now: "+t.current.stage+" · "+(t.current.title||"Untitled")+(t.current.artist?" — "+t.current.artist:"")):"No transfer in progress.");
  fill("#bkEtaGrid",[["Time remaining",dur(e.etaMs),""],["Expected completion",e.completeAt?when(e.completeAt):"unknown",""],["Transfer rate",e.jobsPerHour+" files/h",e.transferRateBytesPerSec?(fmt(e.transferRateBytesPerSec)+"/s"):""],["Telegram waiting time",e.floodWaitMs?dur(e.floodWaitMs):"none",""],["Next backup window",e.windowOpen?"open now":when(e.nextWindowAt),c.windowStart+"-"+c.windowEnd+" "+c.timezone],["ETA confidence",e.confidence,e.sampleCount+" samples"],["Last ETA recalculation",when(e.recalculatedAt),""]]);
  set("#bkEtaNote",(e.reasons||[]).join(" · "));
  var rec=st.snapshots.recovery||{},rr=[];for(var k in rec){if(rec[k]!=null&&typeof rec[k]!=="object")rr.push([k.replace(/_/g," "),String(rec[k]),""])}
  fill("#bkRecoveryGrid",rr.length?rr:[["Recovery","idle","nothing has been restored"]]);
  var f=$("#bkFailed");f.textContent="";
  if(st.failed&&st.failed.length){st.failed.forEach(function(j){f.appendChild(el("div",{class:"event"},[el("div",{text:(j.title||"Untitled")+(j.artist?" — "+j.artist:"")+" ("+j.format+") · "+(j.last_error||"no error recorded")}),el("div",{class:"time",text:"attempts "+j.attempts+" · "+when(j.updated_at)})]))})}else f.appendChild(el("div",{class:"sub",text:"No failed jobs."}));
  var er=$("#bkErrors");er.textContent="";
  if(st.errors&&st.errors.length){st.errors.forEach(function(x){er.appendChild(el("div",{class:"event"},[el("div",{text:friendly(x).text+(x.message?" · "+x.message:"")+(x.error?" · "+x.error:"")}),el("div",{class:"time",text:when(x.at)+" · "+x.level})]))})}else er.appendChild(el("div",{class:"sub",text:"None."}));
}

/* ---- activity timeline: plain-English lines; raw names stay in the technical log ---- */
var EVT={
  archive_scan_started:["Archive scan started","start"],archive_scan_resumed:["Archive scan resumed","start"],archive_scan_paused:["Archive scan paused","info"],archive_scan_completed:["Archive scan completed","done"],
  archive_records_missing:["Music was found missing from the archive","info"],archive_message_missing:["A backed-up file is no longer in the archive","info"],archive_duplicate_variant:["Duplicate copy found in the archive (kept, not deleted)","info"],archive_record_unidentifiable:["An archive file could not be identified","info"],archive_channel_configured:["Archive channel saved","done"],snapshot_channel_configured:["Snapshot channel saved","done"],
  comparison_started:["Comparing the main library with the archive","start"],comparison_completed:["Missing music detected and queued","done"],comparison_failed:["Library comparison failed","info"],comparison_record_skipped:["A song was skipped (no file size to compare)","info"],
  backup_queued:["Music queued for backup","info"],backup_requeued:["Music queued again","info"],transfer_started:["Transfer started","start"],backup_verified:["Transfer completed and verified","done"],backup_failed:["Transfer failed","info"],backup_retry_scheduled:["Transfer will be retried","info"],backup_blocked:["Backups blocked by Telegram permissions","info"],
  backups_paused:["Backup paused","info"],backups_resumed:["Backup resumed","done"],failed_jobs_retried:["Failed transfers queued again","done"],floodwait:["Telegram asked TeleFLAC to wait","info"],
  snapshot_creating:["Snapshot started","start"],snapshot_verified:["Snapshot verified","done"],snapshot_failed:["Snapshot failed","info"],snapshots_pruned:["Old snapshots removed","info"],main_index_snapshot_exported:["Main index snapshot saved","done"],main_index_snapshot_deferred:["Main index snapshot will follow the current scan","info"],
  snapshot_restore_trying:["Recovery started","start"],snapshot_restored:["Recovery completed","done"],snapshot_restore_invalid:["A snapshot could not be used","info"],snapshot_restore_failed:["Recovery failed","info"],recovery_checking_archive:["Checking an interrupted transfer against the archive","info"],queue_recovered:["Interrupted transfers will be checked before anything is sent again","info"],
  audit_started:["Final verification started","start"],audit_completed:["Final verification completed","done"],backup_index_reset:["Backup index was reset","info"],config_restored:["Backup settings restored from Saved Messages","done"],database_empty:["Backup database was empty and is being rebuilt","info"],tick_failed:["A background step failed","info"]};
function friendly(x){var m=EVT[x.event],kind=m?m[1]:"info",text=m?m[0]:(x.event.charAt(0).toUpperCase()+x.event.slice(1).replace(/_/g," "));
  var tone=x.level==="error"?["bad","Failed"]:x.level==="warn"?["warn","Notice"]:kind==="done"?["ok","Done"]:kind==="start"?["run","Started"]:["idle","Info"];
  return {text:text,tone:tone[0],label:tone[1]}}
var GLY={ok:"✓",run:"●",warn:"▲",bad:"✕",idle:"○"};
async function loadEvents(){
  try{
    var lv=$("#bkLevel").value,d=await api("backup/activity?limit=60"+(lv?"&level="+lv:""));
    var r=$("#bkEvents");r.textContent="";var t=$("#bkTech");t.textContent="";
    if(!d.events.length){r.appendChild(el("div",{class:"ovempty",text:"No backup activity yet. Events appear here after you scan the archive, a backup runs, or a snapshot is made."}));t.appendChild(el("div",{class:"sub",text:"No events."}));return}
    d.events.forEach(function(x){
      var f=friendly(x),detail=[];for(var k in x){if(k==="at"||k==="level"||k==="event")continue;detail.push(k+": "+x[k])}
      var who=x.record||x.title||"";
      var body=el("div",{style:"flex:1;min-width:0"},[el("div",{text:f.text}),who?el("div",{class:"sub",text:String(who)}):null,x.message&&!who?el("div",{class:"sub",text:String(x.message)}):null,el("div",{class:"time",text:when(x.at)}),detail.length?el("details",null,[el("summary",{text:"Details"}),el("div",{text:detail.join(" · ")})]):null]);
      r.appendChild(el("div",{class:"bkevent"},[el("span",{class:"ovpill tone-"+f.tone,text:f.label}),body]));
      t.appendChild(el("div",{class:"event"},[el("div",{text:x.event+(detail.length?" · "+detail.join(" · "):"")}),el("div",{class:"time",text:when(x.at)+" · "+x.level})]));
    });
  }catch(e){var r2=$("#bkEvents");r2.textContent="";r2.appendChild(el("div",{class:"ovempty",text:"Could not load activity: "+e.message}))}
}
function backupTabOpen(){var v=document.getElementById("backup");return v&&v.classList.contains("active")}
async function load(){if(BK.busy)return;BK.busy=true;try{render(await api("backup/status"));if(backupTabOpen())await loadEvents()}catch(e){pill($("#bkOverviewStatus"),"warn","Unavailable");pill($("#bkHealthPill"),"warn","Unavailable");set("#bkHealthWhy","Backup status is not available yet: "+e.message+". This usually clears once Telegram has connected.");set("#bkOverviewNote","Backup status is not available yet: "+e.message);if(typeof ovHealth==="function")ovHealth("backup","warn","Backup status unavailable",e.message)}finally{BK.busy=false}}

/* Every action goes through here: one at a time, with a visible result */
function say(id,text,tone){var n=$(id);n.textContent=text}
async function act(path,body,okText,statusId){
  if(BK.lock)return;BK.lock=true;statusId=statusId||"#bkCtlStatus";
  if(BK.st)renderControls(BK.st);say(statusId,"Working…");
  try{var r=await jpost(path,body);BK.lock=false;say(statusId,okText||"Done.","ok");await load();return r}
  catch(e){say(statusId,e.message,"bad")}
  finally{BK.lock=false;if(BK.st)renderControls(BK.st)}
}
$("#bkRefresh").onclick=load;$("#bkLevel").onchange=loadEvents;
var TIME=/^([01][0-9]|2[0-3]):[0-5][0-9]$/;
function bad(id,msg){var i=$("#"+id),e=$("#"+id+"Err");if(msg)i.classList.add("field-bad");else i.classList.remove("field-bad");i.setAttribute("aria-invalid",msg?"true":"false");if(e)e.textContent=msg||"";return !!msg}
$("#bkSave").onclick=async function(){
  var body={archiveChannel:$("#bkArchive").value.trim(),snapshotChannel:$("#bkSnapChan").value.trim(),timezone:$("#bkTz").value.trim(),windowStart:$("#bkStart").value.trim(),windowEnd:$("#bkEnd").value.trim()};
  var problems=0;
  bad("bkArchive","");
  problems+=bad("bkSnapChan",body.snapshotChannel&&body.snapshotChannel===body.archiveChannel?"The snapshot channel must be different from the archive channel.":"")?1:0;
  var tzBad="";if(!body.timezone)tzBad="Enter a timezone such as Asia/Kathmandu.";else{try{new Intl.DateTimeFormat("en",{timeZone:body.timezone})}catch(x){tzBad="That timezone was not recognised. Use a name like Asia/Kathmandu."}}
  problems+=bad("bkTz",tzBad)?1:0;
  problems+=bad("bkStart",TIME.test(body.windowStart)?"":"Use 24-hour time like 00:00.")?1:0;
  problems+=bad("bkEnd",TIME.test(body.windowEnd)?"":"Use 24-hour time like 06:00.")?1:0;
  var s=$("#bkSaveStatus");
  if(problems){say("#bkSaveStatus","Fix the highlighted fields and try again.","bad");return}
  var cur=BK.st&&BK.st.config;
  if(cur&&cur.archiveChannelId&&body.archiveChannel!==cur.archiveChannel){if(!window.confirm("Change the archive channel? The archive scan restarts for the new channel. Existing records of the old channel are kept but no longer used."))return;body.confirm=true}
  $("#bkSave").disabled=true;say("#bkSaveStatus","Checking channels with Telegram…");
  try{await jpost("config",body);say("#bkSaveStatus","Settings saved.","ok");await load()}catch(e){say("#bkSaveStatus",e.message,"bad")}finally{$("#bkSave").disabled=false}
};
$("#bkScan").onclick=function(){var again=BK.st&&BK.st.archive.scanStatus==="complete";if(again&&!window.confirm("Scan the archive again from the start? Existing records are kept and refreshed."))return;act("scan",{restart:again},"Archive scan requested.")};
$("#bkCompare").onclick=function(){act("compare",{},"Looking for missing music.")};
$("#bkPause").onclick=function(){act("pause",{},"Backups paused.")};
$("#bkResume").onclick=function(){act("resume",{},"Backups resumed.")};
$("#bkRetry").onclick=function(){act("retry-failed",{},"Failed transfers queued again.")};
$("#bkSnap").onclick=function(){act("snapshot",{},"Both snapshots created and verified.","#bkSnapStatus")};
$("#bkRestore").onclick=function(){if(!window.confirm("Restore the backup index from the newest valid snapshot? This REPLACES the current backup index and queue. Telegram messages and the main index are not touched. The archive is scanned again afterwards."))return;act("restore",{confirm:"RESTORE"},"Restore finished.","#bkSnapStatus")};
$("#bkReset").onclick=function(){if(!window.confirm("Reset the backup index and queue? Telegram messages and the main index are not touched, but you will need to scan the archive again."))return;act("reset",{confirm:"RESET"},"Backup index cleared.")};
document.querySelector('.tab[data-tab="backup"]').addEventListener("click",load);
load();
setInterval(function(){if(document.hidden)return;var a=document.querySelector(".view.active");if(a&&(a.id==="overview"||a.id==="backup"))load()},20000);
})();
`;

export const BACKUP_UI = { tabButton, overviewHtml, sectionHtml, js };
