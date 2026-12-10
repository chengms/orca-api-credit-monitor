import os
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

root = Path(__file__).resolve().parents[1]
js = r"""
const starts = '2026-12-07T00:00:00.000Z';
const ends = '2027-01-07T00:00:00.000Z';
const conf = {grantUsd:'100',cycleStart:starts,cycleEnd:ends,organization:'org-SYNTHETIC'};
const view = {mode:'live',config:conf,balance:{
 source:'estimated',status:'current',grantUsd:'100',costsUsd:'84.25',consumedUsd:'84.25',
 remainingUsd:'15.75',percentRemaining:15.75,tier:'warning',cycleStart:starts,cycleEnd:ends,
 lastUpdated:'2026-12-10T01:01:00Z',calibrationAt:null},
 keyPresent:true,protection:'os-keyring',stale:false,refreshing:false,error:null,nextRetryAt:null,demoTier:'normal'};
let callback;
window.fixtureCalls=[];
window.external=[];
Object.defineProperty(window,'orca',{value:{plugin:{
on(name,fn){callback=fn;},
async request(name,data){
  window.fixtureCalls.push(name);
  if(name==='credits.state') return view;
  if(name==='credits.refresh') return {outcome:window.refreshOutcome||'updated',view};
  if(name==='credits.configure'){ if(data.grantUsd!=='120') throw Error('wrong config');view.config=data; }
  if(name==='credits.setMode'){view.mode=data.mode;view.balance.tier=data.demoTier; return {ok:true,view};}
  if(name==='credits.setKey'){if(data.key!=='sk-admin-SYNTHONLY') throw Error('bad fixture'); view.keyPresent=true;}
  if(name==='credits.deleteKey'){view.keyPresent=false;}
  return {ok:true,view};
}},shell:{async openExternal(url){window.external.push(url);return {opened:true};}}}});
"""
with sync_playwright() as engine:
    executable = os.environ.get("PANEL_CHROMIUM")
    browser = engine.chromium.launch(executable_path=executable or None)
    context=browser.new_context(viewport={"width":358,"height":780})
    context.add_init_script(js)
    page=context.new_page()
    net=[]
    errors=[]
    page.on('request',lambda r:net.append(r.url))
    page.on('pageerror',lambda e:errors.append(str(e)))
    page.goto((root/'panel/index.html').as_uri(),wait_until='load')
    expect(page.locator('#source')).to_have_text('估算，不是官方余额')
    expect(page.locator('#balance')).to_contain_text('15.75')
    expect(page.locator('#tier')).to_have_text('提醒：剩余低于 20%')
    expect(page.locator('#bar')).to_be_visible()
    page.locator('#refresh').click()
    expect(page.locator('#refreshFeedback')).to_contain_text('已更新组织成本')
    page.evaluate("window.refreshOutcome = 'unconfigured'")
    page.locator('#refresh').click()
    expect(page.locator('#refreshFeedback')).to_contain_text('尚未保存赠额周期')
    page.locator('#billing').click()
    assert page.evaluate('window.external') == ['https://platform.openai.com/settings/organization/billing/overview']
    page.locator('#creditGrants').click()
    assert page.evaluate('window.external').pop().endswith('/credit-grants')
    page.get_by_text('配置周期和余额校准',exact=True).click()
    page.locator('input[name=grantUsd]').fill('120')
    page.get_by_text('保存周期设置',exact=True).click()
    expect(page.locator('#feedback')).to_have_text('已保存。')
    page.get_by_text('配置周期和余额校准',exact=True).click()
    page.get_by_text('本机 Admin Key',exact=True).click()
    page.locator('#key').fill('sk-admin-SYNTHONLY')
    page.get_by_text('加密保存',exact=True).click()
    expect(page.locator('#key')).to_have_value('')
    expect(page.locator('#feedback')).to_contain_text('已加密保存')
    page.get_by_text('移除 Admin Key',exact=True).click()
    expect(page.locator('#deleteKey')).to_be_disabled()
    page.get_by_text('本机 Admin Key',exact=True).click()
    page.get_by_text('离线演示与计算说明',exact=True).click()
    page.locator('button[data-mode=critical]').click()
    expect(page.locator('#source')).to_have_text('离线演示 · 合成数据')
    expect(page.locator('#tier')).to_have_text('警告：剩余低于 5%')
    assert page.evaluate('document.documentElement.scrollWidth === innerWidth')
    assert not errors, errors
    assert all(url.startswith('file:') for url in net), net
    if os.environ.get("PANEL_SCREENSHOT"):
        page.screenshot(path=os.environ["PANEL_SCREENSHOT"], full_page=True)
    browser.close()
print("Chromium fixture: UI receipt, secure field cleared, official links and 358px width PASS (no live Orca/API).")
