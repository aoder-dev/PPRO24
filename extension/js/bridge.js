/*
 * bridge.js — the only place that talks to ExtendScript.
 *
 * Protocol
 *   panel  -> $._scenepack.invoke("<command>", "<json args>")
 *   host   -> {"ok":true,"data":...} | {"ok":false,"error":"..."}
 *
 * hostscript.jsx must be loaded into the host engine first; boot() does that
 * lazily and is safe to call repeatedly (handy while developing the JSX).
 */
(function (global) {
  'use strict';

  var CS = new global.CSInterface();
  var JSX_RELATIVE_PATH = '/jsx/hostscript.jsx';

  function rawEval(script) {
    return new Promise(function (resolve) {
      CS.evalScript(script, function (result) {
        resolve(typeof result === 'string' ? result : String(result == null ? '' : result));
      });
    });
  }

  function isFatal(raw) {
    return !raw || raw === 'EvalScript error.' || raw.indexOf('EvalScript error') === 0 || raw === 'undefined';
  }

  var bridge = {
    cs: CS,
    ready: false,

    /** Evaluate a raw ExtendScript expression (advanced/debug use). */
    evalScript: rawEval,

    /** Load (or reload) hostscript.jsx into the host engine. */
    boot: function (force) {
      var self = this;
      if (self.ready && !force) return Promise.resolve(true);
      var extPath = CS.getSystemPath(global.SystemPath.EXTENSION);
      if (!extPath) {
        return Promise.reject(new Error('Not running inside CEP: cannot resolve the extension folder. Open the panel from Window > Extensions in Premiere Pro.'));
      }
      var jsxPath = extPath + JSX_RELATIVE_PATH;
      // $.evalFile returns undefined on success; any thrown error surfaces as
      // "EvalScript error." instead of a payload.
      return rawEval('$.evalFile(' + JSON.stringify(jsxPath) + ')').then(function (raw) {
        if (isFatal(raw) && raw !== 'undefined') {
          throw new Error('hostscript.jsx failed to load from ' + jsxPath + '. Premiere said: ' + raw);
        }
        return rawEval('$._scenepack && $._scenepack.version');
      }).then(function (version) {
        if (isFatal(version)) {
          throw new Error('hostscript.jsx evaluated but did not expose $._scenepack. Check the file for syntax errors (see the log).');
        }
        self.ready = true;
        self.version = version;
        return version;
      });
    },

    /**
     * Invoke a host command; resolves with res.data, rejects with res.error.
     *
     * ExtendScript runs one call at a time, so calls are queued rather than
     * refused: two panel features asking for something at the same moment (a
     * boot-time sequence refresh and a bin listing, say) must not turn into an
     * "already running" error for the user.
     */
    call: function (command, args) {
      var self = this;
      var run = function () {
        self.busy = true;
        return self.boot().then(function () {
        var script =
          '$._scenepack.invoke(' + JSON.stringify(command) + ', ' +
          JSON.stringify(JSON.stringify(args || {})) + ')';
        return rawEval(script);
        }).then(function (raw) {
          self.busy = false;
          if (isFatal(raw)) {
            throw new Error('The host returned no result for "' + command + '": ' + raw);
          }
          var res;
          try {
            res = JSON.parse(raw);
          } catch (e) {
            throw new Error('Unreadable host response for "' + command + '": ' + String(raw).slice(0, 300));
          }
          if (!res || res.ok !== true) throw new Error((res && res.error) || 'Host command failed.');
          return res.data;
        }, function (err) {
          self.busy = false;
          throw err;
        });
      };

      var result = self.queue.then(run, run);
      // Keep the queue alive after a failure: a rejected command must not stop
      // the next one from running.
      self.queue = result.then(function () { return null; }, function () { return null; });
      return result;
    }
  };

  bridge.queue = Promise.resolve();

  global.SPBHost = bridge;
})(window);
