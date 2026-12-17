const $ = id => document.getElementById(id);
let chart = null, seriesData = [];
let alarmCfg = null;   // V-7：由主进程广播，供阈值线与兜底判级使用
// 等级名称/颜色表；阈值判定只在主进程 esd-rules.js 一处，这里不再定义阈值。
const LEVEL_NAMES = ['正常','一级报警','二级报警','三级报警'];
const LEVEL_COLORS = ['#00d9ff','#ffd23f','#ff9f40','#ff6273'];

// 弧形色带按主进程下发的报警阈值动态生成（这里只做渲染，不参与判级）。
// 半圆弧从 -3000V 到 +3000V，电压 V 对应圆心角 θ=(V/3000)*90°；
// SVG 用水平线性渐变着色，弧上该点的水平位置换算成 offset=(1+sinθ)/2。
const ARC_MAX_V = 3000;
function arcOffset(v) {
  const t = Math.max(-1, Math.min(1, v / ARC_MAX_V));
  return (1 + Math.sin(t * Math.PI / 2)) / 2 * 100;
}
function updateArcGradient(cfg) {
  const g = $('arcGrad');
  if (!g || !cfg || !(cfg.t3 > cfg.t2 && cfg.t2 > cfg.t1 && cfg.t1 > 0)) return;
  const colors = ['#00d9ff', '#ffd23f', '#ff9f40', '#ff6273'];
  const colorAt = a => a > cfg.t3 ? colors[3] : a > cfg.t2 ? colors[2] : a > cfg.t1 ? colors[1] : colors[0];
  const pts = [-ARC_MAX_V, -cfg.t3, -cfg.t2, -cfg.t1, cfg.t1, cfg.t2, cfg.t3, ARC_MAX_V];
  const stops = [];
  pts.forEach(v => {
    const p = Math.max(0, Math.min(100, arcOffset(v)));
    const color = colorAt(Math.abs(v));
    const last = stops[stops.length - 1];
    if (last && Math.abs(last.p - p) < 0.01) return; // 阈值超出量程被 clamp 到端点，保留端点真实颜色
    stops.push({ p: p, color: color });
  });
  const NS = 'http://www.w3.org/2000/svg';
  while (g.firstChild) g.removeChild(g.firstChild);
  stops.forEach(s => {
    const el = document.createElementNS(NS, 'stop');
    el.setAttribute('offset', s.p.toFixed(2) + '%');
    el.setAttribute('stop-color', s.color);
    g.appendChild(el);
  });
}

// ---------- 报警音播放 ----------
// 分级提示音（声数经波形实测确认，文件名与声数相反，不可凭文件名直觉判断）：
// 黄=1声 didi.mp3 / 橙=2声 dididi.mp3 / 红=3声 di.mp3，均提取自现场参考软件内嵌 qrc:/audio 资源。
// 注意：蜂鸣的"等级上升边沿判断"在主进程（判级真源在那），这里只负责收到指令后按等级发声。
let audioCtx = null;
function synthBeep(lv) {
  const n = Math.min(3, Math.max(1, lv || 3));
  try {
    if (!audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      audioCtx = new AC();
    }
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const t0 = audioCtx.currentTime;
    [0, 0.17, 0.34].slice(0, n).forEach((offset, i) => {
      const t = t0 + offset;
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = 'square';
      osc.frequency.setValueAtTime(i === n - 1 && n === 3 ? 1175 : 880, t);
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(0.28, t + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.14);
      osc.connect(gain); gain.connect(audioCtx.destination);
      osc.start(t); osc.stop(t + 0.16);
    });
  } catch (e) {}
}
function playAlarm(lv) {
  const a = $('audioLv' + (lv === 1 || lv === 2 || lv === 3 ? lv : 3));
  if (a) {
    try {
      a.pause(); a.currentTime = 0;
      const p = a.play();
      if (p && typeof p.catch === 'function') p.catch(()=>{
        try { a.pause(); a.currentTime = 0;
          const p2 = a.play();
          if (p2 && typeof p2.catch === 'function') p2.catch(()=>synthBeep(lv));
        } catch (e) { synthBeep(lv); }
      });
      return;
    } catch (e) {}
  }
  synthBeep(lv);
}
// 用户手势时预热音频权限，避免自动播放被拦
function unlockAudio() {
  const a = $('audioLv3');   // 静音预热一次即可解锁自动播放
  if (a) {
    try {
      const vol = a.volume; a.volume = 0;
      const p = a.play();
      if (p && typeof p.then === 'function') {
        p.then(()=>{ a.pause(); a.currentTime = 0; a.volume = vol; })
         .catch(()=>{ a.volume = vol; });
      } else { a.pause(); a.currentTime = 0; a.volume = vol; }
    } catch (e) {}
  }
}


// ECharts
function initChart(){
  chart = echarts.init($('chart'), null, {renderer:'canvas'});
  chart.setOption({
    backgroundColor:'transparent', animation:false,
    grid:{left:46,right:16,top:28,bottom:24},
    tooltip:{trigger:'axis',confine:true,
      axisPointer:{type:'line',lineStyle:{color:'rgba(0,217,255,.35)',type:'dashed'}},
      backgroundColor:'rgba(6,20,42,.94)',borderColor:'#1d5b9e',borderWidth:1,
      textStyle:{color:'#d8ecff',fontSize:11},
      formatter:p=>{const it=p[0];if(!it)return '';return it.name+'<br/>静电压 '+it.value+' V';}},
    xAxis:{type:'category',data:[],axisLine:{lineStyle:{color:'#1d5b9e'}},
      axisLabel:{color:'#7fa8d4',fontSize:10},splitLine:{show:false}},
    yAxis:{type:'value',scale:true,name:'V',nameTextStyle:{color:'#7fa8d4',fontSize:10},nameGap:10,
      axisLine:{lineStyle:{color:'#1d5b9e'}},
      splitLine:{lineStyle:{color:'rgba(30,134,201,.18)'}},axisLabel:{color:'#7fa8d4',fontSize:10}},
    series:[{type:'line',data:[],showSymbol:false,smooth:true,smoothMonotone:'x',
      lineStyle:{color:'#00d9ff',width:2},areaStyle:{color:'rgba(0,217,255,.12)'}}]
  });
}
initChart();

