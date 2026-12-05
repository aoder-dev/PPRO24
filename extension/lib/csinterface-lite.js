/*
 * csinterface-lite.js
 * -------------------
 * A tiny, dependency-free subset of Adobe's CSInterface.js.
 *
 * Only four things are needed by this panel:
 *   CSInterface#evalScript(script, callback)
 *   CSInterface#getSystemPath(SystemPath.EXTENSION)
 *   CSInterface#getHostEnvironment()
 *   CSInterface#addEventListener / THEME_COLOR_CHANGED_EVENT
 *
 * If you would rather ship Adobe's official file, drop CSInterface.js from
 * CEP-Resources into lib/ and change the <script> tag in index.html — the
 * public surface used here is identical.
 */
(function (global) {
  'use strict';

  var SystemPath = {
    USER_DATA: 'userData',
    COMMON_FILES: 'commonFiles',
    MY_DOCUMENTS: 'myDocuments',
    APPLICATION: 'application',
    EXTENSION: 'extension',
    HOST_APPLICATION: 'hostApplication'
  };

  var EXTENSION_ID = 'com.scenepack.builder.panel';

  function CSInterface() {}

  CSInterface.prototype.evalScript = function (script, callback) {
    var cep = global.__adobe_cep__;
    var done = (typeof callback === 'function') ? callback : function () {};
    if (!cep || typeof cep.evalScript !== 'function') {
      // Loaded in a plain browser (design preview): answer with a clear marker.
      setTimeout(function () { done('EvalScript error: not running inside CEP.'); }, 0);
      return;
    }
    // CEP's native evalScript() requires a callback *function*; a named global
    // (string) is not supported, so pass a closure just like Adobe's CSInterface.
    try {
      cep.evalScript(script, function (result) {
        try { done(result); } catch (e) { /* keep the host bridge alive */ }
      });
    } catch (err) {
      done('EvalScript error: ' + (err && err.message ? err.message : err));
    }
  };

  CSInterface.prototype.getSystemPath = function (pathType) {
    var cep = global.__adobe_cep__;
    if (!cep || typeof cep.getSystemPath !== 'function') { return ''; }
    var path;
    try { path = String(cep.getSystemPath(pathType)); } catch (e) { return ''; }
    try { path = decodeURI(path); } catch (e2) { /* keep the raw path */ }
    // CEP returns a file:// URL; ExtendScript's $.evalFile wants an OS path.
    if (/^file:\/\/\/[A-Za-z]:[\\/]/.test(path)) {
      path = path.replace(/^file:\/\/\//, '');          // Windows: file:///C:/...
    } else {
      path = path.replace(/^file:\/\//, '');            // macOS: file:///Users/...
    }
    return path;
  };

  CSInterface.prototype.getHostEnvironment = function () {
    var cep = global.__adobe_cep__;
    if (cep && typeof cep.getHostEnvironment === 'function') {
      try { return JSON.parse(cep.getHostEnvironment()); } catch (e) { return {}; }
    }
    return {};
  };

  CSInterface.prototype.getExtensionID = function () {
    var cep = global.__adobe_cep__;
    if (cep && typeof cep.getExtensionId === 'function') return cep.getExtensionId();
    return EXTENSION_ID;
  };

  CSInterface.prototype.addEventListener = function (type, listener, scope) {
    var cep = global.__adobe_cep__;
    if (cep && typeof cep.addEventListener === 'function') cep.addEventListener(type, listener, scope);
  };

  CSInterface.prototype.removeEventListener = function (type, listener, scope) {
    var cep = global.__adobe_cep__;
    if (cep && typeof cep.removeEventListener === 'function') cep.removeEventListener(type, listener, scope);
  };

  CSInterface.prototype.closeExtension = function () {
    var cep = global.__adobe_cep__;
    if (cep && typeof cep.closeExtension === 'function') cep.closeExtension();
  };

  CSInterface.THEME_COLOR_CHANGED_EVENT = 'com.adobe.csxs.events.ThemeColorChanged';

  global.SystemPath = SystemPath;
  global.CSInterface = CSInterface;
})(window);
