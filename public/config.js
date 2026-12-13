/* SONIC CORE server address config
 * APP (file:// protocol): probe each candidate at startup, use the first reachable one.
 * Web (http:// served): same-origin, no candidates needed.
 * 10.0.2.2  -> Android emulator maps to PC host
 * 127.0.0.1  -> some emulators map loopback to host
 * 192.168.0.154 -> PC LAN IP (works when emulator shares LAN / on real phone via LAN)
 * After deploying to Altare server, replace candidates with your server address only.
 */
(function () {
  var cfg = { apiCandidates: [] };
  if (location.protocol === 'file:') {
    cfg.apiCandidates = [
      'http://10.0.2.2:9800',
      'http://127.0.0.1:9800',
      'http://192.168.0.154:9800'
    ];
  }
  window.SC_CONFIG = cfg;
})();