window.addEventListener('resize',()=>chart&&chart.resize());

// 渲染一帧数据
function renderData(d){
  const v = d.value;
  // 指针角度：量程±3，−3→−90°, +3→+90°
  const ang = Math.max(-90,Math.min(90, v/3*90));
  $('needle').setAttribute('transform',`rotate(${ang},165,185)`);
  const vVolt = Math.round(v*1000);  // 静电压 kV → V 换算展示
  const aVolt = Math.abs(vVolt);
  // 等级由主进程按 esd-rules 算好后下发（msg.data.level），界面只读，不再各自判级。
  // 兜底：仅当收到未下发 level 的旧消息时才用旧逻辑，正常运行时不会走到。
  const lv = (d.level===0||d.level===1||d.level===2||d.level===3)
    ? d.level
    : (alarmCfg ? (aVolt>alarmCfg.t3?3:aVolt>alarmCfg.t2?2:aVolt>alarmCfg.t1?1:0) : 0);
  const color = LEVEL_COLORS[lv];
  const needleLine = $('needle').querySelector('line');
  const needleHub  = $('needle').querySelector('circle');
  needleLine.setAttribute('stroke', color);
  needleHub.setAttribute('fill', color);
  $('gval').textContent = (vVolt<0?'−':'')+aVolt;
  $('gval').style.color = color;
  $('mLevel').textContent = LEVEL_NAMES[lv];
  $('mLevel').className = lv===3?'alarm':lv===2?'warn2':lv===1?'warn':'normal';
  $('levelRow').className = 'kvrow lv' + lv;
  $('temp').textContent = d.temperature!=null?d.temperature.toFixed(1)+' ℃':'-- ℃';
  $('hum').textContent = d.humidity!=null?d.humidity.toFixed(1)+' %':'-- %';
  $('lastTime').textContent = (d.date||'').slice(11)||d.date||'--';

  // 曲线
  const t=(d.date||'').slice(11,19)||new Date().toLocaleTimeString('zh-CN',{hour12:false});
  seriesData.push([t, Math.round(v*1000)]);   // 静电压 kV → V 换算后绘图
  if(seriesData.length>60) seriesData.shift();
  chart.setOption({xAxis:{data:seriesData.map(x=>x[0])},series:[{data:seriesData.map(x=>x[1])}]});
}

// ===== P1-1 / P2-10 统一连接状态机（替代 setStatus）=====
// connState 是按钮 disabled 的唯一来源；瞬时错误只入提示条，绝不调用本函数。
let connState = 'idle';   // 'idle' | 'connecting' | 'online'
let curPort = '';         // 最近一次 start 的端口，用于 "已连接 · COMx"
function setConnState(next){
  connState = next;
  const online = next === 'online';
  const busy   = next === 'connecting';
  $('start').disabled = online || busy;
  $('stop').disabled  = !online && !busy;   // connecting 时 stop 可用（可取消）
  $('start').textContent = busy ? '连接中…' : '开始采集';
  $('start').classList.toggle('busy', busy);
  // 两组风机按钮互斥：未采集只显示「强开 / 强关」；「自动」按钮已按现场要求永久隐藏
  // （自动模式是采集运行中的默认状态，无需手动切回——开始采集时 resetFanForNewSession()
  // 已无条件复位为自动模式）。fanAuto 的 onclick/active 逻辑保留，日后恢复按钮零改动。
  // 挂在统一连接态上（status:true/false 驱动），比按钮点击更可靠：
  // 启动失败或 worker 意外退出会自动恢复，不会出现按钮一直藏起来。
  // 「点动开 / 点动关」按钮已按现场要求隐藏（DOM 中注释掉），下面用存在性守卫，
  // 既避免 $('fanTestOn') 为 null 抛错中断后续初始化，也便于日后恢复按钮时零改动复用。
  const collecting = next !== 'idle';
  $('fanOn').hidden       = collecting;
  $('fanOff').hidden      = collecting;
  $('fanAuto').hidden     = true;   // 永久隐藏（原逻辑：!collecting）
  const testOnBtn = $('fanTestOn'), testOffBtn = $('fanTestOff');
  if (testOnBtn)  testOnBtn.hidden  = !collecting;
  if (testOffBtn) testOffBtn.hidden = !collecting;
  const dot = $('stDot');
  if(online){
    dot.className = 'dot on';                          // --ok
    $('stText').textContent = $('connInfo').textContent = '已连接' + (curPort ? ' · ' + curPort : '');
  } else if(busy){
    dot.className = 'dot';
    $('stText').textContent = $('connInfo').textContent = '连接中…';
  } else {
    dot.className = 'dot';
    $('stText').textContent = $('connInfo').textContent = '未连接';
  }
}

