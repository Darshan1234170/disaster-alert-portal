(function () {
  'use strict';

  var H = window.AlertHub;
  if (!H) return;

  var $ = function (id) { return document.getElementById(id); };
  var GROUP_META = H.GROUP_META;
  var GROUPS = H.GROUPS;
  var CHANNELS = ['sms', 'email', 'vehicle'];

  var state = {
    center: normalizeCenter(null),
    gateway: null,
    logs: [],
    sensors: { fire: null, flood: null },
    mode: 'manual',
    activeGroup: null,
    busyPending: {},
    modal: null,
    lastFocus: null,
    refreshing: false,
    refreshPromise: null,
    seq: 0,
    logsBusy: false,
    pendingSig: ''
  };

  var modeCtl = null;
  var timers = [];

  function msg(err) {
    return err && err.message ? err.message : String(err || 'Unknown error');
  }

  function trim(v, max) {
    return String(v === null || v === undefined ? '' : v).trim().slice(0, max || 200);
  }

  function isObj(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
  }

  function toNum(v) {
    if (typeof v === 'number' && isFinite(v)) return v;
    if (typeof v === 'string' && v.trim() !== '' && isFinite(Number(v))) return Number(v);
    return null;
  }

  function epochSeconds(v) {
    var n = toNum(v);
    if (n === null) return null;
    return n > 100000000000 ? n / 1000 : n;
  }

  function normalizeContacts(raw) {
    var out = {};
    GROUPS.forEach(function (group) {
      var src = isObj(raw) && isObj(raw[group]) ? raw[group] : {};
      var entries = Array.isArray(src)
        ? src.map(function (v, i) { return isObj(v) ? Object.assign({}, v, { id: v.id || 'idx_' + i }) : null; }).filter(Boolean)
        : Object.keys(src).map(function (key) {
          return isObj(src[key]) ? Object.assign({}, src[key], { id: src[key].id || key }) : null;
        }).filter(Boolean);
      var groupOut = {};
      entries.forEach(function (item, index) {
        var id = trim(item.id, 80) || 'c_' + group + '_' + index;
        var name = trim(item.name, 80);
        var phone = trim(item.phone, 40);
        var email = trim(item.email, 120);
        var address = trim(item.address, 160);
        if (!name && !phone && !email) return;
        groupOut[id] = {
          id: id,
          group: group,
          name: name,
          phone: phone,
          email: email,
          address: address,
          enabled: item.enabled !== false,
          createdAt: trim(item.createdAt, 40) || null,
          updatedAt: trim(item.updatedAt, 40) || null
        };
      });
      out[group] = groupOut;
    });
    return out;
  }

  function normalizeCenter(raw) {
    var src = isObj(raw) ? raw : {};
    var channelsRaw = isObj(src.settings) && isObj(src.settings.channels) ? src.settings.channels : {};
    var groupsRaw = isObj(src.settings) && isObj(src.settings.groups) ? src.settings.groups : {};
    var channels = { sms: channelsRaw.sms !== false, email: channelsRaw.email !== false, vehicle: channelsRaw.vehicle !== false };
    var groups = {};
    GROUPS.forEach(function (group) { groups[group] = groupsRaw[group] !== false; });
    var pending = {};
    if (isObj(src.pending)) {
      Object.keys(src.pending).forEach(function (key) {
        var item = src.pending[key];
        if (!isObj(item)) return;
        if (item.status && item.status !== 'pending') return;
        pending[key] = Object.assign({ id: key }, item);
      });
    }
    return {
      mode: H.normalizeMode(src.mode),
      contacts: normalizeContacts(src.contacts),
      settings: { channels: channels, groups: groups },
      pending: pending,
      gateway: isObj(src.gateway) ? src.gateway : null
    };
  }

  function contactPath(group, id, field) {
    var path = '/alertSystem/contacts/' + encodeURIComponent(group) + '/' + encodeURIComponent(id);
    if (field) path += '/' + field;
    return path + '.json';
  }

  function validPhone(value) {
    var s = String(value || '').trim().replace(/[^\d+]/g, '');
    if (!s) return false;
    if (s.indexOf('00') === 0) s = '+' + s.slice(2);
    if (s.charAt(0) === '+') s = '+' + s.slice(1).replace(/\+/g, '');
    else s = s.replace(/\+/g, '');
    var digits = s.replace(/\D/g, '');
    return digits.length >= 7 && digits.length <= 15;
  }

  function validEmail(value) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || '').trim());
  }

  function toast(message, tone) {
    var stack = $('toastStack');
    if (!stack) return;
    var el = document.createElement('div');
    el.className = 'toast ' + (tone || '');
    el.textContent = String(message);
    stack.appendChild(el);
    while (stack.children.length > 4) stack.removeChild(stack.firstChild);
    setTimeout(function () {
      el.classList.add('out');
      setTimeout(function () { if (el.parentNode === stack) stack.removeChild(el); }, 230);
    }, 4200);
  }

  function emptyState(icon, title, text) {
    return '<div class="empty-state"><span class="empty-ico" aria-hidden="true">' + icon + '</span><b>' + H.escapeHtml(title) + '</b><small>' + H.escapeHtml(text) + '</small></div>';
  }

  function setUpdated() {
    var el = $('lastUpdated');
    if (!el) return;
    try {
      el.textContent = new Date().toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour12: false }) + ' NPT';
    } catch (e) {
      el.textContent = new Date().toISOString().slice(11, 19) + ' UTC';
    }
  }

  function countGroup(group) {
    var contacts = state.center.contacts[group] || {};
    var total = 0;
    var active = 0;
    Object.keys(contacts).forEach(function (id) {
      total += 1;
      if (contacts[id].enabled !== false) active += 1;
    });
    return { total: total, active: active };
  }

  function pickDefaultGroup() {
    for (var i = 0; i < GROUPS.length; i += 1) {
      if (countGroup(GROUPS[i]).total > 0) return GROUPS[i];
    }
    return 'mobile';
  }

  function initials(name) {
    var parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return '?';
    return parts.slice(0, 2).map(function (p) { return p.charAt(0); }).join('').toUpperCase();
  }

  function evaluateFire(raw, nowMs) {
    var latest = isObj(raw) && isObj(raw.latest) ? raw.latest : null;
    var rx = isObj(raw) && isObj(raw.rx) ? raw.rx : null;
    var ts = epochSeconds(latest && latest.ts);
    if (ts === null) ts = epochSeconds(rx && rx.ts);
    var ageS = ts === null ? null : Math.max(0, nowMs / 1000 - ts);
    var live = latest !== null && ageS !== null && ageS >= -5 && ageS <= 8;
    var active = live && latest.fire === true;
    var stateText = active ? 'FIRE DETECTED' : live ? 'NO FIRE' : 'STALE / OFFLINE';
    return {
      state: stateText,
      live: live,
      active: active,
      ts: ts,
      ageS: ageS,
      tempC: toNum(latest && latest.temp_c),
      co2: toNum(latest && latest.co2_ppm),
      humidity: toNum(latest && latest.humidity),
      heat: Boolean(latest && (latest.heat === true || toNum(latest.heat_pin) === 0)),
      why: latest && latest.why ? String(latest.why) : null
    };
  }

  function evaluateFlood(raw, nowMs) {
    var latest = isObj(raw) && isObj(raw.latest) ? raw.latest : null;
    var ts = epochSeconds(latest && latest.ts);
    var ageS = ts === null ? null : Math.max(0, nowMs / 1000 - ts);
    var live = latest !== null && ageS !== null && ageS >= -5 && ageS <= 3.5;
    var waterCm = toNum(latest && latest.D);
    var active = live && waterCm !== null && waterCm < 10;
    var watch = live && !active && waterCm !== null && waterCm <= 20;
    var stateText = active ? 'FLOOD DETECTED' : watch ? 'WATCH' : live ? 'SAFE' : 'STALE / OFFLINE';
    return {
      state: stateText,
      live: live,
      active: active,
      watch: watch,
      ts: ts,
      ageS: ageS,
      waterCm: waterCm,
      tempC: toNum(latest && latest.T),
      pressureHpa: toNum(latest && latest.P)
    };
  }

  function setBadge(el, text, tone) {
    if (!el) return;
    el.className = 'mini-badge' + (tone ? ' ' + tone : '');
    el.textContent = text;
  }

  function renderSensors() {
    var now = Date.now();
    var fireRaw = state.sensors.fire;
    var fireText = $('fireSensorText');
    var fireBadge = $('fireSensorBadge');
    if (!fireRaw) {
      fireText.textContent = 'waiting for data';
      setBadge(fireBadge, 'WAIT', '');
    } else {
      var fire = evaluateFire(fireRaw, now);
      if (fire.active) {
        var bits = [];
        if (fire.tempC !== null) bits.push(fire.tempC.toFixed(1) + ' °C');
        if (fire.co2 !== null) bits.push(Math.round(fire.co2) + ' ppm');
        fireText.textContent = 'FIRE DETECTED' + (bits.length ? ' · ' + bits.join(' · ') : '');
        setBadge(fireBadge, 'FIRE', 'bad');
      } else if (fire.live) {
        var bits2 = [];
        if (fire.tempC !== null) bits2.push(fire.tempC.toFixed(1) + ' °C');
        if (fire.co2 !== null) bits2.push(Math.round(fire.co2) + ' ppm');
        fireText.textContent = 'No fire' + (bits2.length ? ' · ' + bits2.join(' · ') : '');
        setBadge(fireBadge, 'LIVE', 'ok');
      } else {
        fireText.textContent = fire.ts !== null ? 'Stale / offline · last seen ' + H.timeAgo(fire.ts * 1000) : 'Stale / offline · no readings';
        setBadge(fireBadge, 'STALE', 'warn');
      }
    }

    var floodRaw = state.sensors.flood;
    var floodText = $('floodSensorText');
    var floodBadge = $('floodSensorBadge');
    if (!floodRaw) {
      floodText.textContent = 'waiting for data';
      setBadge(floodBadge, 'WAIT', '');
    } else {
      var flood = evaluateFlood(floodRaw, now);
      if (flood.active) {
        floodText.textContent = 'FLOOD · ' + flood.waterCm.toFixed(1) + ' cm';
        setBadge(floodBadge, 'FLOOD', 'bad');
      } else if (flood.watch) {
        floodText.textContent = 'Watch · ' + flood.waterCm.toFixed(1) + ' cm';
        setBadge(floodBadge, 'WATCH', 'warn');
      } else if (flood.live) {
        floodText.textContent = 'Safe · ' + (flood.waterCm === null ? 'no level' : flood.waterCm.toFixed(1) + ' cm');
        setBadge(floodBadge, 'SAFE', 'ok');
      } else {
        floodText.textContent = flood.ts !== null ? 'Stale / offline · last seen ' + H.timeAgo(flood.ts * 1000) : 'Stale / offline · no readings';
        setBadge(floodBadge, 'STALE', 'warn');
      }
    }
  }

  function renderMode() {
    var card = $('modeStat');
    if (card) card.className = 'stat-card mode-card ' + state.mode;
    var value = $('modeStatValue');
    if (value) value.textContent = state.mode === 'auto' ? 'AUTO' : 'MANUAL';
    var text = $('modeStatText');
    if (!text) return;
    var pendingCount = Object.keys(state.center.pending || {}).length;
    if (state.mode === 'auto') {
      text.textContent = pendingCount > 0
        ? 'Auto mode is ON · ' + pendingCount + ' queued alert' + (pendingCount === 1 ? '' : 's') + ' dispatching now.'
        : 'Live alerts dispatch SMS, email and vehicle data instantly.';
    } else {
      text.textContent = pendingCount > 0
        ? pendingCount + ' alert' + (pendingCount === 1 ? '' : 's') + ' waiting in the approval queue.'
        : 'New alerts wait in the approval queue.';
    }
  }

  function transportDescriptor(channel) {
    if (!state.gateway || !isObj(state.gateway.transports)) return null;
    return isObj(state.gateway.transports[channel]) ? state.gateway.transports[channel] : null;
  }

  function renderChannelStatuses() {
    var online = H.gatewayOnline(state.gateway).online;
    CHANNELS.forEach(function (channel) {
      var el = $('channelStatus' + channel.charAt(0).toUpperCase() + channel.slice(1));
      if (!el) return;
      var desc = transportDescriptor(channel);
      var enabled = state.center.settings.channels[channel] !== false;
      var text = '';
      var cls = 'channel-status';
      var title = '';
      if (!enabled) {
        text = 'OFF · disabled for alerts';
        cls += ' off';
        title = 'This channel is disabled in Channels & routing.';
      } else if (!desc) {
        text = 'NO GATEWAY HEARTBEAT';
        cls += ' off';
        title = 'Click Connect Gateway to start the local gateway.';
      } else {
        var mode = String(desc.mode || 'off').toLowerCase();
        var provider = String(desc.provider || 'unknown').toUpperCase();
        if (mode === 'live') {
          text = 'LIVE · ' + provider;
          cls += online ? ' live' : ' off';
        } else if (mode === 'mock') {
          text = 'SIMULATED · ' + provider;
          cls += online ? ' mock' : ' off';
        } else {
          text = 'OFF · ' + provider;
          cls += ' off';
        }
        if (!online) text += ' · gateway offline';
        title = desc.detail || '';
      }
      el.className = cls;
      el.textContent = text;
      el.title = title;
    });
  }

  function renderGateway() {
    var gw = state.gateway;
    var info = H.gatewayOnline(gw);
    var chip = $('gatewayChip');
    var chipText = $('gatewayChipText');
    if (chip && chipText) {
      chip.classList.remove('ok', 'warn', 'bad');
      if (info.online) {
        chip.classList.add(info.degraded ? 'warn' : 'ok');
        chipText.textContent = info.degraded ? 'GATEWAY · DEGRADED' : 'GATEWAY · ONLINE';
        chip.title = 'Last heartbeat ' + Math.max(0, Math.round(info.ageS || 0)) + ' s ago';
      } else if (!gw) {
        chip.classList.add('warn');
        chipText.textContent = 'GATEWAY · NOT CONNECTED';
        chip.title = 'No gateway heartbeat found in Firebase — plug in the SIM7600 to connect automatically.';
      } else {
        chip.classList.add('bad');
        chipText.textContent = 'GATEWAY · OFFLINE';
        chip.title = (info.ageS !== null ? 'Last heartbeat ' + Math.round(info.ageS) + ' s ago' : 'Gateway has no valid heartbeat timestamp') + ' — click Connect Gateway to reconnect.';
      }
    }

    var value = $('gatewayStatValue');
    var text = $('gatewayStatText');
    if (value && text) {
      if (!gw) {
        value.textContent = 'OFFLINE';
        text.textContent = 'No heartbeat yet. Plug in the SIM7600 — it connects automatically, or select its COM port and click Connect Gateway.';
      } else if (info.online) {
        value.textContent = info.degraded ? 'DEGRADED' : 'ONLINE';
        var lp = isObj(gw.lastPoll) ? gw.lastPoll : {};
        var age = info.ageS !== null ? Math.max(0, Math.round(info.ageS)) + ' s ago' : 'just now';
        var pollText = lp.ok === false ? 'poll failed' : 'poll OK';
        var detail = lp.ok === false && lp.error ? ' — ' + String(lp.error).slice(0, 90) : '';
        text.textContent = 'Heartbeat ' + age + ' · ' + pollText + detail;
      } else {
        value.textContent = 'OFFLINE';
        text.textContent = (info.ageS !== null
          ? 'Last heartbeat ' + Math.round(info.ageS) + ' s ago · gateway stopped or unreachable.'
          : 'Gateway has not sent a valid heartbeat yet.') + ' Plug in the SIM7600 or select its COM port and click Connect Gateway.';
      }
    }

    var pills = $('gatewayTransports');
    if (pills) {
      var transports = gw && isObj(gw.transports) ? gw.transports : null;
      if (!transports) {
        pills.innerHTML = '<span class="transport-pill off">NO HEARTBEAT</span>';
      } else {
        pills.innerHTML = CHANNELS.map(function (channel) {
          var d = isObj(transports[channel]) ? transports[channel] : {};
          var mode = String(d.mode || 'off').toLowerCase();
          var cls = mode === 'live' ? 'live' : mode === 'mock' ? 'mock' : 'off';
          if (!info.online) cls = 'off';
          var shortMode = mode === 'live' ? 'LIVE' : mode === 'mock' ? 'SIM' : mode === 'off' ? 'OFF' : mode.toUpperCase();
          var label = channel.toUpperCase() + ' · ' + shortMode;
          return '<span class="transport-pill ' + cls + '" title="' + H.escapeHtml(d.detail || d.provider || '') + '">' + H.escapeHtml(label) + '</span>';
        }).join('');
      }
    }
    renderChannelStatuses();
  }

  function renderGroupTabs() {
    var wrap = $('groupTabs');
    if (!wrap) return;
    wrap.innerHTML = GROUPS.map(function (group) {
      var meta = GROUP_META[group];
      var counts = countGroup(group);
      var active = group === state.activeGroup;
      var routing = state.center.settings.groups[group] !== false;
      return '<button class="group-tab' + (active ? ' active' : '') + '" type="button" role="tab" aria-selected="' + (active ? 'true' : 'false') + '" data-group="' + group + '">' +
        '<span class="tab-ico" aria-hidden="true">' + meta.icon + '</span>' +
        '<span class="tab-copy"><b>' + H.escapeHtml(meta.short) + '</b><small>' + counts.active + ' active' + (routing ? '' : ' · routing off') + '</small></span>' +
        '<span class="tab-count">' + counts.active + '</span>' +
      '</button>';
    }).join('');
  }

  function contactCard(contact) {
    var meta = GROUP_META[contact.group] || GROUP_META.mobile;
    var details = '';
    if (contact.phone) details += '<div class="contact-detail"><span aria-hidden="true">☎</span><span>' + H.escapeHtml(contact.phone) + '</span></div>';
    if (contact.email) details += '<div class="contact-detail"><span aria-hidden="true">✉</span><span>' + H.escapeHtml(contact.email) + '</span></div>';
    if (contact.address) details += '<div class="contact-detail"><span aria-hidden="true">⌖</span><span>' + H.escapeHtml(contact.address) + '</span></div>';
    if (!details) details = '<div class="contact-detail muted"><span aria-hidden="true">!</span><span>No phone or email on file</span></div>';
    var enabled = contact.enabled !== false;
    var name = contact.name || 'Unnamed contact';
    return '<article class="contact-card' + (enabled ? '' : ' off') + '" data-group="' + contact.group + '" data-id="' + H.escapeHtml(contact.id) + '">' +
      '<div class="contact-top">' +
        '<span class="contact-avatar" aria-hidden="true">' + H.escapeHtml(initials(name)) + '</span>' +
        '<div class="contact-name"><b>' + H.escapeHtml(name) + '</b><small>' + H.escapeHtml(meta.label) + '</small></div>' +
        '<label class="switch" title="' + (enabled ? 'Contact is active' : 'Contact is disabled') + '">' +
          '<input type="checkbox" data-action="toggle" data-group="' + contact.group + '" data-id="' + H.escapeHtml(contact.id) + '" aria-label="Active status for ' + H.escapeHtml(name) + '"' + (enabled ? ' checked' : '') + '>' +
          '<span class="slider" aria-hidden="true"></span>' +
        '</label>' +
      '</div>' +
      '<div class="contact-details">' + details + '</div>' +
      '<div class="contact-actions">' +
        '<span class="mini-badge ' + (enabled ? 'ok' : '') + '">' + (enabled ? 'ACTIVE' : 'DISABLED') + '</span>' +
        '<div class="contact-buttons">' +
          '<button class="icon-action" type="button" data-action="edit" data-group="' + contact.group + '" data-id="' + H.escapeHtml(contact.id) + '" aria-label="Edit ' + H.escapeHtml(name) + '">Edit</button>' +
          '<button class="icon-action del" type="button" data-action="delete" data-group="' + contact.group + '" data-id="' + H.escapeHtml(contact.id) + '" aria-label="Remove ' + H.escapeHtml(name) + '">Remove</button>' +
        '</div>' +
      '</div>' +
    '</article>';
  }

  function renderContacts() {
    var wrap = $('contactList');
    if (!wrap) return;
    var group = state.activeGroup || 'mobile';
    var meta = GROUP_META[group] || GROUP_META.mobile;
    var contacts = Object.keys(state.center.contacts[group] || {}).map(function (id) {
      return state.center.contacts[group][id];
    }).sort(function (a, b) {
      return String(a.name || '').localeCompare(String(b.name || ''));
    });
    if (!contacts.length) {
      wrap.innerHTML = emptyState(meta.icon, 'No ' + meta.short + ' contacts yet', 'Add a contact to start routing alerts to this group.');
      return;
    }
    wrap.innerHTML = contacts.map(contactCard).join('');
  }

  function renderRecipients() {
    var active = 0;
    var reachable = 0;
    var counts = {};
    GROUPS.forEach(function (group) {
      var c = countGroup(group);
      counts[group] = c.active;
      active += c.active;
      Object.keys(state.center.contacts[group] || {}).forEach(function (id) {
        var contact = state.center.contacts[group][id];
        if (contact.enabled !== false && (contact.phone || contact.email)) reachable += 1;
      });
    });
    var value = $('recipientStatValue');
    if (value) value.textContent = String(active);
    var text = $('recipientStatText');
    if (text) text.textContent = active > 0 ? reachable + ' reachable by SMS or email.' : 'No contacts configured yet.';
    var mini = $('recipientStatGroups');
    if (mini) {
      mini.innerHTML = GROUPS.map(function (group) {
        var routing = state.center.settings.groups[group] !== false;
        return '<span title="' + H.escapeHtml(GROUP_META[group].label + (routing ? '' : ' · routing off')) + '">' + GROUP_META[group].icon + ' ' + H.escapeHtml(GROUP_META[group].short) + ' <b>' + counts[group] + '</b>' + (routing ? '' : ' · off') + '</span>';
      }).join('');
    }
    renderGroupTabs();
    renderContacts();
  }

  function pendingChips(pending) {
    var kind = pending.kind === 'flood' ? 'flood' : 'fire';
    var r = isObj(pending.readings) ? pending.readings : {};
    var chips = [];
    function add(label, value) {
      if (value === null || value === undefined || value === '') return;
      chips.push('<span class="reading-chip">' + H.escapeHtml(label) + ' <b>' + H.escapeHtml(value) + '</b></span>');
    }
    if (kind === 'flood') {
      if (r.waterCm !== null && r.waterCm !== undefined) add('Water', Number(r.waterCm).toFixed(1) + ' cm');
      if (r.tempC !== null && r.tempC !== undefined) add('Temp', Number(r.tempC).toFixed(1) + ' °C');
      if (r.pressureHpa !== null && r.pressureHpa !== undefined) add('Pressure', Number(r.pressureHpa).toFixed(1) + ' hPa');
    } else {
      if (r.co2 !== null && r.co2 !== undefined) add('CO₂', Math.round(Number(r.co2)) + ' ppm');
      if (r.tempC !== null && r.tempC !== undefined) add('Temp', Number(r.tempC).toFixed(1) + ' °C');
      if (r.humidity !== null && r.humidity !== undefined) add('Humidity', Math.round(Number(r.humidity)) + ' %');
      if (r.heat !== undefined) add('Heat switch', r.heat ? 'SHORTED' : 'OPEN');
      if (r.why) add('Reason', r.why);
    }
    return chips.join('');
  }

  function pendingList() {
    return Object.keys(state.center.pending || {}).map(function (id) {
      return state.center.pending[id];
    }).filter(Boolean).sort(function (a, b) {
      return (Number(a.createdAtMs) || 0) - (Number(b.createdAtMs) || 0);
    });
  }

  function renderPending() {
    var wrap = $('pendingList');
    var badge = $('pendingCount');
    var list = pendingList();
    if (badge) badge.textContent = String(list.length);
    if (!wrap) return;
    if (!list.length) {
      wrap.innerHTML = state.mode === 'auto'
        ? emptyState('✓', 'Approval queue is clear', 'Auto mode is ON. New sensor alerts dispatch immediately without waiting for approval.')
        : emptyState('✓', 'No pending alerts', 'When a sensor crosses its threshold in manual mode, the alert waits here for an operator to send or dismiss.');
      return;
    }
    wrap.innerHTML = list.map(function (pending) {
      var kind = pending.kind === 'flood' ? 'flood' : 'fire';
      var site = H.SITES[kind] || H.SITES.fire;
      var id = String(pending.id);
      var busy = !!state.busyPending[id];
      var createdMs = Number(pending.createdAtMs) || (Date.parse(pending.createdAt || '') || 0);
      var title = pending.title || (kind === 'flood' ? 'FLOOD ALERT' : 'FIRE ALERT');
      return '<article class="pending-card ' + kind + '">' +
        '<div class="pending-head">' +
          '<div class="pending-title">' +
            '<span class="p-ico" aria-hidden="true">' + site.icon + '</span>' +
            '<div><b>' + H.escapeHtml(title) + '</b><small>' + H.escapeHtml(site.name) + ' · ' + H.escapeHtml(H.timeAgo(createdMs)) + ' · <span title="' + H.escapeHtml(H.formatNpt(createdMs)) + '">' + H.escapeHtml(H.formatNpt(createdMs).replace(' NPT', '')) + '</span></small></div>' +
          '</div>' +
          '<span class="pending-badge">AWAITING APPROVAL</span>' +
        '</div>' +
        '<p class="pending-message">' + H.escapeHtml(pending.message || pending.subject || '') + '</p>' +
        '<div class="reading-chips">' + pendingChips(pending) + '</div>' +
        '<div class="pending-actions">' +
          '<button class="btn send sm" type="button" data-action="send" data-id="' + H.escapeHtml(id) + '" data-kind="' + kind + '"' + (busy ? ' disabled' : '') + '>' + (busy && state.busyPending[id] === 'send' ? 'Queued…' : 'Send now') + '</button>' +
          '<button class="btn danger sm" type="button" data-action="dismiss" data-id="' + H.escapeHtml(id) + '" data-kind="' + kind + '"' + (busy ? ' disabled' : '') + '>' + (busy && state.busyPending[id] === 'dismiss' ? 'Queued…' : 'Dismiss') + '</button>' +
        '</div>' +
      '</article>';
    }).join('');
  }

  function logIcon(log) {
    if (log.event === 'pending') return '⏳';
    if (log.event === 'dismiss') return '🚫';
    if (log.test) return '🧪';
    return log.kind === 'flood' ? '🌊' : '🔥';
  }

  function logTitle(log) {
    var title = log.title || (log.kind === 'flood' ? 'FLOOD ALERT' : 'FIRE ALERT');
    if (log.event === 'pending') return 'Pending · ' + title;
    if (log.event === 'dismiss') return 'Dismissed · ' + title;
    if (log.event === 'dispatch') return title;
    return String(log.event || 'Event') + ' · ' + title;
  }

  function logBadge(log) {
    if (log.event === 'pending') return { text: 'PENDING', cls: 'pending' };
    if (log.event === 'dismiss') return { text: 'DISMISSED', cls: 'dismissed' };
    var status = String(log.status || 'logged').toLowerCase();
    return { text: status.toUpperCase(), cls: status };
  }

  function channelChips(log) {
    if (!isObj(log.channels)) return '';
    return CHANNELS.map(function (channel) {
      var c = log.channels[channel];
      if (!isObj(c)) return '';
      var status = String(c.status || 'off').toLowerCase();
      var total = Number(c.total) || 0;
      var sent = Number(c.sent) || 0;
      var simulated = Number(c.simulated) || 0;
      var failed = Number(c.failed) || 0;
      var detail = status;
      if (status === 'sent') detail = 'sent ' + sent + '/' + total;
      else if (status === 'simulated') detail = 'sim ' + simulated + '/' + total;
      else if (status === 'partial') detail = 'partial ' + (sent + simulated) + '/' + total;
      else if (status === 'failed') detail = 'failed ' + (failed || total) + '/' + total;
      else if (status === 'no_recipients') detail = 'no recipients';
      else if (status === 'off') detail = 'off';
      var title = (c.provider ? c.provider + ' · ' : '') + status + ' · ' + total + ' target' + (total === 1 ? '' : 's');
      return '<span class="log-chip ' + H.escapeHtml(status) + '" title="' + H.escapeHtml(title) + '">' + channel.toUpperCase() + ' · ' + H.escapeHtml(detail) + '</span>';
    }).join('');
  }

  function renderLogs() {
    var wrap = $('logList');
    var badge = $('logCount');
    var logs = state.logs || [];
    if (badge) badge.textContent = String(logs.length);
    if (!wrap) return;
    var prevScroll = wrap.scrollTop;
    if (!logs.length) {
      wrap.innerHTML = emptyState('🗂', 'No activity yet', 'Pending alerts, dispatches, tests and dismissals recorded by the gateway will appear here.');
      wrap.scrollTop = 0;
      return;
    }
    wrap.innerHTML = logs.map(function (log) {
      var atMs = Number(log.atMs) || (Date.parse(log.at || '') || 0);
      var cls = log.test ? 'test' : (log.kind === 'flood' ? 'flood' : 'fire');
      var b = logBadge(log);
      var chips = channelChips(log);
      return '<article class="log-item ' + cls + '">' +
        '<span class="log-ico" aria-hidden="true">' + logIcon(log) + '</span>' +
        '<div class="log-body">' +
          '<div class="log-top"><b>' + H.escapeHtml(logTitle(log)) + '</b><span class="log-badge ' + H.escapeHtml(b.cls) + '">' + H.escapeHtml(b.text) + '</span><time title="' + H.escapeHtml(H.formatNpt(atMs)) + '">' + H.escapeHtml(H.timeAgo(atMs)) + '</time></div>' +
          (log.message ? '<p class="log-message">' + H.escapeHtml(log.message) + '</p>' : '') +
          (chips ? '<div class="log-channels">' + chips + '</div>' : '') +
          (log.error ? '<p class="log-error">' + H.escapeHtml(log.error) + '</p>' : '') +
        '</div>' +
      '</article>';
    }).join('');
    wrap.scrollTop = prevScroll;
  }

  function renderSettings() {
    var inputs = document.querySelectorAll('input[data-setting]');
    Array.prototype.forEach.call(inputs, function (input) {
      if (input.disabled) return;
      var kind = input.getAttribute('data-setting');
      var key = input.getAttribute('data-key');
      var bucket = kind === 'channel' ? state.center.settings.channels : state.center.settings.groups;
      input.checked = bucket[key] !== false;
    });
    renderChannelStatuses();
  }

  function renderTestHint() {
    var el = $('testHint');
    if (!el) return;
    var online = H.gatewayOnline(state.gateway).online;
    el.textContent = online
      ? 'Tests are queued for the local gateway and never create a pending emergency.'
      : 'Gateway offline — tests will queue and run when it reconnects.';
  }

  function renderAll() {
    renderMode();
    renderGateway();
    renderSensors();
    renderSettings();
    renderRecipients();
    renderPending();
    renderLogs();
    renderTestHint();
  }

  function applyCenter(center) {
    state.center = center;
    state.mode = center.mode;
    if (center.gateway) state.gateway = center.gateway;
    if (!state.activeGroup || GROUPS.indexOf(state.activeGroup) < 0) state.activeGroup = pickDefaultGroup();
    if (modeCtl && modeCtl.getMode() !== state.mode) modeCtl.refresh();
    setUpdated();
    renderMode();
    renderGateway();
    renderSensors();
    renderSettings();
    renderRecipients();
    renderPending();
    renderTestHint();
  }

  function onSummary(err, summary) {
    if (err || !summary) return;
    var mode = H.normalizeMode(summary.mode);
    var modeChanged = mode !== state.mode;
    state.mode = mode;
    state.center.mode = mode;
    var pending = {};
    (summary.pending || []).forEach(function (p) {
      if (p && p.id) pending[p.id] = p;
    });
    state.center.pending = pending;
    state.gateway = summary.gateway || null;
    if (modeChanged && modeCtl) modeCtl.refresh();
    setUpdated();
    renderMode();
    renderGateway();
    renderPending();
    renderTestHint();
    var sig = Object.keys(pending).sort().join('|');
    if (sig !== state.pendingSig) {
      state.pendingSig = sig;
      refreshLogs(true);
    }
  }

  function refreshLogs(quiet) {
    if (state.logsBusy) return Promise.resolve();
    state.logsBusy = true;
    return H.loadLogs(60).then(function (logs) {
      state.logs = logs;
      renderLogs();
    }).catch(function (err) {
      if (!quiet) toast('Could not load activity log: ' + msg(err), 'bad');
    }).then(function () {
      state.logsBusy = false;
    });
  }

  function refreshSensors() {
    return Promise.all([
      H.getJson('/fire.json').catch(function () { return null; }),
      H.getJson('/flood.json').catch(function () { return null; })
    ]).then(function (values) {
      state.sensors.fire = values[0];
      state.sensors.flood = values[1];
      renderSensors();
    });
  }

  function refreshCenter(quiet) {
    return H.loadCenter().then(function (raw) {
      applyCenter(normalizeCenter(raw));
    }).catch(function (err) {
      if (!quiet) toast('Could not sync alert center: ' + msg(err), 'bad');
    });
  }

  function refreshAll(quiet) {
    if (state.refreshing && state.refreshPromise) return state.refreshPromise;
    state.refreshing = true;
    var seq = ++state.seq;
    var centerP = H.loadCenter().then(function (v) { return { ok: true, value: v }; }, function (e) { return { ok: false, error: e }; });
    var fireP = H.getJson('/fire.json').then(function (v) { return { ok: true, value: v }; }, function () { return { ok: false, value: null }; });
    var floodP = H.getJson('/flood.json').then(function (v) { return { ok: true, value: v }; }, function () { return { ok: false, value: null }; });
    var logsP = H.loadLogs(60).then(function (v) { return { ok: true, value: v }; }, function () { return { ok: false, value: null }; });
    var p = Promise.all([centerP, fireP, floodP, logsP]).then(function (results) {
      if (seq !== state.seq) return;
      var centerRes = results[0];
      if (centerRes.ok) {
        applyCenter(normalizeCenter(centerRes.value));
      } else if (!quiet) {
        toast('Could not sync alert center: ' + msg(centerRes.error), 'bad');
      }
      if (results[1].ok) state.sensors.fire = results[1].value;
      if (results[2].ok) state.sensors.flood = results[2].value;
      if (results[3].ok && results[3].value) state.logs = results[3].value;
      renderSensors();
      renderLogs();
      renderGateway();
      if (!quiet) toast('Synced with Firebase.', 'ok');
    }).catch(function (err) {
      if (!quiet) toast('Sync failed: ' + msg(err), 'bad');
    }).then(function () {
      state.refreshing = false;
      state.refreshPromise = null;
    });
    state.refreshPromise = p;
    return p;
  }

  function findPending(id) {
    return state.center.pending && state.center.pending[id] ? state.center.pending[id] : null;
  }

  function queuePending(action, id, kind) {
    if (state.busyPending[id]) return;
    if (action === 'dismiss') {
      if (!window.confirm('Dismiss this pending ' + kind + ' alert without notifying recipients?')) return;
    }
    var online = H.gatewayOnline(state.gateway).online;
    state.busyPending[id] = action;
    renderPending();
    H.sendCommand(action, { targetId: id, alertId: id, kind: kind }).then(function () {
      toast(action === 'send' ? 'Send command queued — the gateway is delivering now.' : 'Dismiss command queued for the gateway.', online ? 'ok' : 'warn');
      if (!online) toast('Gateway is offline — the command stays queued until it reconnects.', 'warn');
      setTimeout(function () {
        delete state.busyPending[id];
        refreshAll(true).then(function () {
          if (findPending(id)) {
            renderPending();
            toast('Command is still queued — check that the gateway is online.', 'warn');
          }
        });
      }, 1900);
      setTimeout(function () {
        if (state.busyPending[id]) {
          delete state.busyPending[id];
          renderPending();
        }
      }, 8000);
    }).catch(function (err) {
      delete state.busyPending[id];
      renderPending();
      toast('Could not queue ' + action + ': ' + msg(err), 'bad');
    });
  }

  function sendTest(kind) {
    var channels = state.center.settings.channels;
    var groups = state.center.settings.groups;
    var anyChannel = CHANNELS.some(function (channel) { return channels[channel] !== false; });
    var anyGroup = GROUPS.some(function (group) { return groups[group] !== false; });
    if (!anyChannel) {
      toast('Enable at least one delivery channel before sending a test.', 'warn');
      return;
    }
    if (!anyGroup) {
      toast('Enable at least one recipient group before sending a test.', 'warn');
      return;
    }
    var btn = kind === 'flood' ? $('testFloodBtn') : $('testFireBtn');
    if (!btn || btn.disabled) return;
    btn.disabled = true;
    var online = H.gatewayOnline(state.gateway).online;
    H.sendCommand('test', {
      kind: kind,
      channels: { sms: channels.sms !== false, email: channels.email !== false, vehicle: channels.vehicle !== false },
      groups: { mobile: groups.mobile !== false, police: groups.police !== false, ambulance: groups.ambulance !== false, hospital: groups.hospital !== false },
      alertId: H.newId('test-' + kind)
    }).then(function () {
      toast(online ? 'Test ' + kind + ' alert queued — delivering now.' : 'Gateway offline — test queued until it reconnects.', online ? 'ok' : 'warn');
      setTimeout(function () { refreshLogs(true); }, 1600);
      setTimeout(function () { refreshAll(true); }, 3400);
    }).catch(function (err) {
      toast('Could not queue test: ' + msg(err), 'bad');
    }).then(function () {
      setTimeout(function () { btn.disabled = false; }, 1500);
    });
  }

  function findContact(group, id) {
    return state.center.contacts[group] && state.center.contacts[group][id] ? state.center.contacts[group][id] : null;
  }

  function openContactModal(contact) {
    var modal = $('contactModal');
    state.modal = contact ? { mode: 'edit', group: contact.group, id: contact.id } : { mode: 'add', group: state.activeGroup || 'mobile', id: null };
    state.lastFocus = document.activeElement;
    $('contactModalTitle').textContent = contact ? 'Edit contact' : 'Add contact';
    $('contactId').value = contact ? contact.id : '';
    $('contactGroup').value = contact ? contact.group : (state.activeGroup || 'mobile');
    $('contactName').value = contact ? contact.name || '' : '';
    $('contactPhone').value = contact ? contact.phone || '' : '';
    $('contactEmail').value = contact ? contact.email || '' : '';
    $('contactAddress').value = contact ? contact.address || '' : '';
    $('contactEnabled').checked = contact ? contact.enabled !== false : true;
    $('contactError').textContent = '';
    $('contactSubmit').disabled = false;
    $('contactSubmit').textContent = 'Save contact';
    modal.hidden = false;
    document.body.classList.add('modal-open');
    setTimeout(function () { $('contactName').focus(); }, 30);
  }

  function closeContactModal() {
    var modal = $('contactModal');
    if (!modal || modal.hidden) return;
    modal.hidden = true;
    document.body.classList.remove('modal-open');
    state.modal = null;
    $('contactError').textContent = '';
    $('contactSubmit').disabled = false;
    $('contactSubmit').textContent = 'Save contact';
    if (state.lastFocus && typeof state.lastFocus.focus === 'function') {
      try { state.lastFocus.focus(); } catch (e) { void 0; }
    }
    state.lastFocus = null;
  }

  function validateContact(data) {
    if (!data.name) return 'Enter the contact name.';
    if (!data.phone && !data.email) return 'Add a phone number or email address so alerts can reach this contact.';
    if (data.phone && !validPhone(data.phone)) return 'Phone number looks invalid — use 7 to 15 digits with an optional country code.';
    if (data.email && !validEmail(data.email)) return 'Email address looks invalid.';
    return '';
  }

  function saveContact(event) {
    if (event) event.preventDefault();
    var ctx = state.modal;
    var data = {
      group: $('contactGroup').value,
      name: trim($('contactName').value, 80),
      phone: trim($('contactPhone').value, 40),
      email: trim($('contactEmail').value, 120),
      address: trim($('contactAddress').value, 160),
      enabled: $('contactEnabled').checked
    };
    var error = validateContact(data);
    if (GROUPS.indexOf(data.group) < 0) error = 'Choose a valid recipient group.';
    var errorEl = $('contactError');
    if (error) {
      errorEl.textContent = error;
      return;
    }
    errorEl.textContent = '';
    var submit = $('contactSubmit');
    submit.disabled = true;
    submit.textContent = 'Saving…';
    var id = ctx && ctx.id ? ctx.id : H.newId('c');
    var existing = ctx && ctx.id ? findContact(ctx.group, ctx.id) : null;
    var nowIso = new Date().toISOString();
    var payload = {
      id: id,
      name: data.name,
      phone: data.phone,
      email: data.email,
      address: data.address,
      enabled: data.enabled,
      createdAt: existing && existing.createdAt ? existing.createdAt : nowIso,
      updatedAt: nowIso
    };
    var wasEdit = !!(ctx && ctx.id);
    var oldGroup = ctx && ctx.group ? ctx.group : null;
    var oldId = ctx && ctx.id ? ctx.id : null;
    var p = H.putJson(contactPath(data.group, id), payload);
    if (oldGroup && oldId && (oldGroup !== data.group || oldId !== id)) {
      p = p.then(function () { return H.deleteJson(contactPath(oldGroup, oldId)); });
    }
    p.then(function () {
      if (oldGroup && oldId) delete state.center.contacts[oldGroup][oldId];
      state.center.contacts[data.group][id] = Object.assign({ group: data.group }, payload);
      state.activeGroup = data.group;
      closeContactModal();
      renderRecipients();
      toast(wasEdit ? 'Contact updated.' : 'Contact added.', 'ok');
      setTimeout(function () { refreshCenter(true); }, 900);
    }).catch(function (err) {
      errorEl.textContent = 'Could not save contact: ' + msg(err);
      submit.disabled = false;
      submit.textContent = 'Save contact';
    });
  }

  function toggleContact(input) {
    var group = input.getAttribute('data-group');
    var id = input.getAttribute('data-id');
    var contact = findContact(group, id);
    if (!contact) return;
    var want = input.checked;
    input.disabled = true;
    H.putJson(contactPath(group, id, 'enabled'), want).then(function () {
      contact.enabled = want;
      renderRecipients();
      toast((contact.name || 'Contact') + (want ? ' enabled.' : ' disabled.'), 'ok');
      setTimeout(function () { refreshCenter(true); }, 900);
    }).catch(function (err) {
      input.checked = !want;
      input.disabled = false;
      toast('Could not update contact: ' + msg(err), 'bad');
    });
  }

  function removeContact(group, id) {
    var contact = findContact(group, id);
    if (!contact) return;
    var meta = GROUP_META[group] || GROUP_META.mobile;
    if (!window.confirm('Remove "' + (contact.name || 'this contact') + '" from ' + meta.label + '?')) return;
    H.deleteJson(contactPath(group, id)).then(function () {
      delete state.center.contacts[group][id];
      renderRecipients();
      toast('Contact removed.', 'ok');
      setTimeout(function () { refreshCenter(true); }, 700);
    }).catch(function (err) {
      toast('Could not remove contact: ' + msg(err), 'bad');
    });
  }

  function onSettingChange(event) {
    var input = event.target;
    if (!input || !input.getAttribute) return;
    var kind = input.getAttribute('data-setting');
    if (!kind) return;
    var key = input.getAttribute('data-key');
    var want = input.checked;
    var bucket = kind === 'channel' ? state.center.settings.channels : state.center.settings.groups;
    var path = '/alertSystem/settings/' + (kind === 'channel' ? 'channels' : 'groups') + '/' + encodeURIComponent(key) + '.json';
    input.disabled = true;
    H.putJson(path, want).then(function () {
      bucket[key] = want;
      input.disabled = false;
      if (kind === 'channel') {
        renderChannelStatuses();
        toast(key.toUpperCase() + ' channel ' + (want ? 'enabled' : 'disabled') + '.', 'ok');
      } else {
        renderRecipients();
        toast((GROUP_META[key] ? GROUP_META[key].short : key) + ' routing ' + (want ? 'enabled' : 'disabled') + '.', 'ok');
      }
    }).catch(function (err) {
      input.checked = !want;
      input.disabled = false;
      toast('Could not update setting: ' + msg(err), 'bad');
    });
  }

  function trapModalFocus(event) {
    var modal = $('contactModal');
    if (!modal || modal.hidden) return;
    if (event.key === 'Escape') {
      closeContactModal();
      return;
    }
    if (event.key !== 'Tab') return;
    var focusable = modal.querySelectorAll('button, input:not([type="hidden"]), select, textarea, a[href]');
    var list = Array.prototype.filter.call(focusable, function (el) { return !el.disabled && el.offsetParent !== null; });
    if (!list.length) return;
    var first = list[0];
    var last = list[list.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  function bindEvents() {
    $('addContactBtn').addEventListener('click', function () { openContactModal(null); });
    $('refreshBtn').addEventListener('click', function () {
      var btn = $('refreshBtn');
      if (btn.disabled) return;
      btn.disabled = true;
      btn.textContent = 'Refreshing…';
      refreshAll(false).then(function () {
        btn.disabled = false;
        btn.textContent = 'Refresh now';
      });
    });

    $('groupTabs').addEventListener('click', function (event) {
      var tab = event.target.closest('[data-group]');
      if (!tab) return;
      var group = tab.getAttribute('data-group');
      if (GROUPS.indexOf(group) < 0) return;
      state.activeGroup = group;
      renderGroupTabs();
      renderContacts();
      var next = $('groupTabs').querySelector('[data-group="' + group + '"]');
      if (next) next.focus();
    });

    $('contactList').addEventListener('click', function (event) {
      var btn = event.target.closest('button[data-action]');
      if (!btn) return;
      var action = btn.getAttribute('data-action');
      var group = btn.getAttribute('data-group');
      var id = btn.getAttribute('data-id');
      var contact = findContact(group, id);
      if (!contact) return;
      if (action === 'edit') openContactModal(contact);
      else if (action === 'delete') removeContact(group, id);
    });
    $('contactList').addEventListener('change', function (event) {
      var input = event.target;
      if (!input || input.getAttribute('data-action') !== 'toggle') return;
      toggleContact(input);
    });

    $('pendingList').addEventListener('click', function (event) {
      var btn = event.target.closest('button[data-action]');
      if (!btn || btn.disabled) return;
      var action = btn.getAttribute('data-action');
      var id = btn.getAttribute('data-id');
      var kind = btn.getAttribute('data-kind') === 'flood' ? 'flood' : 'fire';
      if (action === 'send' || action === 'dismiss') queuePending(action, id, kind);
    });

    $('testFireBtn').addEventListener('click', function () { sendTest('fire'); });
    $('testFloodBtn').addEventListener('click', function () { sendTest('flood'); });

    H.bindConnectGateway(document.querySelectorAll('[data-connect-gateway]'), {
      select: $('simPortSelect'),
      onToast: toast,
      onConnected: function () {
        setTimeout(function () { refreshAll(true); }, 1800);
        setTimeout(function () { refreshAll(true); }, 4500);
      }
    });

    Array.prototype.forEach.call(document.querySelectorAll('input[data-setting]'), function (input) {
      input.addEventListener('change', onSettingChange);
    });

    $('contactForm').addEventListener('submit', saveContact);
    $('contactClose').addEventListener('click', closeContactModal);
    $('contactCancel').addEventListener('click', closeContactModal);
    $('contactModal').addEventListener('click', function (event) {
      if (event.target === $('contactModal')) closeContactModal();
    });
    document.addEventListener('keydown', trapModalFocus);

    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) refreshAll(true);
    });
  }

  function startTimers() {
    H.watchSummary(onSummary, 4000);
    timers.push(setInterval(function () {
      if (!document.hidden) refreshSensors();
    }, 5000));
    timers.push(setInterval(function () {
      if (!document.hidden) refreshLogs(true);
    }, 7000));
    timers.push(setInterval(function () {
      if (!document.hidden && (!state.modal || $('contactModal').hidden)) refreshCenter(true);
    }, 15000));
    timers.push(setInterval(function () {
      renderSensors();
    }, 1000));
  }

  function init() {
    bindEvents();
    renderAll();
    modeCtl = H.mountModeToggle($('modeToggle'), {
      onMode: function (mode) {
        var changed = mode !== state.mode;
        state.mode = mode;
        state.center.mode = mode;
        renderMode();
        if (changed) {
          setUpdated();
          setTimeout(function () { refreshAll(true); }, 900);
        }
      },
      onToast: function (message, tone) { toast(message, tone); }
    });
    refreshAll(true).then(function () {
      if (modeCtl) modeCtl.refresh();
    });
    startTimers();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
