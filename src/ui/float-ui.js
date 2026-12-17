const api = window.floatApi;
const $ = id => document.getElementById(id);
const card = $('card');
let drag = null;
let resizing = null;
let lastIgnore = true;

// 鼠标穿透：透明区穿透，卡片区可交互。
// 主进程用 setIgnoreMouseEvents(true,{forward:true})，forward 模式下透明区仍会转发 mousemove，
// 这里据此判断鼠标是否落在卡片上，动态切换穿透状态。
function setIgnore(ignore){
  if(ignore === lastIgnore) return;
  lastIgnore = ignore;
  if(api) api.setIgnore(ignore);
}
document.addEventListener('mousemove', e => {
  const el = document.elementFromPoint(e.clientX, e.clientY);
  const onCard = !!(el && el.closest('#card'));
  setIgnore(!onCard);
  if(resizing && api){
    // 手柄：上报相对起点的累计 CSS px 水平增量；主进程换算 DIP 并等比放大（复用同一 DPI 约定）
    const dx = e.screenX - resizing.sx, dy = e.screenY - resizing.sy;
    if(dx !== resizing.dx || dy !== resizing.dy){
      resizing.dx = dx; resizing.dy = dy; resizing.moved = true;
      api.resizeBy(dx);
    }
  }else if(drag && api){
    const dx = e.screenX - drag.sx, dy = e.screenY - drag.sy;
    drag.sx = e.screenX; drag.sy = e.screenY;
    if(dx || dy){ drag.moved = true; api.dragBy(dx, dy); }
  }
});
document.addEventListener('mouseleave', () => {
  // 主进程 setIgnoreMouseEvents(true,{forward:true})：透明区仍转发 mousemove/mouseup。
  // 故此处只恢复穿透态，绝不清 drag/resizing —— 否则拖手柄/拖窗口时鼠标稍微越出卡片
  // （尤其放大时右下角外扩）就会中断手势。统一由 mouseup 结束，窗口外松手也能收到。
  setIgnore(true);
});
document.addEventListener('mouseup', e => {
  // 单击（未拖动）唤出主界面；拖动过则不触发，避免误触
  if(drag && !drag.moved && Math.abs(e.screenX-drag.ox)+Math.abs(e.screenY-drag.oy) < 5){
    if(api) api.openMain();
  }
  if(resizing && api) api.resizeEnd();
  drag = null; resizing = null;
});
// 右键卡片弹出原生菜单：显示主界面 / 退出程序
document.addEventListener('contextmenu', e => {
  e.preventDefault();
  setIgnore(false);
  if(api) api.showMenu();
});

// 拖拽：JS 手动实现，避免 CSS -webkit-app-region 吞掉 mousemove 导致穿透状态无法恢复
card.addEventListener('mousedown', e => {
  if(e.button !== 0 || e.target.closest('#fclose')) return;
  if(e.target.closest('#grip')){
    // 右下角手柄：进入缩放（与移动互斥），只按水平增量等比放大
    resizing = { sx:e.screenX, sy:e.screenY, dx:0, dy:0, moved:false };
    if(api) api.resizeBegin();
  }else{
    drag = { sx:e.screenX, sy:e.screenY, ox:e.screenX, oy:e.screenY, moved:false };
  }
  setIgnore(false);
  e.preventDefault();
});
$('fclose').onclick = () => { if(api) api.close(); };

// 数据渲染：电压由底层 kV ×1000 换算为 V。
// 等级由主进程按配置阈值判好后随帧下发（d.level），这里只读，不再各自硬编码阈值，
// 这样改报警阈值后悬浮球配色与主界面、风机触发线始终一致。
const LEVEL_COLORS = ['#00d9ff','#ffd23f','#ff9f40','#ff6273'];
const LEVEL_NAMES = ['正常','一级报警','二级报警','三级报警'];
let lastData = null;
let alarmCfg = null;
function gradeOf(a, cfg){
  return a > cfg.t3 ? 3 : a > cfg.t2 ? 2 : a > cfg.t1 ? 1 : 0;
}
function render(d){
  if(!d) return;
  lastData = d;
  const vv = Math.round((d.value || 0) * 1000);
  const a = Math.abs(vv);
  const valid = d.level===0||d.level===1||d.level===2||d.level===3;
  // 缺 level 时用主进程广播的配置兜底；配置未到达显示灰色未知态，禁止冒充 0 级青色
  const lv = valid ? d.level : (alarmCfg ? gradeOf(a, alarmCfg) : null);
  const fv = $('fval'), dot = $('fdot');
  fv.textContent = (vv<0?'−':'') + a;
  if(lv === null){
    fv.style.color = '#7fa8d4';
    dot.className = 'dot';
    dot.setAttribute('aria-label', '等级未知');
    fv.setAttribute('aria-label', '静电压 ' + (vv<0?'负':'') + a + ' V，等级未知');
  }else{
    fv.style.color = LEVEL_COLORS[lv];
    dot.className = 'dot ' + (lv===3?'alarm':lv===2?'warn2':lv===1?'warn':'normal');
    dot.setAttribute('aria-label', LEVEL_NAMES[lv]);
    fv.setAttribute('aria-label', '静电压 ' + (vv<0?'负':'') + a + ' V，' + LEVEL_NAMES[lv]);
  }
  $('ftemp').textContent = d.temperature!=null ? d.temperature.toFixed(1)+' ℃' : '--';
  $('fhum').textContent  = d.humidity!=null   ? d.humidity.toFixed(1)+' %'  : '--';
}
if(api) api.onData(render);
if(api && api.onAlarmConfig) api.onAlarmConfig(cfg=>{
  alarmCfg = cfg;
  if(lastData) render(lastData);
});

// 右上角风机状态徽标：只读展示主进程下发的联动状态，不改变穿透/拖拽/右键菜单逻辑。
function renderFan(s){
  if(!s) return;
  // 与主窗口同款关键词：待机/启动/运行/停机/强开/强关/故障；
  // 确认阶段按方向显示「启动」「停机」，不再用笼统的「确认中」。
  const map = { OFF:'待机', START_PENDING:'启动', ON:'运行', STOP_PENDING:'停机',
    MANUAL_ON:'强开', MANUAL_OFF:'强关', FAULT:'故障' };
  // 点动试开时状态机仍是强关/待机，但风机实际在转，徽标需与主界面一致显示，避免误判不同步。
  const jog = !!s.jogHold && s.state !== 'FAULT';
  const cls = (jog || s.state==='ON'||s.state==='MANUAL_ON') ? 'on'
    : s.state==='FAULT' ? 'fault'
    : (s.state==='START_PENDING'||s.state==='STOP_PENDING') ? 'pending' : '';
  const fan = $('ffan');
  fan.className = 'fan' + (cls ? ' ' + cls : '');
  $('ffanText').textContent = '风机:' + (jog ? '试开' : (map[s.state] || '--'));
  // 详细原因只进悬停提示，可见区保持关键词
  fan.title = '风机：' + (jog ? '点动试开中（点动关或切模式恢复）'
    : (map[s.state] || '--')) + (s.reason ? ' · ' + s.reason : '');
  fan.setAttribute('aria-label', fan.title);
}
if(api && api.onFanState) api.onFanState(renderFan);