// ===== P1-1 / P2-9 提示条管理 =====
let noticeTimer = null, noticeExpireAt = 0;
let warnActive = 0;   // 当前传感器读超时警告级别（1黄/2橙/3红），数据帧恢复时清零
function showNotice(msg, opts){
  const o = opts || {}, kind = o.kind === 'info' ? 'info' : (o.kind === 'warn' ? 'warn' : 'error');
  const box = $('notice');
  box.hidden = false;
  box.className = 'notice show ' + kind;
  $('noticeText').textContent = msg;
  clearTimeout(noticeTimer);
  if(o.sticky){ noticeExpireAt = 0; }
  else { noticeExpireAt = Date.now() + 6000; noticeTimer = setTimeout(hideNotice, 6000); }
}
function hideNotice(){
  clearTimeout(noticeTimer);
  $('notice').classList.remove('show');   // 淡出；transition 结束 visibility:hidden，不再拦截鼠标
}
function pushError(msg){
  const text = String(msg || '未知错误').trim();
  if(!text) return;
  showNotice(text);                                   // 错误：红条，6s
}
function clearSensorWarn(){
  // 有效数据帧到达 = 读超时解除：撤掉黄色/橙色警告条，恢复原提示状态
  if(!warnActive) return;
  warnActive = 0;
  hideNotice();
}
$('noticeClose').onclick = () => hideNotice();
function cleanCsvName(p){ return String(p||'').split(/[\\/]/).pop().replace(/\.csv$/i,''); }

// 时钟
setInterval(()=>{$('clock').textContent=new Date().toLocaleString('zh-CN',{hour12:false});},1000);

