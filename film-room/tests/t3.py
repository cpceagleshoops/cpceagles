import asyncio, json
from playwright.async_api import async_playwright
EXT=__import__("os").path.dirname(__import__("os").path.dirname(__import__("os").path.abspath(__file__)))
R=[]
def ok(n,c,x=""):R.append(bool(c));print(("PASS " if c else "FAIL ")+n,"" if c else str(x)[:400])
NFHS="https://www.nfhsnetwork.com/events/blaine-high-school-blaine-wa/gam618a62882f"
async def main():
  async with async_playwright() as p:
    ctx=await p.chromium.launch_persistent_context("/tmp/efr/prof3",headless=False,viewport={"width":1100,"height":700},args=["--headless=new",f"--disable-extensions-except={EXT}",f"--load-extension={EXT}"])
    async def nfhs(r):
        u=r.request.url
        if u.endswith("test.webm"): await r.fulfill(path="/tmp/efr/test.webm",content_type="video/webm")
        else: await r.fulfill(path="/tmp/efr/page.html",content_type="text/html")
    async def nest(r): await r.fulfill(path="/tmp/efr/nest.html",content_type="text/html")
    await ctx.route("https://www.nfhsnetwork.com/**",nfhs)
    await ctx.route("https://cpceagleshoops.github.io/**",nest)
    await asyncio.sleep(1)
    sw=ctx.service_workers[0] if ctx.service_workers else await ctx.wait_for_event("serviceworker")
    eid=sw.url.split('/')[2]
    clips=lambda: sw.evaluate("chrome.storage.local.get('clips').then(o=>Object.values(o.clips||{}))")
    pg=await ctx.new_page(); errs=[]; pg.on("pageerror",lambda e:errs.append(str(e)))
    await pg.goto(NFHS); await pg.wait_for_timeout(2000)
    tid=await sw.evaluate("chrome.tabs.query({url:'https://www.nfhsnetwork.com/*'}).then(t=>t[0].id)")
    pn=await ctx.new_page(); perr=[]; pn.on("pageerror",lambda e:perr.append(str(e)))
    await pn.set_viewport_size({"width":380,"height":900})
    await pn.goto(f"chrome-extension://{eid}/panel.html?tabId={tid}"); await pn.wait_for_timeout(1500)
    # make a clip
    await pg.bring_to_front(); await pg.evaluate("v=document.getElementById('v');v.currentTime=30"); await pg.wait_for_timeout(500)
    await pg.click("#v"); await pg.keyboard.press("c"); await pg.wait_for_timeout(300)
    await pg.evaluate("document.getElementById('v').currentTime=38.4"); await pg.wait_for_timeout(300)
    await pg.keyboard.press("c"); await pg.wait_for_timeout(700)
    cl=await clips(); ok("clip_made",len(cl)==1 and cl[0].get("send") is False,cl)
    cid=cl[0]["id"]
    await pn.bring_to_front(); await pn.wait_for_timeout(400)
    await pn.locator(".cc").first.locator("[data-a=edit]").click(); await pn.wait_for_timeout(200)
    await pn.click("#ed-title"); await pn.keyboard.type("Corner trap off the 2-3"); await pn.wait_for_timeout(900)
    # Nest tab open and signed in
    nt=await ctx.new_page(); await nt.goto("https://cpceagleshoops.github.io/cpceagles/#home"); await nt.wait_for_timeout(1500)
    ok("bridge_hello",await nt.evaluate("__film.hello")>=1)
    ok("not_sent_before_tap",await nt.evaluate("Object.keys(__film.rows).length")==0)
    await pn.bring_to_front()
    await pn.locator(".cc").first.locator("[data-a=sendnest]").click(); await pn.wait_for_timeout(2500)
    ok("pick_game_shown",await pn.locator("#sendgame").count()==1, await pn.inner_text("main"))
    await pn.select_option("#sendgame","0"); await pn.wait_for_timeout(3000)
    rows=await nt.evaluate("Object.values(__film.rows)")
    ok("linked",await nt.evaluate("__film.games.g1.watch")=="https://www.nfhsnetwork.com/events/blaine-high-school-blaine-wa/gam618a62882f", await nt.evaluate("__film.games.g1.watch"))
    r0=rows[0] if rows else {}
    ok("bookmark_saved",len(rows)==1 and r0.get("id")==cid and r0.get("note")=="Corner trap off the 2-3" and r0.get("t") in ("0:26","0:25") and r0.get("end")=="0:39", rows)
    cl=await clips(); ok("seen_set",cl[0].get("seen")==r0.get("ts") and not cl[0].get("dirty"),cl)
    ok("in_nest_badge","In Nest" in await pn.inner_text(".cc"), await pn.inner_text(".cc"))
    # edit flows to The Nest
    await pn.fill("#ed-title","Corner trap, weak side"); await pn.wait_for_timeout(3500)
    ok("edit_synced",(await nt.evaluate("Object.values(__film.rows)[0].note"))=="Corner trap, weak side", await nt.evaluate("Object.values(__film.rows)"))
    # drawing goes out in The Nest's format (checked with The Nest's own filmDraw)
    await pn.evaluate(f"""chrome.runtime.sendMessage({{type:'store',op:'patch',args:['{cid}',{{drawing:{{strokes:[{{tool:'arrow',color:'#ff4d4d',pts:[[0.1,0.2],[0.5,0.6]]}},{{tool:'circle',color:'#ffd34d',pts:[[0.3,0.3],[0.4,0.5]]}},{{tool:'pen',color:'#4da3ff',pts:[[0.1,0.1],[0.2,0.2],[0.3,0.25]]}}]}}}}]}})""")
    await pn.wait_for_timeout(3500)
    d=await nt.evaluate("(Object.values(__film.rows)[0]||{}).draw")
    ok("draw_valid",bool(d) and len(d)==4 and all(len(s["p"])>=2 for s in d), d)
    # another coach's bookmark arrives
    await nt.evaluate("__film.rows['other1']={id:'other1',ts:Date.now(),t:'1:05',ts0:65.5,end:'1:12',note:'Press break',_key:'gam618a62882f'};__film.ready()")
    await pn.wait_for_timeout(3000)
    cl=await clips(); o=[c for c in cl if c["id"]=="other1"]
    ok("pulled_other",len(o)==1 and o[0]["title"]=="Press break" and o[0]["start"]==65.5 and o[0]["end"]==72 and o[0].get("url"), o)
    ok("other_in_panel","Press break" in await pn.inner_text("main"))
    # deleted in The Nest -> gone here
    await nt.evaluate("delete __film.rows['other1'];__film.ready()"); await pn.wait_for_timeout(3000)
    ok("nest_delete_applied",not any(c["id"]=="other1" for c in await clips()))
    # deleted here -> gone in The Nest
    await nt.evaluate("__film.rows['other2']={id:'other2',ts:Date.now(),t:'2:00',note:'Moment',_key:'gam618a62882f'};__film.ready()"); await pn.wait_for_timeout(3000)
    m=[c for c in await clips() if c["id"]=="other2"]; ok("moment_bookmark",len(m)==1 and m[0].get("moment") is True, m)
    await pn.evaluate("chrome.runtime.sendMessage({type:'store',op:'remove',args:['other2']})"); await pn.wait_for_timeout(3500)
    ok("local_delete_sent",await nt.evaluate("!('other2' in __film.rows)") and not any(c["id"]=="other2" for c in await clips()), await nt.evaluate("Object.keys(__film.rows)"))
    ok("status_told",bool(await nt.evaluate("__film.status && __film.status.at")))
    # deep link from The Nest: #nest=<id> plays that bookmark
    await pg.bring_to_front(); await pg.goto(NFHS+"#nest="+cid); await pg.wait_for_timeout(5500)
    t=await pg.evaluate("document.getElementById('v').currentTime"); ok("deeplink_seek",25<=t<=40, t)
    await pg.wait_for_timeout(14000)
    st=await pg.evaluate("[document.getElementById('v').paused,document.getElementById('v').currentTime]"); ok("deeplink_stops_at_end",st[0] and 37<=st[1]<=40.5, st)
    # no Nest tab open: sending borrows one in the background and closes it
    await nt.close(); await pg.wait_for_timeout(500)
    await pg.evaluate("document.getElementById('v').currentTime=50"); await pg.wait_for_timeout(300); await pg.click("#v"); await pg.keyboard.press("Shift+C"); await pg.wait_for_timeout(800)
    new=[c for c in await clips() if c["id"]!=cid]; ok("quick_clip",len(new)==1, new)
    await pn.bring_to_front(); await pn.wait_for_timeout(500)
    btn=pn.locator(f".cc[data-id='{new[0]['id']}'] [data-a=sendnest]"); await btn.click(); await pn.wait_for_timeout(29000)
    c2=[c for c in await clips() if c["id"]==new[0]["id"]][0]
    ok("waits_while_nest_closed",c2.get("send") and c2.get("seen") is None, c2)
    ok("borrowed_tab_closed",not [x for x in ctx.pages if "cpceagleshoops" in x.url or "chrome-error" in x.url],[x.url for x in ctx.pages])
    nt=await ctx.new_page(); await nt.goto("https://cpceagleshoops.github.io/cpceagles/#home"); await nt.wait_for_timeout(4000)
    c2=[c for c in await clips() if c["id"]==new[0]["id"]][0]
    ok("sent_when_nest_opens",c2.get("seen") is not None and await nt.evaluate(f"'{new[0]['id']}' in __film.rows"), [await sw.evaluate("chrome.storage.local.get('filmSync')"), await nt.evaluate("[__film.hello,__film.calls]")])
    await pn.click("[data-tab=settings]"); await pn.wait_for_timeout(300); await pn.screenshot(path="/tmp/efr/v3settings.png")
    await pn.click("[data-tab=game]"); await pn.wait_for_timeout(300); await pn.screenshot(path="/tmp/efr/v3game.png")
    ok("no_errors",not errs and not perr, errs+perr)
    print("RESULT",sum(1 for x in R if x),"/",len(R))
    await ctx.close()
asyncio.run(main())
