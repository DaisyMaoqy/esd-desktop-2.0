/**
 * core/paths.js — 数据路径唯一真源（阶段 1 从 main.js 纯搬移）
 *
 * 原 main.js 中散落的 dataRoot()/legacyRoot()/各 *ConfigPath()/csvBaseDir()
 * 集中到这里。设计为工厂函数 createPaths(app, execPath)，把 Electron 的 app
 * 与 process.execPath 显式注入，使本模块脱离 Electron 也可被单元测试。
 *
 * 行为与原实现逐字一致：
 *   - dataRoot: 打包后 = exe 同级目录；开发时 = app.getAppPath()（项目根）
 *   - legacyRoot: 打包后 = userData(%APPDATA%/<app>)；开发时 = 项目根
 *   - 各配置文件在 <dataRoot>/ESD-CONFIG/ 下，CSV 在 ESD-CSV/，日志在 ESD-FanLog/
 */
'use strict';

const path = require('path');

function createPaths(app, execPath) {
  /** 数据根目录：打包后 exe 同级，开发时项目根。 */
  function dataRoot() {
    return app.isPackaged ? path.dirname(execPath) : app.getAppPath();
  }

  /** 旧版数据根：仅用于 legacy 回退读取。打包后 userData，开发时同项目根。 */
  function legacyRoot() {
    return app.isPackaged ? app.getPath('userData') : app.getAppPath();
  }

  const CONFIG_DIR = 'ESD-CONFIG';
  const CSV_DIR = 'ESD-CSV';
  const FAN_LOG_DIR = 'ESD-FanLog';

  function configDir() { return path.join(dataRoot(), CONFIG_DIR); }
  function legacyConfigDir() { return path.join(legacyRoot(), CONFIG_DIR); }
  function csvDir() { return path.join(dataRoot(), CSV_DIR); }
  function fanLogDir() { return path.join(dataRoot(), FAN_LOG_DIR); }

  // 5 套配置文件名（唯一真源）
  const FILES = {
    connection: 'connection-config.json',
    alarm: 'alarm-config.json',
    fanThreshold: 'fan-threshold-config.json',
    fanRelay: 'fan-relay-config.json',
    floatView: 'float-view-config.json'
  };

  function configPath(name) { return path.join(configDir(), name); }
  function legacyConfigPath(name) { return path.join(legacyConfigDir(), name); }

  return {
    dataRoot,
    legacyRoot,
    configDir,
    legacyConfigDir,
    csvDir,
    fanLogDir,
    FILES,
    configPath,
    legacyConfigPath,
    connectionConfigPath: () => configPath(FILES.connection),
    alarmConfigPath: () => configPath(FILES.alarm),
    fanThresholdConfigPath: () => configPath(FILES.fanThreshold),
    fanRelayConfigPath: () => configPath(FILES.fanRelay),
    floatViewConfigPath: () => configPath(FILES.floatView)
  };
}

module.exports = { createPaths };