// ---------- 与 Electron 主进程通信 ----------
const api = window.esdApi;
if(api){
  // 阶段 3：页脚显示版本号（invoke 必须消费返回值，否则拿不到版本）。
  // 失败静默：版本号只是辅助信息，取不到不影响任何功能。
  if(api.getAppVersion){
    api.getAppVersion().then(info => {
      const el = $('appVersion');
      if(!el || !info || !info.version) return;
      el.textContent = '· v' + info.version + (info.packaged ? '' : '（开发模式）');
      el.title = '版本 ' + info.version + ' · Electron ' + (info.electron || '?') + ' · Node ' + (info.node || '?');
    }).catch(() => {});
  }
  api.onPorts(ports=>{
    const sel=$('port'); const cur=sel.value;
    sel.innerHTML='<option value="">-- 选择串口 --</option>'+ports.map(p=>
      `<option value="${p.path}">${p.path}${p.manufacturer?' · '+p.manufacturer:''}</option>`).join('');
    sel.value=cur;
  });
  api.onMessage(msg=>{
    if(msg.type==='ports'){ /* 兼容 */ }
    if(msg.type==='status'){
      if(msg.connected){
        curPort = msg.port || curPort;
        setConnState('online');
        seriesData = [];
        clearSensorWarn();
      } else {
        curPort = '';
        setConnState('idle');
        clearSensorWarn();   // 连接断开时撤掉过期的读超时警告（后续由断连提示接管）
      }
    }
    if(msg.type==='data'){
      clearSensorWarn();                   // 有效数据帧到达：读超时警告解除
      renderData(msg.data);                // ★ 方案 B：只渲染，不改按钮/连接态
    }
    // 传感器读超时分级警告（worker 高频轮询保护）：黄条 sticky，持续直到数据恢复
    if(msg.type==='warn'){
      if(warnActive >= (msg.level||1)) return;   // 已在显示同级/更高级，不覆盖
      warnActive = msg.level || 1;
      showNotice(msg.msg, {kind:'warn', sticky:true});
    }
    if(msg.type==='csv'){ $('stText').title='CSV 已保存至：'+msg.file; $('csvInfo').textContent='CSV: '+msg.file.split(/[\\/]/).pop(); }
    if(msg.type==='csv-done'){
      const name = cleanCsvName(msg.file);
      $('csvInfo').textContent = '已保存 ' + msg.count + ' 条 · ' + name;
      $('csvInfo').title = 'CSV 完整路径：' + msg.file;
      $('stText').title = 'CSV 已保存至：' + msg.file;
    }
    if(msg.type==='error'){
      pushError(msg.msg);                    // ★ 方案 B：瞬时错误只入提示条，绝不改按钮/连接态
      // 启动失败由 worker exit 的 status:false 收口，不再判断 connecting
      $('stText').title=msg.msg;
      // R3：弹层开着时错误内联显示（提示条会被 .mask z-index:50 盖住）
      if($('alarmMask').classList.contains('show') && typeof showDialogError === 'function'){
        showDialogError(msg.msg);
      }
    }
  });
  // 连接类型切换：本地串口 / 串口服务器(TCP)，两组参数互斥显示
  function applyConnType(){
    const isTcp = $('connType').value === 'tcp';
    $('localConn').hidden = isTcp;
    $('tcpConn').hidden = !isTcp;
    $('refresh').style.display = isTcp ? 'none' : '';
  }
  $('connType').addEventListener('change', applyConnType);
  applyConnType();
  // 回显上次保存的连接配置（ESD-CONFIG/connection-config.json）：每次开始采集时写盘，
  // 重启后自动填回；只回填合法字段，避免残缺旧配置覆盖界面默认值。
  function applyConnConfig(c){
    if(!c || typeof c !== 'object') return;
    if(c.connType === 'serial' || c.connType === 'tcp') $('connType').value = c.connType;
    if(typeof c.tcpHost === 'string' && c.tcpHost) $('tcpHost').value = c.tcpHost;
    if(Number.isFinite(c.tcpPort) && c.tcpPort > 0) $('tcpPort').value = c.tcpPort;
    if(typeof c.port === 'string' && c.port) $('port').value = c.port;
    if(Number.isFinite(c.baud) && c.baud > 0) $('baud').value = String(c.baud);
    if(Number.isFinite(c.slave) && c.slave >= 1 && c.slave <= 15) $('slave').value = c.slave;
    if(Number.isFinite(c.interval) && c.interval >= 200) $('interval').value = c.interval;
    if(typeof c.saveCsv === 'boolean') $('saveCsv').checked = c.saveCsv;
    applyConnType();
  }
  if(api.onConnConfig) api.onConnConfig(applyConnConfig);
  if(api.connGetConfig) api.connGetConfig().then(applyConnConfig).catch(function(){});
  // 连接区任一参数变动即自动保存（防抖 400ms 写盘 ESD-CONFIG/connection-config.json），
  // 不再依赖"开始采集"触发——填好 IP/端口等参数后哪怕直接关程序也不丢。
  var _connSaveTimer = null;
  function collectConnConfig(){
    return { connType: $('connType').value,
      tcpHost: $('tcpHost').value.trim(), tcpPort: +$('tcpPort').value,
      port: $('port').value, baud: +$('baud').value,
      slave: +$('slave').value, interval: +$('interval').value,
      saveCsv: $('saveCsv').checked };
  }
  function queueConnSave(){
    if(!api.connSetConfig) return;
    if(_connSaveTimer) clearTimeout(_connSaveTimer);
    _connSaveTimer = setTimeout(function(){ try{ api.connSetConfig(collectConnConfig()); }catch(e){} }, 400);
  }
  ['connType','tcpHost','tcpPort','port','baud','slave','interval','saveCsv'].forEach(function(id){
    var el = $(id); if(!el) return;
    el.addEventListener('change', queueConnSave);
    if(el.tagName === 'INPUT' && el.type !== 'checkbox') el.addEventListener('input', queueConnSave);
  });
  $('refresh').onclick=()=>api.listPorts();
  // 串口服务器 TCP 测试连接：连一次并读一帧传感器数值，验证 IP/端口/从站/接线是否真的通
  $('tcpTest').onclick=async ()=>{
    const host=$('tcpHost').value.trim(), port=+$('tcpPort').value, slave=+$('slave').value;
    const btn=$('tcpTest'), badge=$('tcpTestBadge');
    if(!host){ showNotice('请填写串口服务器 IP', {kind:'info'}); return; }
    if(!(port>0 && port<=65535)){ showNotice('端口需在 1~65535 之间', {kind:'info'}); return; }
    btn.disabled=true; btn.textContent='测试中…'; badge.hidden=true;
    try{
      const r=await api.sensorTcpTest({tcpHost:host, tcpPort:port, slave:slave});
      if(r && r.ok){
        badge.textContent='✓ 收到数据'; badge.className='tcp-test-badge ok';
        showNotice('✓ 连接正常 · ' + r.msg, {kind:'info'});
      }else{
        badge.textContent='✗ 未收到数据'; badge.className='tcp-test-badge fail';
        showNotice('测试失败：' + (r && r.msg ? r.msg : '未知错误'));
      }
    }catch(err){
      badge.textContent='✗ 测试异常'; badge.className='tcp-test-badge fail';
      showNotice('测试失败：' + (err && err.message ? err.message : String(err)));
    }finally{
      badge.hidden=false; btn.disabled=false; btn.textContent='测试连接';
    }
  };
  // P2-1：运行中切换勾选不立即新建文件（选"下次生效"），给青色 info 提示
  $('saveCsv').addEventListener('change', ()=>{
    if(connState==='online' || connState==='connecting'){
      showNotice('CSV 勾选将在下次开始采集时生效', {kind:'info'});
    }
  });
  $('start').onclick=()=>{
    const isTcp = $('connType').value === 'tcp';
    let cfg;
    if(isTcp){
      const host = $('tcpHost').value.trim();
      const tp = +$('tcpPort').value;
      if(!host){ showNotice('请填写串口服务器 IP', {kind:'info'}); return; }
      if(!(tp>0 && tp<=65535)){ showNotice('端口需在 1~65535 之间', {kind:'info'}); return; }
      cfg = {connType:'tcp', tcpHost:host, tcpPort:tp,
        slave:+$('slave').value, interval:+$('interval').value, saveCsv:$('saveCsv').checked};
      curPort = host + ':' + tp;
    }else{
      const port=$('port').value;
      if(!port){ showNotice('请先选择串口', {kind:'info'}); return; }
      cfg = {connType:'serial', port, baud:+$('baud').value, slave:+$('slave').value,
        interval:+$('interval').value, saveCsv:$('saveCsv').checked};
      curPort = port;
    }
    unlockAudio();
    if(!$('saveCsv').checked) $('csvInfo').textContent='';
    setConnState('connecting');                                   // ★ P2-10 立即反馈
    api.start(cfg);
  };
  $('stop').onclick=()=>{
    setConnState('idle');                                         // ★ 乐观回退按钮
    api.stop();
  };
  $('mock').onclick=()=>{
    unlockAudio();
    if(!$('saveCsv').checked) $('csvInfo').textContent='';
    setConnState('connecting');
    api.start({mock:true, saveCsv:$('saveCsv').checked});
  };
  $('floatBtn').onclick=()=>api.toggleFloat();

  // ===== P2-3 弹层焦点管理（基于 .mask.show / .dlg / .dlg input）=====
  const FOCUSABLE = '.dlg input:not(:disabled), .dlg button:not(:disabled), .dlg [tabindex]:not([tabindex="-1"])';
  let lastFocused = null;
  function openDialog(){
    lastFocused = document.activeElement;
    clearDialogError();
    $('alarmMask').classList.add('show');
    $('alarmMask').setAttribute('aria-hidden','false');
    requestAnimationFrame(()=>{
      const first = $('alarmMask').querySelector('.dlg input:not(:disabled)');
      if(first) first.focus();
    });
    document.addEventListener('keydown', onDialogKey, true);
  }
  function closeDialog(){
    $('alarmMask').classList.remove('show');
    $('alarmMask').setAttribute('aria-hidden','true');
    document.removeEventListener('keydown', onDialogKey, true);
    if(lastFocused && lastFocused.focus) lastFocused.focus();
  }
  function onDialogKey(e){
    const mask = $('alarmMask');
    if(!mask.classList.contains('show')) return;
    if(e.key === 'Escape'){ e.preventDefault(); closeDialog(); return; }
    if(e.key !== 'Tab') return;
    const nodes = Array.from(mask.querySelectorAll(FOCUSABLE))
                       .filter(el => el.offsetParent !== null);
    if(!nodes.length) return;
    const first = nodes[0], last = nodes[nodes.length - 1];
    if(e.shiftKey && document.activeElement === first){ e.preventDefault(); last.focus(); }
    else if(!e.shiftKey && document.activeElement === last){ e.preventDefault(); first.focus(); }
    else if(!mask.contains(document.activeElement)){ e.preventDefault(); first.focus(); }
  }
  function showDialogError(msg){
    const el = $('cfgError');
    if(!el) return;
    el.textContent = msg; el.hidden = false;
    const first = $('alarmMask').querySelector('.dlg input[type=number]');
    if(first) first.focus();
  }
  function clearDialogError(){
    const el = $('cfgError');
    if(el){ el.textContent = ''; el.hidden = true; }
  }
  $('alarmBtn').onclick   = () => { unlockAudio(); if(api.getAlarmConfig) api.getAlarmConfig().then(alarmFillForm).catch(function(){}); openDialog(); };
  $('cfgCancel').onclick  = () => closeDialog();
  $('alarmMask').onclick  = e => { if(e.target === $('alarmMask')) closeDialog(); };
  $('cfgTest').onclick=()=>{ playAlarm(3); };   // 试听红色三连音；点击本身即手势，无需 unlock
  $('cfgSave').onclick=()=>{
    const t1=+$('cfgT1').value, t2=+$('cfgT2').value, t3=+$('cfgT3').value;
    if(!(t1>0 && t2>t1 && t3>t2)){
      showDialogError('阈值需满足：一级 < 二级 < 三级，且均为正数'); return;
    }
    if(t3>3000){ showDialogError('三级阈值不能超过量程 3000 V'); return; }   // P2-8
    api.setAlarmConfig({ beep:$('cfgBeep').checked, t1, t2, t3 });
    clearDialogError();
    $('cfgSaved').classList.add('show');
    setTimeout(()=>$('cfgSaved').classList.remove('show'), 1800);
  };
  // 重置：恢复出厂默认（蜂鸣开 / 黄500 橙1000 红1500），立即写盘并广播到两个窗口
  $('cfgReset').onclick=()=>{
    clearDialogError();
    const def = { beep:true, t1:500, t2:1000, t3:1500 };
    $('cfgBeep').checked = def.beep;
    $('cfgT1').value = def.t1;
    $('cfgT2').value = def.t2;
    $('cfgT3').value = def.t3;
    api.setAlarmConfig(def);
    const tip = $('cfgSaved');
    tip.textContent = '✓ 已重置';
    tip.classList.add('show');
    setTimeout(()=>{ tip.classList.remove('show'); tip.textContent='✓ 已保存'; }, 1800);
  };
  // 表单回显：广播（保存/重置后）与打开弹窗时的 GET 返回值共用。
  // 阶段 2 起 GET 走 invoke/handle，不再 reply 到广播频道，必须取返回值回显。
  function alarmFillForm(cfg){
    if(!cfg) return;
    $('cfgBeep').checked = !!cfg.beep;
    $('cfgT1').value = cfg.t1;
    $('cfgT2').value = cfg.t2;
    $('cfgT3').value = cfg.t3;
    alarmCfg = cfg;
    updateArcGradient(cfg);   // 色带分界跟随报警阈值
  }
  api.onAlarmConfig(alarmFillForm);
  api.onBeep(info=>playAlarm(info && info.level));   // 主进程判级后推送的蜂鸣指令，带等级

  // ===== 继电器设置弹层（IP/端口/DO 路号，主进程热切换）=====
  let relayLastFocused = null;
  const RELAY_FOCUSABLE = '#relayDlg input:not(:disabled), #relayDlg button:not(:disabled)';
  function relayClearMsg(){
    const err = $('relayError'); if(err){ err.textContent=''; err.hidden=true; }
    const res = $('relayTestResult'); if(res){ res.textContent=''; res.hidden=true; }
  }
  function relayShowError(msg){
    const el = $('relayError'); if(!el) return;
    el.textContent = msg; el.hidden = false; $('relayHost').focus();
  }
  // 表单回显：主进程广播（保存后/启动时）与打开弹窗时的 GET 返回值共用同一套填充。
  // 阶段 2 起 GET 走 invoke/handle，不再 reply 到广播频道，必须取返回值回显。
  function relayFillForm(cfg){
    if(!cfg) return;
    $('relayEnabled').checked = !!cfg.enabled;
    $('relayHost').value = cfg.host;
    $('relayPort').value = cfg.port;
    $('relayDo').value = cfg.doIndex;
    $('relaySlave').value = cfg.slaveId;
    $('relayInvert').checked = !!cfg.invertLogic;
  }
  function openRelayDialog(){
    relayLastFocused = document.activeElement;
    relayClearMsg();
    if(api.fanRelayGetConfig) api.fanRelayGetConfig().then(relayFillForm).catch(function(){});
    $('relayMask').classList.add('show');
    $('relayMask').setAttribute('aria-hidden','false');
    requestAnimationFrame(()=>$('relayHost').focus());
    document.addEventListener('keydown', onRelayKey, true);
  }
  function closeRelayDialog(){
    $('relayMask').classList.remove('show');
    $('relayMask').setAttribute('aria-hidden','true');
    document.removeEventListener('keydown', onRelayKey, true);
    if(relayLastFocused && relayLastFocused.focus) relayLastFocused.focus();
  }
  function onRelayKey(e){
    const mask = $('relayMask');
    if(!mask.classList.contains('show')) return;
    if(e.key==='Escape'){ e.preventDefault(); closeRelayDialog(); return; }
    if(e.key!=='Tab') return;
    const nodes = Array.from(mask.querySelectorAll(RELAY_FOCUSABLE)).filter(el=>el.offsetParent!==null);
    if(!nodes.length) return;
    const first=nodes[0], last=nodes[nodes.length-1];
    if(e.shiftKey && document.activeElement===first){ e.preventDefault(); last.focus(); }
    else if(!e.shiftKey && document.activeElement===last){ e.preventDefault(); first.focus(); }
    else if(!mask.contains(document.activeElement)){ e.preventDefault(); first.focus(); }
  }
  function relayReadForm(){
    return {
      enabled: $('relayEnabled').checked,
      host: $('relayHost').value.trim(),
      port: +$('relayPort').value,
      doIndex: +$('relayDo').value,
      slaveId: +$('relaySlave').value,
      invertLogic: $('relayInvert').checked
    };
  }
  $('relayBtn').onclick = openRelayDialog;
  $('relayCancel').onclick = closeRelayDialog;
  $('relayMask').onclick = e => { if(e.target===$('relayMask')) closeRelayDialog(); };
  $('relayTest').onclick = async () => {
    relayClearMsg();
    const cfg = relayReadForm();
    if(!cfg.host){ relayShowError('请先填写服务器 IP'); return; }
    if(!(cfg.port>0 && cfg.port<=65535)){ relayShowError('端口需在 1~65535 之间'); return; }
    const btn = $('relayTest');
    btn.disabled = true; const old = btn.textContent; btn.textContent = '连接中…';
    try {
      const r = await api.fanRelayTest(cfg);
      const res = $('relayTestResult');
      res.hidden = false;
      res.style.color = r && r.ok ? 'var(--ok)' : 'var(--red)';
      res.textContent = (r && r.ok ? '✓ ' : '✗ ') + (r && r.msg ? r.msg : '未知结果');
    } catch(err) {
      const res = $('relayTestResult'); res.hidden=false; res.style.color='var(--red)';
      res.textContent = '✗ 测试失败：' + (err && err.message ? err.message : err);
    } finally {
      btn.disabled = false; btn.textContent = old;
    }
  };
  $('relaySave').onclick = () => {
    relayClearMsg();
    const cfg = relayReadForm();
    if(!cfg.host){ relayShowError('请先填写服务器 IP'); return; }
    if(!(cfg.port>0 && cfg.port<=65535)){ relayShowError('端口需在 1~65535 之间'); return; }
    if(!(cfg.doIndex>=1 && cfg.doIndex<=4)){ relayShowError('DO 路号需在 1~4 之间'); return; }
    if(!(cfg.slaveId>=1 && cfg.slaveId<=255)){ relayShowError('从站地址需在 1~255 之间'); return; }
    api.fanRelaySetConfig(cfg);
    const tip = $('relaySaved');
    tip.textContent = '✓ 已保存并生效';
    tip.classList.add('show');
    setTimeout(()=>tip.classList.remove('show'), 1800);
  };
  api.onFanRelayConfig(relayFillForm);

  // ===== 风机阈值设置弹层（启动线/停止线）=====
  let thresholdLastFocused = null;
  const THRESHOLD_FOCUSABLE = '#thresholdDlg input:not(:disabled), #thresholdDlg button:not(:disabled)';
  function thresholdClearMsg(){
    const err=$('thresholdError'); err.hidden=true; err.textContent='';
    $('thresholdSaved').classList.remove('show');
  }
  function thresholdShowError(msg){
    const err=$('thresholdError'); err.textContent=msg; err.hidden=false;
    $('thresholdSaved').classList.remove('show');
  }
  function openThresholdDialog(){
    thresholdLastFocused = document.activeElement;
    thresholdClearMsg();
    if(api.fanThresholdGet) api.fanThresholdGet().then(thresholdFillForm).catch(function(){});
    $('thresholdMask').classList.add('show');
    $('thresholdMask').setAttribute('aria-hidden','false');
    requestAnimationFrame(()=>$('fanStartInput').focus());
    document.addEventListener('keydown', onThresholdKey, true);
  }
  function closeThresholdDialog(){
    $('thresholdMask').classList.remove('show');
    $('thresholdMask').setAttribute('aria-hidden','true');
    document.removeEventListener('keydown', onThresholdKey, true);
    if(thresholdLastFocused && thresholdLastFocused.focus) thresholdLastFocused.focus();
  }
  function onThresholdKey(e){
    const mask=$('thresholdMask');
    if(!mask.classList.contains('show')) return;
    if(e.key==='Escape'){ e.preventDefault(); closeThresholdDialog(); return; }
    if(e.key!=='Tab') return;
    const nodes=Array.from(mask.querySelectorAll(THRESHOLD_FOCUSABLE)).filter(el=>el.offsetParent!==null);
    if(!nodes.length) return;
    const first=nodes[0], last=nodes[nodes.length-1];
    if(e.shiftKey && document.activeElement===first){ e.preventDefault(); last.focus(); }
    else if(!e.shiftKey && document.activeElement===last){ e.preventDefault(); first.focus(); }
    else if(!mask.contains(document.activeElement)){ e.preventDefault(); first.focus(); }
  }
  function thresholdShowSaved(){
    const tip=$('thresholdSaved'); tip.classList.add('show');
    setTimeout(()=>tip.classList.remove('show'), 1800);
  }
  $('thresholdBtn').onclick = openThresholdDialog;
  $('thresholdCancel').onclick = closeThresholdDialog;
  $('thresholdMask').onclick = e => { if(e.target===$('thresholdMask')) closeThresholdDialog(); };
  $('thresholdSave').onclick = () => {
    thresholdClearMsg();
    const startV=+$('fanStartInput').value, stopV=+$('fanStopInput').value;
    if(!(startV>=1 && startV<=3000)){ thresholdShowError('启动线需在 1~3000 V 之间'); return; }
    if(!(stopV>=1 && stopV<startV)){ thresholdShowError('停止线需 ≥1 且小于启动线'); return; }
    api.fanThresholdSet({ startV, stopV, manualSet:true });
    thresholdShowSaved();
  };
  $('thresholdReset').onclick = () => {
    thresholdClearMsg();
    api.fanThresholdReset();
    thresholdShowSaved();
  };
  // 表单回显：广播（保存/复位后）与打开弹窗时的 GET 返回值共用。
  // 阶段 2 起 GET 走 invoke/handle，不再 reply 到广播频道，必须取返回值回显。
  function thresholdFillForm(cfg){
    if(!cfg) return;
    $('fanStartInput').value = cfg.startV;
    $('fanStopInput').value = cfg.stopV;
    const info=$('thresholdFollowInfo');
    if(cfg.manualSet){
      info.textContent = '当前独立设置（不随报警阈值变化）· 跟随值应为 ' + cfg.followStartV + ' / ' + cfg.followStopV + ' V';
    }else{
      info.textContent = '当前跟随报警红色阈值（' + cfg.followStartV + ' / ' + cfg.followStopV + ' V）· 手改并保存后转为独立';
    }
  }
  api.onFanThreshold(thresholdFillForm);
  if(api.fanThresholdGet) api.fanThresholdGet().then(thresholdFillForm).catch(function(){});   // 初始拉取一次

  // ===== P1-4 / P2-5 风机状态渲染（只读主进程 getState() 快照）=====
  const MODE_LABEL = { auto:'自动', 'manual-on':'强开', 'manual-off':'强关' };
  const FAULT_GUIDE = {
    DATA_TIMEOUT:'数据源超时：检查串口后重新开始采集',
    COMMAND_FAILED:'风机执行失败：检查执行器，或点「强关」复位',
    MAX_RUN_TIMEOUT:'运行超时已安全停机：确认后可重新采集'
  };
  let lastFanState = null, fanStateAt = 0;
  function fanLabel(s){
    // 主状态区只留关键词：待机/启动/运行/停机/强开/强关/故障，细节进悬停提示
    if(s.state==='START_PENDING') return '启动';
    if(s.state==='STOP_PENDING')  return '停机';
    if(s.state==='MANUAL_OFF')    return '强关';
    return s.statusLabel || s.state;
  }
  function renderFan(s){
    if(!s) return;
    lastFanState = s; fanStateAt = Date.now();
    const el = $('fanState');
    // 点动试开：状态机 mode/state 未变（可能是强关待机），但风机实际在转，如实显示避免误判不同步。
    const jog = !!s.jogHold && s.state !== 'FAULT';
    el.textContent = jog ? '试开' : fanLabel(s);
    el.className = 'fanbar-state'
      + (jog || s.state==='ON'||s.state==='MANUAL_ON' ? ' on'
         : s.state==='FAULT' ? ' fault'
         : (s.state==='START_PENDING'||s.state==='STOP_PENDING') ? ' pending' : '');
    el.setAttribute('aria-label', '风机：' + (jog ? '试开' : fanLabel(s)) + (s.reason ? '，' + s.reason : ''));
    const rr = $('fanReason');
    let reason = s.reason || '';
    if(jog) reason = '点动试开中（风机保持开启，切模式/停止采集恢复） · ' + reason;
    const guide = (s.state==='FAULT')
      ? (FAULT_GUIDE[(s.alarm && s.alarm.type)] || '请切「强关」复位后重连')
      : '';
    // 界面只保留主状态关键词（待机/启动/停机/运行/强开/强关/故障/试开），
    // 主状态区之外不再显示任何小字（含停机/启动等原因词），详情全部收进悬停提示。
    const mainText = jog ? '试开' : fanLabel(s);
    rr.textContent = '';
    rr.title = (reason + (guide ? ' · ' + guide : '')) || mainText;
    $('fanStartV').textContent = s.startV;
    $('fanStopV').textContent  = s.stopV;
    $('fanMode').textContent   = MODE_LABEL[s.mode] || s.mode;
    $('fanAuto').classList.toggle('active', s.mode==='auto');
    $('fanOn').classList.toggle('active',   s.mode==='manual-on');
    $('fanOff').classList.toggle('active',  s.mode==='manual-off');
    tickFanPending();                                    // 立即刷新一次进度
  }
  // P2-5：PENDING 期间按本地时钟推进百分比（主进程仅在状态/原因变化时广播）
  function tickFanPending(){
    const s = lastFanState; if(!s) return;
    if(s.state!=='START_PENDING' && s.state!=='STOP_PENDING') return;
    const need = s.state==='START_PENDING' ? s.tOnMs : s.tOffMs;
    if(!(need > 0)) return;
    const done = Math.min(need, (s.pendingMs||0) + (Date.now()-fanStateAt));
    const pct  = Math.min(100, Math.round(done/need*100));
    // 小字不显示（与 renderFan 一致），确认进度与电压详情只进悬停提示。
    $('fanReason').textContent = '';
    $('fanReason').title = '确认中 ' + pct + '%（' + (done/1000).toFixed(1) + '/' + (need/1000).toFixed(1) + 's）· ' + (s.reason||'');
  }
  setInterval(tickFanPending, 500);
  api.onFanState(renderFan);                             // 订阅广播
  api.fanGetState().then(renderFan);                     // 初始拉取快照

  // 硬件真实状态（每秒读 DO）：独立于软件意图状态显示，脱节时红色告警。
  function renderFanHardware(hw){
    if(!hw) return;
    const el = $('fanHwState');
    if(hw.simulated){ el.textContent='硬件：模拟'; el.className='hwstate hw-off';
      el.title='当前为模拟模式，无硬件状态反馈'; return; }
    if(hw.stale){ el.style.display='none';
      el.title=(hw.error||'读 DO 状态失败')+' —— 本次读取失败，暂用上次读数；连续 3 次失败才告警'; return; }
    if(!hw.ok){ el.style.display='none';   // 读取失败时整个徽标隐藏，恢复读回后自动重现
      el.title=(hw.error||'读 DO 状态失败')+' —— 检查 TCP 连接/防火墙/设备 3022 口'; return; }
    // el.style.display='';   // 硬件状态读回正常，不恢复显示徽标
    const on = !!hw.do1;
    const mismatch = !!hw.mismatch;
    // 手动指令待重发：链路重连中，指令尚未送达，DO1 仍是旧态属预期暂态。
    // 显示中性提示而非误导性的红色「状态不一致」，链路恢复补发后自动消除。
    if(hw.pendingManual){
      el.textContent='硬件：指令重发中'; el.className='hwstate hw-fail';
      el.title='风机链路重连中，手动指令待链路恢复后自动补发（每秒读取 DO1，暂不问断判定）'; return;
    }
    el.textContent = '硬件：' + (on ? '运行中' : '已停止');
    el.className = 'hwstate ' + (mismatch ? 'hw-mismatch' : on ? 'hw-on' : 'hw-off');
    // 最近一次自动补发时间（5s 内有效），让 tooltip 自包含展示补发结果，无需看横幅。
    const _fmtT = (t) => (t ? new Date(t).toLocaleTimeString('zh-CN',{hour12:false}) : '');
    const _startInfo = hw.lastStartReconcileAt && (Date.now()-hw.lastStartReconcileAt<5000)
      ? '，已自动补发开机帧（'+_fmtT(hw.lastStartReconcileAt)+'）' : '';
    const _stopInfo = hw.lastStopReconcileAt && (Date.now()-hw.lastStopReconcileAt<5000)
      ? '，已自动补发停机帧（'+_fmtT(hw.lastStopReconcileAt)+'）' : '';
    el.title = mismatch
      ? (hw.expectedOn
          ? ('⚠ 启动未生效：软件期望开机但风机实际未转（DO1 每秒读取正常，非读取失败）；连续确认约 2 秒后自动补发开机帧' + _startInfo
             + '，若仍不转请检查继电器/接线/风机供电，或再点一次「强开」')
          : ('⚠ 状态不一致（读数正常，不是读取失败）：软件待机，但风机实际仍在转（DO1 每秒读取），将自动补发停机帧' + _stopInfo))
      : ('继电器 DO1 实际' + (on?'闭合':'断开') + '，每秒读取 · ' + (hw.at||''));
  }
  if(api.onFanHardware) api.onFanHardware(renderFanHardware);
  if(api.fanGetHardware) api.fanGetHardware().then(renderFanHardware);

  // 手动按钮 → API 映射（命令级广播由主进程 fan-set-mode/fan-test 完成，无需前端手动刷新）
  $('fanAuto').onclick     = () => api.fanSetMode('auto');
  $('fanOn').onclick       = () => api.fanSetMode('manual-on');
  $('fanOff').onclick      = () => api.fanSetMode('manual-off');
  // 点动按钮已隐藏，存在性守卫防止 null.onclick 抛错中断后续初始化
  //（此处是顶层作用域，不能复用 setConnState 内的局部常量）。
  const bindTestOn = $('fanTestOn'), bindTestOff = $('fanTestOff');
  if (bindTestOn)  bindTestOn.onclick  = () => api.fanTest('on');
  if (bindTestOff) bindTestOff.onclick = () => api.fanTest('off');

  // 方案 A 收敛保险：主世界把真实 CSS 视口回报主进程，等比重算 zoom。
  // 视口数据总是最新的，可覆盖主进程 resize 事件早于 webContents 内容区更新的时序差。
  let fitZoomTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(fitZoomTimer);
    fitZoomTimer = setTimeout(() => {
      if(api.reportViewport) api.reportViewport(innerWidth, innerHeight);
    }, 60);
  });
  if(api.reportViewport) api.reportViewport(innerWidth, innerHeight);

  // 双模式布局：主进程判定最大化/全屏且宽高比不过大时下发动态模式；过扁窗口回退等比版式。
  // 切换后派发 resize，复用既有 chart.resize() 与 reportViewport() 收敛链路。
  if(api.onLayoutMode) api.onLayoutMode(mode => {
    const on = !!(mode && mode.dynamic);
    if(document.body.classList.contains('dynamic') === on) return;
    document.body.classList.toggle('dynamic', on);
    window.dispatchEvent(new Event('resize'));
  });

  api.listPorts();
}else{
  // 浏览器直接打开时的提示
  $('stDot').className='dot';
  $('stText').textContent=$('connInfo').textContent='未在桌面应用中运行';
  showNotice('请在 Electron 中运行', {kind:'info', sticky:true});
  $('stText').title='此页面需在 Electron 桌面应用中运行，才能访问串口';
}
