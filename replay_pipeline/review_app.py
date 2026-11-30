#!/usr/bin/env python3
"""Serve a private, local browser UI for reviewing extracted VGC decisions."""
from __future__ import annotations
import argparse, json, webbrowser
from urllib.parse import urlsplit
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HTML = r"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>VGC Decision Review</title>
<style>
:root{color-scheme:dark;--bg:#10141c;--panel:#1a2230;--panel2:#222d3d;--line:#344155;--text:#edf2f8;--muted:#a9b5c5;--accent:#80b7ff;--good:#63c69a;--bad:#ed8585}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:15px/1.5 system-ui,Segoe UI,sans-serif}
header{position:sticky;top:0;background:#141b26ee;border-bottom:1px solid var(--line);padding:14px 20px;z-index:5}
.top{display:flex;gap:12px;align-items:center;flex-wrap:wrap}.brand{font-weight:750;font-size:19px;margin-right:auto}
button,select,input,textarea{font:inherit;color:var(--text);background:var(--panel2);border:1px solid var(--line);border-radius:8px;padding:9px 11px}button{cursor:pointer}button:hover{border-color:var(--accent)}button:disabled{opacity:.4;cursor:not-allowed}
main{max-width:1450px;margin:20px auto;padding:0 18px;display:grid;grid-template-columns:minmax(0,1.7fr) minmax(300px,.8fr);gap:18px}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:13px;padding:16px;min-width:0}h1{font-size:20px;margin:0 0 4px}h2{font-size:16px;margin:0 0 10px}h3{font-size:13px;color:var(--muted);margin:16px 0 6px}
.muted{color:var(--muted)}.meta{display:flex;gap:8px;flex-wrap:wrap;margin:12px 0}.pill{display:inline-block;padding:4px 9px;border-radius:20px;background:var(--panel2);font-size:12px;color:var(--muted)}
.progress{height:7px;background:#303b4b;border-radius:10px;overflow:hidden;margin:10px 0}.progress>div{height:100%;background:var(--accent);width:0}
.columns{display:grid;grid-template-columns:1fr 1fr;gap:12px}.action{background:var(--panel2);border-radius:9px;padding:10px;white-space:pre-wrap;overflow-wrap:anywhere;margin-bottom:7px}
pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#121923;border:1px solid var(--line);padding:11px;border-radius:8px;max-height:300px;overflow:auto;font:12px/1.45 ui-monospace,Consolas,monospace;color:#dce7f5}
.quality{display:grid;grid-template-columns:1fr 1fr;gap:8px}.quality button{text-align:left;padding:12px}.quality button.active{border:2px solid var(--accent);background:#263b55}.quality button[data-flag].active{border:2px solid var(--bad);background:#402b35}.quality small{display:block;color:var(--muted);font-size:12px;margin-top:3px}
textarea{width:100%;min-height:110px;resize:vertical}.field{display:grid;gap:6px;margin:12px 0}.nav{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.nav button{flex:1}
.status{font-size:12px;color:var(--muted);min-height:20px}.status.ok{color:var(--good)}.status.err{color:var(--bad)}details{margin-top:10px}summary{cursor:pointer;color:var(--accent)}
@media(max-width:900px){main{grid-template-columns:1fr}.side{order:-1}}@media(max-width:520px){.columns,.quality{grid-template-columns:1fr}header{padding:10px}}
</style></head>
<body>
<header><div class="top"><div class="brand">⚔ VGC Decision Review</div>
<select id="filter"><option value="unreviewed">Unreviewed first</option><option value="all">All decisions</option><option value="reviewed">Reviewed only</option></select>
<input id="search" placeholder="Search Pokémon, move, replay…" aria-label="Search"><button id="export">Export annotations</button></div>
<div class="progress"><div id="bar"></div></div><div class="top"><span id="counter" class="muted">Loading…</span><span id="saveStatus" class="status">Connecting…</span></div></header>
<main><section class="panel"><div class="top"><h1 id="heading">Decision</h1><span id="reviewState" class="pill">Unreviewed</span></div>
<div class="meta" id="meta"></div><div class="columns"><div><h3>YOUR ACTIONS</h3><div id="ownActions"></div></div><div><h3>OPPONENT ACTIONS</h3><div id="oppActions"></div></div></div>
<h3>START-OF-TURN BOARD STATE</h3><pre id="state"></pre>
<details><summary>Full chronological turn timeline</summary><pre id="timeline"></pre></details>
<details><summary>Tactical observations (not move attribution)</summary><pre id="tactics"></pre></details></section>
<aside class="panel side"><h2>Decision quality</h2><p class="muted">Judge the choice from the information available at that moment. Don't use the battle winner alone as proof.</p>
<div class="quality" id="qualities">
<button data-quality="strong">Strong<small>Good choice for the situation</small></button>
<button data-quality="acceptable">Acceptable<small>Reasonable, but not best</small></button>
<button data-quality="risky">Risky<small>High downside or poor coverage</small></button>
<button data-quality="poor">Poor<small>Clear strategic mistake</small></button>
<button data-quality="situation_dependent">Situation-dependent<small>Depends on assumptions or matchup</small></button><button data-flag="needs_analysis">Unsure — needs engine analysis<small>Do not treat this as a quality label</small></button></div>
<div class="field"><label for="confidence">Review confidence</label><select id="confidence"><option value="">Not set</option><option value="high">High</option><option value="medium">Medium</option><option value="low">Low</option></select></div>
<div class="field"><label for="rationale">Reasoning / alternatives</label><textarea id="rationale" placeholder="Why is this choice good or bad? What were the likely alternatives? What assumptions are uncertain?"></textarea></div>
<div class="nav"><button id="prev">← Previous</button><button id="next">Next →</button></div><div class="nav" style="margin-top:8px"><button id="clear">Clear review</button><button id="skip">Skip for now</button></div>
<p class="muted" style="font-size:12px">Progress saves automatically on this computer. Export a backup when you're done.</p></aside></main>
<script>
const DATA = __DATA__;
const $ = id => document.getElementById(id);
const choices = ["strong","acceptable","risky","poor","situation_dependent"];
let annotations = {}, items = DATA, index = 0, saveTimer = null;
function reviewed(row){const a=annotations[row.example_id]||{};return !!a.quality||!!a.needs_analysis}
function filtered(){const q=$("search").value.trim().toLowerCase(),f=$("filter").value;return DATA.filter(r=>(f==="all"||(f==="reviewed"&&reviewed(r))||(f==="unreviewed"&&!reviewed(r)))&&(!q||JSON.stringify(r).toLowerCase().includes(q)))}
function pretty(v){return JSON.stringify(v??{},null,2)}
function renderActions(id,arr){const el=$(id);el.replaceChildren();if(!Array.isArray(arr)||!arr.length){el.textContent="No recorded action";return}for(const a of arr){const d=document.createElement("div");d.className="action";d.textContent=Object.entries(a).filter(([k])=>k!=="sequence").map(([k,v])=>k+": "+(typeof v==="object"?JSON.stringify(v):String(v??""))).join("\n");el.append(d)}}
function updateProgress(){const done=DATA.filter(reviewed).length;$("bar").style.width=(DATA.length?done/DATA.length*100:0)+"%";$("counter").textContent=(items.length?index+1:0)+" / "+items.length+" in view · "+done+" / "+DATA.length+" reviewed"}
function render(){if(!items.length){$("heading").textContent="No matching decisions";$("meta").textContent="Try another filter or search.";["ownActions","oppActions"].forEach(x=>$(x).replaceChildren());["state","timeline","tactics"].forEach(x=>$(x).textContent="");updateProgress();return}
index=Math.max(0,Math.min(index,items.length-1));const r=items[index],a=annotations[r.example_id]||{};
$("heading").textContent=(r.acting_side||"side").toUpperCase()+" · Turn "+r.turn;$("reviewState").textContent=a.quality?"Reviewed":a.needs_analysis?"Needs engine analysis":"Unreviewed";$("meta").replaceChildren();
["Replay "+r.replay_id,"Rating "+(r.source?.rating??"unknown"),"Battle length "+(r.battle_turns??"?")+" turns","Outcome "+(r.outcome?.won===true?"Win":r.outcome?.won===false?"Loss":"Unknown"),"ID "+r.example_id].forEach(v=>{const s=document.createElement("span");s.className="pill";s.textContent=v;$("meta").append(s)});
renderActions("ownActions",r.actions);renderActions("oppActions",r.opponent_actions);$("state").textContent=pretty(r.state);$("timeline").textContent=pretty(r.turn_timeline);$("tactics").textContent=pretty(r.tactical_summary);
document.querySelectorAll("[data-quality]").forEach(b=>b.classList.toggle("active",b.dataset.quality===a.quality));document.querySelectorAll("[data-flag]").forEach(b=>b.classList.toggle("active",!!a.needs_analysis));$("confidence").value=a.confidence||"";$("rationale").value=a.rationale||"";$("prev").disabled=index===0;$("next").disabled=index===items.length-1;updateProgress()}
async function persist(){ $("saveStatus").textContent="Saving…";$("saveStatus").className="status";try{const res=await fetch("/api/annotations",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(annotations)});if(!res.ok)throw Error("HTTP "+res.status);$("saveStatus").textContent="Saved locally";$("saveStatus").className="status ok"}catch(e){$("saveStatus").textContent="Save failed: "+e.message;$("saveStatus").className="status err"}}
function changed(){const r=items[index];if(!r)return;const a=annotations[r.example_id]||{};a.confidence=$("confidence").value;a.rationale=$("rationale").value;if(!a.quality&&!a.needs_analysis&&!a.confidence&&!a.rationale)delete annotations[r.example_id];else annotations[r.example_id]=a;clearTimeout(saveTimer);saveTimer=setTimeout(persist,250);$("reviewState").textContent=a.quality?"Reviewed":a.needs_analysis?"Needs engine analysis":"Unreviewed";updateProgress()}
function setQuality(q){const r=items[index];if(!r)return;const a=annotations[r.example_id]||{};a.quality=q;a.needs_analysis=false;a.confidence=$("confidence").value;a.rationale=$("rationale").value;annotations[r.example_id]=a;render();persist()}
function setUnsure(){const r=items[index];if(!r)return;const a=annotations[r.example_id]||{};delete a.quality;a.needs_analysis=true;a.confidence="low";if(!a.rationale)a.rationale="Human reviewer is unsure; requires engine evaluation.";annotations[r.example_id]=a;render();persist()}
function move(delta){if(!items.length)return;changed();index=Math.max(0,Math.min(items.length-1,index+delta));render()}
async function init(){try{const res=await fetch("/api/annotations");if(res.ok){const d=await res.json();annotations=d.annotations||d}}catch(e){}items=filtered();render();$("saveStatus").textContent="Ready · local only";$("saveStatus").className="status ok"}
$("qualities").addEventListener("click",e=>{const q=e.target.closest("[data-quality]"),u=e.target.closest("[data-flag]");if(q)setQuality(q.dataset.quality);else if(u)setUnsure()});
$("confidence").addEventListener("change",changed);$("rationale").addEventListener("input",changed);
$("prev").onclick=()=>move(-1);$("next").onclick=()=>move(1);$("skip").onclick=()=>move(1);
$("clear").onclick=()=>{const r=items[index];if(!r)return;delete annotations[r.example_id];render();persist()};
$("filter").onchange=()=>{items=filtered();index=0;render()};$("search").oninput=()=>{items=filtered();index=0;render()};
$("export").onclick=()=>{const blob=new Blob([JSON.stringify({version:1,annotations},null,2)],{type:"application/json"});const a=document.createElement("a");a.href=URL.createObjectURL(blob);a.download="review_annotations.json";a.click();URL.revokeObjectURL(a.href)};
document.addEventListener("keydown",e=>{if(["INPUT","TEXTAREA","SELECT"].includes(document.activeElement.tagName))return;if(e.key==="ArrowLeft")move(-1);if(e.key==="ArrowRight")move(1);const n=Number(e.key);if(n>=1&&n<=5)setQuality(choices[n-1])});
init();
</script></body></html>"""

def load_rows(path: Path):
    with path.open("r", encoding="utf-8") as f:
        return [r for line in f if line.strip()
                for r in [json.loads(line)] if r.get("turn", 0) > 0 and r.get("actions")]

def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--input", type=Path, default=Path("data/datasets/decisions.jsonl"))
    p.add_argument("--annotations", type=Path, default=Path("data/datasets/review_annotations.json"))
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=8765)
    p.add_argument("--no-browser", action="store_true")
    args = p.parse_args()
    rows = load_rows(args.input)
    if not rows:
        raise SystemExit("No turn decisions found in " + str(args.input))
    data = json.dumps(rows, ensure_ascii=False).replace("<", "\\u003c").replace(">", "\\u003e").replace("&", "\\u0026")
    page = HTML.replace("__DATA__", data)
    ann_path = args.annotations.resolve()
    ann_path.parent.mkdir(parents=True, exist_ok=True)
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            path = urlsplit(self.path).path
            if path == "/":
                body = page.encode("utf-8"); ctype = "text/html; charset=utf-8"
            elif path == "/api/annotations":
                body = (ann_path.read_text(encoding="utf-8") if ann_path.exists() else "{}").encode("utf-8")
                ctype = "application/json; charset=utf-8"
            else:
                self.send_error(404); return
            self.send_response(200); self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
        def do_POST(self):
            if urlsplit(self.path).path != "/api/annotations":
                self.send_error(404); return
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if length > 5_000_000: self.send_error(413); return
                raw = json.loads(self.rfile.read(length))
                if not isinstance(raw, dict): raise ValueError("Expected annotation object")
                allowed = {"strong","acceptable","risky","poor","situation_dependent"}
                valid_ids = {str(r.get("example_id")) for r in rows}
                existing_data = json.loads(ann_path.read_text(encoding="utf-8")) if ann_path.exists() else {}
                existing = existing_data.get("annotations", existing_data) if isinstance(existing_data, dict) else {}
                if not isinstance(existing, dict): existing = {}
                # Preserve annotations for decisions outside the currently loaded sample.
                clean = {str(k): v for k, v in existing.items() if str(k) not in valid_ids and isinstance(v, dict)}
                for key, val in raw.items():
                    if key not in valid_ids or not isinstance(val, dict): continue
                    quality = val.get("quality")
                    if quality is not None and quality not in allowed: continue
                    confidence = val.get("confidence")
                    if confidence not in (None,"","high","medium","low"): confidence = ""
                    clean[key] = {"quality":quality,"confidence":confidence,
                                  "needs_analysis":bool(val.get("needs_analysis", False)),
                                  "rationale":str(val.get("rationale") or "")[:5000]}
                ann_path.write_text(json.dumps({"version":1,"annotations":clean},ensure_ascii=False,indent=2),encoding="utf-8")
                body=b'{"ok":true}';self.send_response(200);self.send_header("Content-Type","application/json")
                self.send_header("Content-Length",str(len(body)));self.end_headers();self.wfile.write(body)
            except Exception as exc:
                body=json.dumps({"error":str(exc)}).encode();self.send_response(400)
                self.send_header("Content-Type","application/json");self.send_header("Content-Length",str(len(body)))
                self.end_headers();self.wfile.write(body)
        def log_message(self, fmt, *args): print("[review-ui] "+fmt%args)
    server=ThreadingHTTPServer((args.host,args.port),Handler)
    url="http://"+args.host+":"+str(args.port)+"/"
    print("Loaded "+str(len(rows))+" decisions.")
    print("Review UI: "+url)
    print("Annotations save to: "+str(ann_path))
    print("Press Ctrl+C here to stop the local review server.")
    if not args.no_browser: webbrowser.open(url)
    try: server.serve_forever()
    except KeyboardInterrupt: print("\nReview server stopped.")
    finally: server.server_close()

if __name__ == "__main__":
    main()
