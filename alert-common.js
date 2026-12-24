(function (global) {
  'use strict';

  var DB = 'https://scuba-5c480-default-rtdb.asia-southeast1.firebasedatabase.app';
  var GROUPS = ['mobile', 'police', 'ambulance', 'hospital'];
  var GROUP_META = {
    mobile: { label: 'Mobile / Community', short: 'Mobile', icon: '📱', hint: 'Residents, volunteers and field responders' },
    police: { label: 'Police', short: 'Police', icon: '🛡️', hint: 'Local police control room and patrol units' },
    ambulance: { label: 'Ambulance', short: 'Ambulance', icon: '🚑', hint: 'Emergency medical transport and paramedics' },
    hospital: { label: 'Hospital', short: 'Hospital', icon: '🏥', hint: 'Emergency departments and triage desks' }
  };
  var SITES = {
    fire: { name: 'Fire Node', node: 'FIRE NODE', call: 'FIRE-01', icon: '🔥', color: '#fb7185', at: [28.038839507178835, 82.48761838684885] },
    flood: { name: 'Flood Node', node: 'FLOOD NODE', call: 'FLOOD-01', icon: '🌊', color: '#22d3ee', at: [28.046092132070758, 82.50463942840659] }
  };

  function normalizeMode(value) {
    var raw = value && typeof value === 'object' ? value.mode : value;
    return raw === 'auto' ? 'auto' : 'manual';
  }

  function newId(prefix) {
    var rand = '';
    if (global.crypto && typeof global.crypto.randomUUID === 'function') {
      rand = global.crypto.randomUUID().replace(/-/g, '').slice(0, 10);
    } else {
      rand = Math.random().toString(36).slice(2, 12);
    }
    return (prefix || 'id') + '_' + Date.now().toString(36) + '_' + rand;
  }

  function buildUrl(path, query) {
    var clean = String(path || '');
    var url = DB + (clean.charAt(0) === '/' ? clean : '/' + clean);
    if (query && typeof query === 'object') {
      var parts = [];
      Object.keys(query).forEach(function (key) {
        if (query[key] !== undefined && query[key] !== null) {
          parts.push(encodeURIComponent(key) + '=' + encodeURIComponent(String(query[key])));
        }
      });
      if (parts.length) url += (url.indexOf('?') >= 0 ? '&' : '?') + parts.join('&');
    }
    return url;
  }

  function requestJson(method, path, body, query) {
    var init = {
      method: method,
      cache: 'no-store',
      headers: { Accept: 'application/json' }
    };
    if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    return fetch(buildUrl(path, query), init).then(function (res) {
      return res.text().then(function (text) {
        var data = null;
        if (text) {
          try { data = JSON.parse(text); } catch (e) { data = text; }
        }
        if (!res.ok) {
          var detail = data && data.error ? String(data.error) : (text ? text.slice(0, 160) : 'HTTP ' + res.status);
          var err = new Error(method + ' ' + path + ' failed (' + res.status + '): ' + detail);
          err.status = res.status;
          err.data = data;
          throw err;
        }
        return data;
      });
    });
  }

  function getJson(path, query) { return requestJson('GET', path, undefined, query); }
  function putJson(path, body) { return requestJson('PUT', path, body); }
  function postJson(path, body) { return requestJson('POST', path, body); }
  function patchJson(path, body) { return requestJson('PATCH', path, body); }
  function deleteJson(path) { return requestJson('DELETE', path); }

  function loadMode() {
    return getJson('/alertSystem/mode.json').then(normalizeMode).catch(function () { return 'manual'; });
  }

  function setMode(mode) {
    var target = mode === 'auto' ? 'auto' : 'manual';
    return putJson('/alertSystem/mode.json', target).then(function () { return target; });
  }

  function loadCenter() {
    return getJson('/alertSystem.json').then(function (data) {
      return data && typeof data === 'object' ? data : {};
    });
  }

  function loadLogs(limit) {
    var n = Math.max(1, Math.min(100, Number(limit) || 40));
    return getJson('/alertLog.json', { orderBy: '"$key"', limitToLast: n }).then(function (raw) {
      if (!raw || typeof raw !== 'object') return [];
      return Object.keys(raw).map(function (key) {
        var item = raw[key] && typeof raw[key] === 'object' ? raw[key] : {};
        return Object.assign({ id: item.id || key, _key: key }, item);
      }).sort(function (a, b) {
        return (Number(b.atMs) || 0) - (Number(a.atMs) || 0);
      });
    });
  }

  function loadSummary() {
    return Promise.all([
      getJson('/alertSystem/mode.json'),
      getJson('/alertSystem/pending.json'),
      getJson('/alertSystem/gateway.json')
    ]).then(function (values) {
      var pendingRaw = values[1] && typeof values[1] === 'object' ? values[1] : {};
      var pending = Object.keys(pendingRaw).map(function (key) {
        return Object.assign({ id: key }, pendingRaw[key] || {});
      }).filter(function (p) { return !p.status || p.status === 'pending'; });
      return {
        mode: normalizeMode(values[0]),
        pending: pending,
        gateway: values[2] && typeof values[2] === 'object' ? values[2] : null
      };
    });
  }

  function watchSummary(callback, intervalMs) {
    var stopped = false;
    var busy = false;
    var timer = null;
    var ms = Number(intervalMs) || 4000;
    function run() {
      if (stopped || busy) return;
      busy = true;
      loadSummary().then(function (summary) {
        if (!stopped) callback(null, summary);
      }).catch(function (err) {
        if (!stopped) callback(err, null);
      }).then(function () {
        busy = false;
      });
    }
    run();
    timer = setInterval(run, ms);
    return function () {
      stopped = true;
      if (timer) clearInterval(timer);
    };
  }

  function gatewayOnline(gateway) {
    if (!gateway || typeof gateway !== 'object') {
      return { online: false, degraded: false, ageS: null, label: 'Gateway not connected' };
    }
    var at = Number(gateway.atMs);
    if (!isFinite(at) || at <= 0) at = Date.parse(gateway.at || '') || 0;
    var ageS = at > 0 ? Math.max(0, (Date.now() - at) / 1000) : null;
    var fresh = ageS !== null && ageS <= 30;
    var online = fresh && gateway.online !== false;
    var degraded = online && !!(gateway.lastPoll && gateway.lastPoll.ok === false);
    var label = !online ? 'Gateway offline' : degraded ? 'Gateway degraded' : 'Gateway online';
    return { online: online, degraded: degraded, ageS: ageS, label: label };
  }

  function formatNpt(ms) {
    var d = new Date(Number(ms) + 5.75 * 3600 * 1000);
    if (!isFinite(d.getTime())) return '--';
    return d.toISOString().slice(0, 16).replace('T', ' ') + ' NPT';
  }

  function timeAgo(ms) {
    var n = Number(ms);
    if (!isFinite(n) || n <= 0) return '--';
    var s = Math.max(0, Math.round((Date.now() - n) / 1000));
    if (s < 5) return 'just now';
    if (s < 60) return s + ' s ago';
    if (s < 3600) return Math.floor(s / 60) + ' min ago';
    if (s < 86400) return Math.floor(s / 3600) + ' h ago';
    return Math.floor(s / 86400) + ' d ago';
  }

  function escapeHtml(value) {
    return String(value === null || value === undefined ? '' : value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function sendCommand(action, extra) {
    var now = Date.now();
    var payload = Object.assign({
      action: action,
      status: 'queued',
      createdAt: new Date(now).toISOString(),
      createdAtMs: now
    }, extra || {});
    return postJson('/alertSystem/commands.json', payload);
  }

  var GATEWAY_CONTROL_URL = 'http://127.0.0.1:8791';

  function simControllerRequest(path, options) {
    var opts = options || {};
    var ms = Number(opts.timeoutMs) || 12000;
    var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = controller ? setTimeout(function () { controller.abort(); }, ms) : null;
    function cleanup() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    }
    var init = {
      method: opts.method || 'GET',
      cache: 'no-store',
      headers: { Accept: 'application/json' }
    };
    if (opts.body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    if (controller) init.signal = controller.signal;
    return fetch(GATEWAY_CONTROL_URL + path, init).catch(function (err) {
      cleanup();
      if (err && err.name === 'AbortError') {
        throw new Error('Local gateway controller timed out. Check that the SIM7600 is not busy and try again.');
      }
      throw new Error('Local gateway controller is not running. Open garudadash.bat, then try again.');
    }).then(function (res) {
      return res.text().then(function (text) {
        cleanup();
        var data = null;
        if (text) {
          try { data = JSON.parse(text); } catch (e) { data = null; }
        }
        if (!res.ok || !data || data.ok === false) {
          throw new Error(data && data.error ? String(data.error) : 'Gateway controller returned HTTP ' + res.status);
        }
        return data;
      });
    });
  }

  function connectGateway(timeoutMs, port) {
    return simControllerRequest('/api/connect', {
      method: 'POST',
      body: port ? { port: String(port) } : {},
      timeoutMs: Number(timeoutMs) || 60000
    });
  }

  function listSimPorts(timeoutMs) {
    return simControllerRequest('/api/sim/ports', { timeoutMs: Number(timeoutMs) || 15000 });
  }

  function getGatewayStatus(timeoutMs) {
    return simControllerRequest('/api/status', { timeoutMs: Number(timeoutMs) || 5000 });
  }

  function bindConnectGateway(buttons, options) {
    var opts = options || {};
    var list = Array.prototype.slice.call(buttons || []).filter(Boolean);
    var select = opts.select || document.getElementById('simPortSelect');
    var busy = false;
    var portsLoaded = false;
    var lastStateKey = '';
    var items = list.map(function (btn) {
      var label = btn.querySelector ? btn.querySelector('.connect-label') : null;
      return { btn: btn, label: label, idle: label ? label.textContent : btn.textContent };
    });
    function render(on) {
      items.forEach(function (item) {
        item.btn.disabled = on;
        item.btn.setAttribute('aria-busy', String(on));
        var text = on ? 'Connecting…' : item.idle;
        if (item.label) item.label.textContent = text;
        else item.btn.textContent = text;
      });
      if (select) select.disabled = on;
    }
    function setOptions(ports, suggestedPort, status) {
      if (!select) return;
      var previous = select.value;
      var firstLoad = !portsLoaded;
      var autoLabel = status && status.connected
        ? 'Auto · connected on ' + (status.port || 'COM')
        : 'Auto-detect SIM7600';
      select.innerHTML = '';
      var autoOpt = document.createElement('option');
      autoOpt.value = '';
      autoOpt.textContent = autoLabel;
      select.appendChild(autoOpt);
      (ports || []).forEach(function (p) {
        if (!p || !p.port) return;
        var opt = document.createElement('option');
        opt.value = p.port;
        var label = String(p.name || 'COM port').replace(/\s*\(COM\d+\)\s*$/i, '');
        opt.textContent = p.port + ' · ' + label + (p.likelySim ? ' (SIM7600 AT)' : '');
        select.appendChild(opt);
      });
      if (previous && (ports || []).some(function (p) { return p && p.port === previous; })) {
        select.value = previous;
      } else if (firstLoad && suggestedPort) {
        select.value = suggestedPort;
      } else {
        select.value = '';
      }
    }
    function loadPorts() {
      return listSimPorts().then(function (data) {
        setOptions(data.ports || [], data.suggestedPort || '', data.status || null);
        portsLoaded = true;
        return data;
      }).catch(function () {
        if (select && select.options.length <= 1) {
          select.innerHTML = '';
          var opt = document.createElement('option');
          opt.value = '';
          opt.textContent = 'Controller offline';
          select.appendChild(opt);
        }
        return null;
      });
    }
    function refreshStatus() {
      return getGatewayStatus().then(function (st) {
        var key = (st.connected ? 'c:' + (st.port || '') : 'n') + '|' + (st.lastError || '');
        if (!portsLoaded || key !== lastStateKey) {
          lastStateKey = key;
          loadPorts();
        }
        return st;
      }).catch(function () { return null; });
    }
    function handle() {
      if (busy) return;
      busy = true;
      render(true);
      var port = select ? select.value : '';
      connectGateway(60000, port).then(function (result) {
        var probe = result && result.probe ? result.probe : {};
        var message = 'SIM7600 connected on ' + (result.port || port || 'COM') + (port ? ' (selected port)' : ' (auto-detected)');
        if (probe.online === false) message += ' · SIM ready, waiting for network registration';
        else if (probe.registered) message += ' · SIM registered, signal ' + probe.csq + '/31';
        if (typeof opts.onToast === 'function') opts.onToast(message, probe.online === false ? 'warn' : 'ok');
        if (typeof opts.onConnected === 'function') opts.onConnected(result);
        portsLoaded = false;
        loadPorts();
      }).catch(function (err) {
        if (typeof opts.onToast === 'function') {
          opts.onToast('Connect Gateway failed: ' + (err && err.message ? err.message : String(err)), 'bad');
        }
        portsLoaded = false;
        loadPorts();
      }).then(function () {
        busy = false;
        render(false);
      });
    }
    items.forEach(function (item) { item.btn.addEventListener('click', handle); });
    if (select) {
      select.addEventListener('focus', function () { loadPorts(); });
    }
    window.addEventListener('focus', function () { loadPorts(); refreshStatus(); });
    loadPorts();
    refreshStatus();
    setInterval(function () {
      if (!document.hidden) refreshStatus();
    }, 5000);
    return { trigger: handle, render: render, refreshStatus: refreshStatus, loadPorts: loadPorts };
  }

  function mountModeToggle(el, options) {
    if (!el) return null;
    var opts = options || {};
    var currentMode = 'manual';
    var pendingMode = null;
    var confirmTimer = null;
    var busy = false;
    var lastError = '';

    function labelEl() { return el.querySelector('[data-mode-label]'); }
    function hintEl() { return el.querySelector('[data-mode-hint]'); }

    function render() {
      var label = labelEl();
      var hint = hintEl();
      var confirming = pendingMode === 'auto';
      var mode = confirming ? 'confirm' : busy ? 'busy' : currentMode;
      el.dataset.mode = mode;
      el.setAttribute('aria-pressed', String(currentMode === 'auto'));
      el.setAttribute('aria-busy', String(busy));
      el.disabled = busy;
      if (label) {
        label.textContent = confirming
          ? 'CONFIRM AUTO-SEND'
          : busy
            ? 'SAVING…'
            : currentMode === 'auto' ? 'AUTO MESSAGING ON' : 'MANUAL MODE';
      }
      if (hint) {
        hint.textContent = confirming
          ? 'Click again to enable instant dispatch'
          : busy
            ? 'Writing mode to Firebase…'
            : lastError
              ? lastError
              : currentMode === 'auto'
                ? 'Live alerts send SMS, email and vehicle data instantly'
                : 'Alerts wait for an operator to send';
      }
      el.title = confirming
        ? 'Click again within 4 seconds to turn Auto Message Mode on'
        : currentMode === 'auto'
          ? 'Auto Message Mode is ON — click to switch to manual approval'
          : 'Manual mode — click twice to enable Auto Message Mode';
    }

    function clearConfirm() {
      pendingMode = null;
      if (confirmTimer) { clearTimeout(confirmTimer); confirmTimer = null; }
    }

    function apply(target) {
      busy = true;
      lastError = '';
      render();
      setMode(target).then(function (saved) {
        currentMode = saved;
        busy = false;
        lastError = '';
        clearConfirm();
        render();
        if (typeof opts.onMode === 'function') opts.onMode(currentMode);
        if (typeof opts.onToast === 'function') {
          opts.onToast(saved === 'auto' ? 'Auto Message Mode ON — live alerts will dispatch immediately' : 'Manual mode ON — alerts wait for approval', saved === 'auto' ? 'warn' : 'ok');
        }
      }).catch(function (err) {
        busy = false;
        clearConfirm();
        lastError = 'Could not save mode — click to retry';
        render();
        if (typeof opts.onToast === 'function') opts.onToast(err && err.message ? err.message : 'Mode update failed', 'bad');
      });
    }

    el.addEventListener('click', function () {
      if (busy) return;
      if (pendingMode === 'auto') {
        apply('auto');
        return;
      }
      if (currentMode === 'manual') {
        pendingMode = 'auto';
        lastError = '';
        render();
        if (confirmTimer) clearTimeout(confirmTimer);
        confirmTimer = setTimeout(function () {
          pendingMode = null;
          confirmTimer = null;
          render();
        }, 4200);
        return;
      }
      apply('manual');
    });

    render();
    loadMode().then(function (mode) {
      currentMode = mode;
      render();
      if (typeof opts.onMode === 'function') opts.onMode(mode);
    });

    return {
      getMode: function () { return currentMode; },
      refresh: function () {
        return loadMode().then(function (mode) { currentMode = mode; render(); return mode; });
      },
      render: render
    };
  }

  global.AlertHub = {
    DB: DB,
    GROUPS: GROUPS,
    GROUP_META: GROUP_META,
    SITES: SITES,
    getJson: getJson,
    putJson: putJson,
    postJson: postJson,
    patchJson: patchJson,
    deleteJson: deleteJson,
    loadMode: loadMode,
    setMode: setMode,
    loadCenter: loadCenter,
    loadLogs: loadLogs,
    loadSummary: loadSummary,
    watchSummary: watchSummary,
    gatewayOnline: gatewayOnline,
    gatewayControlUrl: GATEWAY_CONTROL_URL,
    connectGateway: connectGateway,
    listSimPorts: listSimPorts,
    getGatewayStatus: getGatewayStatus,
    bindConnectGateway: bindConnectGateway,
    mountModeToggle: mountModeToggle,
    sendCommand: sendCommand,
    normalizeMode: normalizeMode,
    newId: newId,
    formatNpt: formatNpt,
    timeAgo: timeAgo,
    escapeHtml: escapeHtml
  };
})(window);
