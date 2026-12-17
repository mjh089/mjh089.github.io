/* Abfahrt – Bedienung: Einstellungen, Abrufe, Countdown, Darstellung. Die Logik steckt in logik.js. */
(function () {
  "use strict";
  var A = window.Abfahrt;
  // in fremde Seiten eingebettet? Dann nur ein Link – keine Bedienung in einem fremden Rahmen
  if (window.top !== window.self) {
    document.body.textContent = "";
    var out = document.createElement("a");
    out.href = location.href; out.target = "_top"; out.rel = "noopener"; out.textContent = "Abfahrt öffnen";
    document.body.appendChild(out);
    return;
  }
  // Seite und Skript passen nicht zusammen (alte Seite aus dem Zwischenspeicher, neues Skript – GitHub
  // Pages hält Dateien 10 Min.): einmal frisch laden; der Zusatz im Link umgeht den Zwischenspeicher.
  var NEEDED = ["title", "sub", "notices", "heads", "rows", "empty", "stand", "edit", "settings", "setForm", "q", "opts", "dir", "msg", "wx", "cancel", "dark"];
  var healed = null;
  try { healed = sessionStorage.getItem("abfahrt-frisch"); } catch (e) { healed = "x"; }
  if (NEEDED.some(function (id) { return !document.getElementById(id); })) {
    if (!healed) {
      try { sessionStorage.setItem("abfahrt-frisch", "1"); } catch (e) { /* dann eben ohne */ }
      var fresh = new URL(location.href);
      fresh.searchParams.set("frisch", String(Date.now()));
      location.replace(fresh.toString());
    } else {
      var hint = document.getElementById("stand") || document.body;
      hint.textContent = "Es gibt eine neue Version. Bitte die Seite neu laden bzw. die App schließen und neu öffnen.";
    }
    return;
  }
  try { sessionStorage.removeItem("abfahrt-frisch"); } catch (e) { /* egal */ }
  if (/[?&]frisch=/.test(location.search)) {   // Zusatz wieder aus dem Link nehmen
    var clean = new URL(location.href);
    clean.searchParams.delete("frisch");
    history.replaceState(null, "", clean.pathname + clean.search);
  }
  var MAX_WAIT = 60 * 60000;   // Linien, die erst später fahren, ruhen („Heute keine Fahrt mehr“)
  var REFRESH = 30000;         // Abfahrten alle 30 s neu holen, solange die Seite sichtbar ist
  var SLOW = 10 * 60000;       // Meldungen (~370 KB) und Wetter nur alle 10 Min.
  var RADAR_EVERY = 5 * 60000; // Regenradar: neues Bild alle 5 Min.
  var RADAR_STALE = 30 * 60000; // älteres Radar nicht mehr verwenden (dann Wettermodell)
  var TICK = 10000;            // Countdown alle 10 s neu rechnen – ohne Abruf, ausgerichtet auf die volle Minute

  var timeF = new Intl.DateTimeFormat("de-DE", { timeZone: "Europe/Berlin", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  var secF = new Intl.DateTimeFormat("de-DE", { timeZone: "Europe/Berlin", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
  // erstes Öffnen: so lange höchstens auf die weiteren Fenster (und die Lage der Ziele, die Meldungen) warten, dann
  // zeichnen – tagsüber reichen 1–2 weitere Fenster, abends und nachts (bis 7 Uhr früh) braucht es meist alle vier
  var WAIT_AHEAD = 1500, WAIT_AHEAD_NIGHT = 4500;   // abends 4 weitere Fenster: Mobilfunk braucht oft 0,6–0,9 s je Abruf
  var msgRetry = { at: 0, fails: 0 };   // Meldungen ausgefallen: Pause 2, 4, 8, höchstens 10 Min. (der Feed ist ~370 KB)
  function hhmm(ms) { return timeF.format(new Date(ms)); }
  var serviceDay = A.serviceDay;   // Betriebstag: wechselt um 4 Uhr Münchner Zeit (auch in den Nächten der Zeitumstellung)
  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) { e.className = cls; }
    if (text !== undefined && text !== null) { e.textContent = text; }
    return e;
  }
  function store(key, value) {
    try {
      if (value === undefined) { return localStorage.getItem(key); }
      if (value === null) { localStorage.removeItem(key); } else { localStorage.setItem(key, value); }
    } catch (e) { /* privates Fenster o. Ä.: dann eben ohne Speicher */ }
    return null;
  }

  // ---------- Einstellungen ----------
  // Der Link (?h=Haltestelle) bringt die Haltestelle mit – so steckt sie im Home-Symbol. Ändert man sie in
  // der App, merkt sich das Gerät die neue Wahl zu genau diesem Startlink: iOS öffnet das Symbol immer
  // mit dem ursprünglichen Link, die Änderung soll trotzdem bleiben. w=0: ohne Wetter, r=0: eine Liste.
  var LIMIT = 200;   // Eingaben begrenzen
  function sessionGet(k) { try { return sessionStorage.getItem(k); } catch (e) { return null; } }
  function sessionSet(k, v) { try { sessionStorage.setItem(k, v); } catch (e) { /* egal */ } }
  var launch = sessionGet("abfahrt-launch");
  if (launch === null) { launch = location.search; sessionSet("abfahrt-launch", launch); }
  function readJSON(key, fallback) {
    var v = null;
    try { v = JSON.parse(store(key) || "null"); } catch (e) { v = null; }
    return v === null || typeof v !== typeof fallback || Array.isArray(v) !== Array.isArray(fallback) ? fallback : v;
  }
  function sane(s) {
    s = s && typeof s === "object" ? s : {};
    return { h: String(s.h || "").trim().slice(0, LIMIT), w: s.w !== false, d: s.d !== false, m: s.m !== false };
  }
  function readSettings() {
    var p = new URLSearchParams(location.search), map = readJSON("abfahrt-links", {});
    if (p.has("h")) { return sane(map[location.search] || { h: p.get("h"), w: p.get("w") !== "0", d: p.get("r") !== "0", m: p.get("m") !== "0" }); }
    return sane(readJSON("abfahrt-settings", {}));
  }
  function writeSettings(s) {
    var p = new URLSearchParams();
    p.set("h", s.h);
    if (!s.w) { p.set("w", "0"); }
    if (!s.d) { p.set("r", "0"); }
    if (!s.m) { p.set("m", "0"); }
    var search = "?" + p.toString(), map = readJSON("abfahrt-links", {});
    map[launch] = s; map[search] = s;
    var keys = Object.keys(map);
    keys.slice(0, Math.max(0, keys.length - 12)).forEach(function (k) { if (k !== launch && k !== search) { delete map[k]; } });
    store("abfahrt-links", JSON.stringify(map));
    store("abfahrt-settings", JSON.stringify(s));
    history.replaceState(null, "", location.pathname + search);
  }

  var settings = readSettings();
  function freshState(keep) {
    return { stations: null, first: null, raw: null, horizon: null, fetchedAt: 0, triedAt: 0, failures: 0,
             messages: keep ? keep.messages : null, msgAt: keep ? keep.msgAt : 0, wx: null, wxAt: 0, radar: null, radarAt: 0,
             error: null, loading: false };
  }
  var state = freshState(null);
  // nach Fehlschlägen seltener fragen: 30 s, 1, 2, 4 Min. … höchstens 5 Min. – die MVG nicht bedrängen
  function nextDue() { return state.triedAt + Math.min(REFRESH * Math.pow(2, state.failures), 5 * 60000); }

  // ---------- Abrufe ----------
  function resolveAll(query) {
    var cacheKey = "abfahrt-st:" + query, cached = null;
    try { cached = JSON.parse(store(cacheKey) || "null"); } catch (e) { cached = null; }
    if (cached && cached.length) { return Promise.resolve(cached); }
    var parts = query.split(";").map(function (s) { return s.trim(); }).filter(Boolean).slice(0, 3);
    return Promise.all(parts.map(A.resolveStation)).then(function (list) {
      if (!list.length || list.some(function (s) { return !s; })) { return null; }
      var slim = list.map(function (s) { return { globalId: s.globalId, name: s.name, latitude: s.latitude, longitude: s.longitude }; });
      store(cacheKey, JSON.stringify(slim));
      return slim;
    });
  }
  // Jeder Abruf gehört zu dem Zustand, mit dem er begann (mine): Wird inzwischen eine andere Haltestelle gewählt
  // (neuer Zustand), landet die Antwort nicht mehr unter dem neuen Titel – auch Wetter und Radar nicht.
  function load() {
    if (!settings.h || state.loading) { return; }
    var mine = state;
    mine.loading = true;
    var started = Date.now();
    mine.triedAt = started;
    (mine.stations ? Promise.resolve(mine.stations) : resolveAll(settings.h)).then(function (sts) {
      if (state !== mine) { return null; }
      if (!sts) { mine.error = "Haltestelle „" + settings.h + "“ nicht gefunden – bitte unter „Ändern“ prüfen."; mine.failures++; return null; }
      mine.stations = sts;
      var jobs = sts.map(function (s) { return A.fetchDepartures(s.globalId).catch(function () { return null; }); });
      var side = [], msgs = null;
      if (settings.m && (!mine.messages || started - mine.msgAt > SLOW) && started >= msgRetry.at) {   // Meldungen nur, wenn gewünscht (~370 KB)
        var noMsgs = function () { msgRetry.fails++; msgRetry.at = Date.now() + Math.min(10 * 60000, 60000 * Math.pow(2, msgRetry.fails)); };
        msgs = A.fetchMessages().then(function (m) {
          if (Array.isArray(m)) { mine.messages = m; mine.msgAt = Date.now(); msgRetry.fails = 0; msgRetry.at = 0; } else { noMsgs(); }
        }, noMsgs);
        side.push(msgs);
      }
      if (settings.w && sts[0].latitude && (!mine.wx || started - mine.wxAt > SLOW)) {
        side.push(A.fetchWeather(sts[0].latitude, sts[0].longitude).then(function (w) {
          if (A.buildWeather(w)) { mine.wx = w; mine.wxAt = Date.now(); }   // Rohdaten; ausgewertet wird beim Anzeigen
        }, function () {}));
      }
      // Regen-Hinweis aus dem Radar – wie auf dem TRMNL (Abfahrten und „Regenradar“)
      if (settings.w && sts[0].latitude && A.inRadarRange(sts[0].latitude, sts[0].longitude) && (!mine.radar || started - mine.radarAt > RADAR_EVERY)) {
        side.push(A.fetchRadar(sts[0].latitude, sts[0].longitude, Date.now()).then(function (r) {
          if (r && Array.isArray(r.radar) && r.radar.length) { mine.radar = r; mine.radarAt = Date.now(); }
        }, function () {}));
      }
      // Meldungen und Wetter kommen nach, ohne die Abfahrten aufzuhalten (beim ersten Öffnen wartet lookAhead kurz auf die
      // Meldungen: sie ändern Hinweise und Banner – Wetter und Radar nur die Zeile unter dem Titel)
      Promise.all(side).then(function () { if (state === mine) { render(); } });
      return Promise.all(jobs).then(function (deps) {
        if (state !== mine) { return null; }
        if (deps.some(function (d) { return d && d._http_error; })) {
          mine.error = "Haltestelle ungültig – bitte unter „Ändern“ prüfen.";
        } else if (deps.every(function (d) { return !Array.isArray(d); })) {
          mine.error = mine.raw ? "Keine Verbindung zur MVG – angezeigt wird der Stand von " + hhmm(mine.fetchedAt) + " Uhr." : "Die MVG ist gerade nicht erreichbar.";
        } else {
          var m = A.mergeDepartures(deps);
          mine.fetchedAt = Date.now(); mine.error = null; mine.failures = 0;
          return lookAhead(mine, sts, m, started, msgs);
        }
        if (mine.error) { mine.failures++; }
      });
    }).catch(function () {
      if (state !== mine) { return; }
      mine.error = mine.raw ? "Keine Verbindung – angezeigt wird der Stand von " + hhmm(mine.fetchedAt) + " Uhr." : "Keine Verbindung.";
      mine.failures++;
    }).then(function () {
      mine.loading = false;
      if (state === mine) { render(); }
    });
  }

  // Die MVG liefert je Abruf höchstens 30 Abfahrten – am Vogelweideplatz werktags eine Stunde. Deshalb weitere
  // Fenster lückenlos dazulesen (wie das TRMNL-Plugin): tagsüber bis 2½ Stunden voraus, abends und nachts bis
  // 7 Uhr früh (149 „morgen 05:56“, N74 „erst 01:41“). Gemerkte Fenster zählen sofort; gelesen wird im
  // Hintergrund und höchstens alle 10 Min. – nicht bei jedem Laden (alle 30 s), siehe readAhead in logik.js.
  // st: der Zustand, zu dem der Abruf gehört; m: die frische Liste {deps, horizonMs}; st.horizon: so weit ist die
  // Liste lückenlos bekannt; msgs: Promise auf die Meldungen (oder null). Ergebnis: Promise, auf das load() vor dem
  // Zeichnen wartet – oder null.
  // Erstes Öffnen (noch nichts angezeigt): höchstens WAIT_AHEAD (abends und nachts WAIT_AHEAD_NIGHT) auf die weiteren
  // Fenster, die Lage der Ziele und die Meldungen warten und dann einmal zeichnen (solange steht „Abfahrten werden
  // geladen …“). Sonst stünde eine Sekunde lang die Anzeige aus der frischen Liste allein da und dann eine andere
  // (Mo 20:24: „64 Harras“ als eigene Karte, mit den weiteren Fenstern nur Hinweis), und beim allerersten Öffnen
  // sortierten sich die Karten bis zu dreimal um, sobald die Lage der Ziele ankommt.
  function lookAhead(st, sts, m, now, msgs) {
    var cold = !st.raw;   // noch nichts angezeigt
    st.first = m; st.raw = m.deps; st.horizon = m.horizonMs;
    var run = sts.length === 1 ? A.readAhead(sts[0].globalId, m, now) : null;   // mehrere Haltestellen: nur die frischen Listen (wie im Plugin)
    var show = run ? run.known : m, holding = cold;
    st.raw = show.deps; st.horizon = show.horizonMs;
    var more = run && run.more ? run.more.then(function (got) {
      if (state !== st) { return; }               // andere Haltestelle
      if (st.first === m) {
        show = got;
        if (holding) { return; }                  // erstes Öffnen: gezeichnet wird unten, einmal
        st.raw = got.deps; st.horizon = got.horizonMs;
      } else if (st.first) {
        lookAhead(st, sts, st.first, Date.now());   // inzwischen neu geladen: das Gelesene an die neuere Liste hängen
      } else {
        return;
      }
      render();
    }) : null;
    if (!cold) { return null; }
    st.raw = null;
    var wait = A.aheadTarget(now) > now + A.COVER_MS ? WAIT_AHEAD_NIGHT : WAIT_AHEAD, until = Date.now() + wait;
    var parts = [msgs || null];
    if (more && run.known.horizonMs === m.horizonMs) { parts.push(more); }   // nichts gemerkt: auf die weiteren Fenster warten
    placeAll(show.deps, until);   // Lage der Ziele aus der frischen Liste gleich anfragen
    var ready = Promise.all(parts).then(function () { return placeAll(show.deps, until); });
    return Promise.race([ready.then(null, function () {}), new Promise(function (ok) { setTimeout(ok, wait); })]).then(function () {
      holding = false;   // MVG zu langsam: erst einmal, was da ist; der Rest kommt nach
      if (!st.raw && st.first === m) { st.raw = show.deps; st.horizon = show.horizonMs; }
    });
  }

  // ---------- Lage der Ziele (stadteinwärts / stadtauswärts), auf dem Gerät zwischengespeichert ----------
  var coords = readJSON("abfahrt-ziele", {}), pending = {}, failed = {}, redraw = null;
  function coordsOf(name) {
    if (!name) { return null; }
    var v = coords[name];
    if (Array.isArray(v) && typeof v[0] === "number" && typeof v[1] === "number") { return v; }
    if (v === 0) { return null; }                                   // gesucht, nicht gefunden
    if (!pending[name] && !(failed[name] > Date.now() - 10 * 60000) && Object.keys(pending).length < 4) {
      pending[name] = A.locate(name).then(function (p) {
        coords[name] = p || 0;
        var keys = Object.keys(coords);
        if (keys.length > 400) { keys.slice(0, keys.length - 400).forEach(function (k) { delete coords[k]; }); }
        store("abfahrt-ziele", JSON.stringify(coords));
      }, function () { failed[name] = Date.now(); }).then(function () {
        delete pending[name];
        clearTimeout(redraw);
        redraw = setTimeout(render, 80);                            // sobald die Lage da ist, richtig einsortieren
      });
    }
    return null;
  }
  // Lage aller Ziele einer Liste anfragen (höchstens 4 Abfragen gleichzeitig, siehe coordsOf). Promise: erfüllt, sobald
  // alle bekannt (oder gerade nicht zu bekommen) sind – oder spätestens, wenn eine Abfrage nach untilMs fertig wird.
  function placeAll(deps, untilMs) {
    var names = {};
    deps.forEach(function (d) { if (d && d.destination) { names[d.destination] = 1; } });
    var open = Object.keys(names).filter(function (n) {
      coordsOf(n);
      return !Object.prototype.hasOwnProperty.call(coords, n) && !(failed[n] > Date.now() - 10 * 60000);
    });
    var busy = Object.keys(pending).map(function (n) { return pending[n]; });
    if (!open.length || !busy.length || Date.now() >= untilMs) { return Promise.resolve(); }
    return Promise.race(busy).then(function () { return placeAll(deps, untilMs); });
  }

  // ---------- Darstellung ----------
  var firstTrip = false;   // nachts: die angezeigten Fahrten sind die ersten des Morgens
  // Volle Minuten bis zum Beginn der angesagten Minute, abgerundet (siehe minutesUntil in logik.js): Die Bahn fährt auch
  // einmal eine Minute vor Plan, und die MVG sagt das nicht voraus. „jetzt“ ist erst die Abfahrtsminute selbst (12. 10.: sonst
  // kam es eine Minute zu früh), die Minute davor heißt „gleich“.
  function countdown(t, now) {
    var m = A.minutesUntil(t, now);
    if (t <= now) { return "jetzt"; }
    if (m < 1) { return "gleich"; }
    if (m < 60) { return "in " + m + " Min."; }
    var h = Math.floor(m / 60), r = m % 60;
    return "in " + h + " Std." + (r ? " " + r + " Min." : "");
  }
  function badge(c) { return el("span", "badge badge--" + String(c.type || "").replace(/[^A-Z_]/g, ""), c.badge || c.line); }
  function card(c, now) {
    var box = el("article", "card" + (c.dormant ? " card--rest" : "")), head = el("div", "head");
    head.appendChild(badge(c));
    head.appendChild(el("div", "dest", c.destination));
    box.appendChild(head);
    if (c.dormant) {
      var rest = el("div", "rest", c.tomorrow ? "Heute keine Fahrt mehr" : "Nächste Fahrt");
      rest.appendChild(el("b", null, (c.tomorrow ? "morgen " : "erst ") + hhmm(c.t)));
      if (c.hint) { box.appendChild(el("div", "hint", c.hint)); }   // z. B. Umleitung wegen Bauarbeiten
      box.appendChild(rest);
      return box;
    }
    var next = el("div", "next");
    next.appendChild(el("span", "time" + (c.cancelled ? " x" : ""), hhmm(c.t)));
    var soon = !c.cancelled && A.minutesUntil(c.t, now) <= 2;   // rot: „in 2 Min.“, „in 1 Min.“, „gleich“, „jetzt“
    next.appendChild(el("span", "count" + (soon ? " count--soon" : ""), c.cancelled ? "fällt aus" : (firstTrip ? "erste Fahrt · " : "") + countdown(c.t, now)));
    box.appendChild(next);
    // Verspätung in Worten: die Uhrzeit ist schon die tatsächliche – „+3“ daneben liest man leicht als „3 dazurechnen“
    var late = c.delay > 0 && !c.cancelled;
    if (c.live || c.platform || late) {
      var meta = el("div", "meta");
      if (late) { meta.appendChild(el("span", "late" + (c.delay >= 5 ? " late--big" : ""), c.delay + " Min. später")); }
      if (c.live) { meta.appendChild(el("span", "live", "Echtzeit")); }
      if (c.platform) { meta.appendChild(el("span", null, "Gleis " + c.platform)); }
      box.appendChild(meta);
    }
    if (c.later.length) {
      var later = el("div", "later");
      later.appendChild(el("small", null, "danach"));
      c.later.forEach(function (l) { later.appendChild(el("span", l.cancelled ? "x" : null, hhmm(l.t))); });
      box.appendChild(later);
    } else if (c.last) {
      box.appendChild(el("div", "later", "letzte Fahrt"));
    }
    if (c.hint) { box.appendChild(el("div", "hint", c.hint)); }
    return box;
  }
  function stationName() {
    if (!state.stations) { return settings.h || "Abfahrt"; }
    var name = state.stations[0].name || settings.h;
    return state.stations.length > 1 ? name.replace(/\s*\([^)]*\)\s*$/, "") : name;   // „Hauptbahnhof (U, Tram)“ -> „Hauptbahnhof“
  }
  function render() {
    try { draw(); } catch (e) {   // ein Fehler bei Meldungen o. Ä. darf nicht die ganze Seite leeren
      if (window.console) { console.error(e); }
      var n = $("notices");
      n.textContent = "";
      n.appendChild(el("div", "notice offline", "Die Anzeige konnte nicht aufgebaut werden. Bitte die Seite neu laden."));
    }
  }
  function draw() {
    var now = Date.now(), rows = $("rows"), notices = $("notices"), empty = $("empty");
    $("title").textContent = settings.h ? stationName() : "Abfahrt";
    var rainSeries = state.radar && now - state.radarAt < RADAR_STALE ? A.radarSeries(state.radar, now) : [];
    // ohne Wettermodell (Open-Meteo gestört) bleibt der Regen-Hinweis aus dem Radar
    var w = settings.w && (state.wx || rainSeries.length) ? A.buildWeather(state.wx, rainSeries, now, hhmm) : null, sub = $("sub");
    sub.textContent = "";
    if (w) {
      if (w.temp !== null) {
        sub.appendChild(el("b", null, w.temp + "°"));
        sub.appendChild(document.createTextNode((w.hi !== null ? " (" + w.lo + "–" + w.hi + "°)" : "") + (w.text ? " " + w.text : "")));
      }
      if (w.rain) { if (w.temp !== null) { sub.appendChild(document.createTextNode(" · ")); } sub.appendChild(el("b", null, w.rain)); }
    } else {
      sub.textContent = "Abfahrten der MVG, live";
    }
    notices.textContent = "";
    rows.textContent = "";
    $("heads").hidden = true;
    empty.hidden = true;
    if (state.error) { notices.appendChild(el("div", "notice offline", state.error)); }
    if (!settings.h) {
      empty.hidden = false;
      empty.textContent = "Noch keine Haltestelle gewählt – oben auf „Ändern“ tippen.";
      $("stand").textContent = "";
      return;
    }
    if (!state.raw) {
      if (!state.error) { empty.hidden = false; empty.textContent = "Abfahrten werden geladen …"; }
      return;
    }

    var dormant = [];
    var st0 = state.stations && state.stations[0];
    var stop = st0 && typeof st0.latitude === "number" && typeof st0.longitude === "number" ? [st0.latitude, st0.longitude] : null;
    // graceMs: bis Ende der Abfahrtsminute; stop/coordsOf: Lage der Ziele („nur bis“ nur auf dem Weg);
    // day: „danach“ endet an der Betriebspause – der 149 um 20:16 ist die letzte Fahrt, nicht „danach 05:56“
    var cards = A.buildCards(state.raw, now, hhmm, { maxWaitMs: MAX_WAIT, horizonMs: state.horizon, laterN: 4, dormant: dormant,
                                                     stop: stop, coordsOf: coordsOf, graceMs: 60000, day: serviceDay });
    var night = false;
    if (!cards.length) {   // nachts: die ersten Fahrten des Morgens (wie im TRMNL-Plugin: „erste Fahrt“)
      cards = A.buildCards(state.raw, now, hhmm, { horizonMs: state.horizon, laterN: 4, stop: stop, coordsOf: coordsOf, graceMs: 60000,
                                                   day: serviceDay });
      night = cards.length > 0 && cards.every(function (c) { return c.t - now >= 60 * 60000; });
      dormant = [];
    }
    firstTrip = night;
    dormant.forEach(function (d) { d.tomorrow = serviceDay(d.t) !== serviceDay(now); });
    var alerts = settings.m && state.messages ? A.buildAlerts(state.messages, new Set(cards.map(function (c) { return c.line; })), now, hhmm) : [];
    A.attachHints(cards, alerts).slice(0, 3).forEach(function (a) {
      var n = el("div", "notice");
      n.appendChild(el("b", null, a.lines + ": "));
      n.appendChild(document.createTextNode((a.from ? "Ab " + hhmm(a.from) + " Uhr: " : "") + a.title));
      notices.appendChild(n);
    });

    if (settings.m && state.messages) { A.attachRestHints(dormant, state.messages, now, hhmm); }   // warum eine Linie (erst später) hier fährt
    // Zeilen je Linie: links stadteinwärts, rechts stadtauswärts (automatisch, siehe logik.js). Ruhende
    // Richtungen kommen dazu – „heute keine Fahrt mehr · morgen 05:56“ wie „erst 01:41“ (Nachtbus), wie im Plugin.
    var shown = cards.concat(dormant);
    var st = state.stations && state.stations[0];
    var sides = settings.d && st && typeof st.latitude === "number" ? A.directionSides(shown, [st.latitude, st.longitude], coordsOf) : null;
    // fahren alle Linien in dieselbe Richtung (Endhaltestelle am Stadtrand), wäre eine Spalte leer: eine Liste, wie im Plugin
    if (sides && !(shown.some(function (c) { return sides.get(c) === "L"; }) && shown.some(function (c) { return sides.get(c) === "R"; }))) { sides = null; }
    var split = !!sides;
    var groups = new Map();
    shown.forEach(function (c) {
      var key = c.sort.join("|") + "|" + c.line;
      if (!groups.has(key)) { groups.set(key, { sort: c.sort.concat([c.line]), L: [], R: [] }); }
      var g = groups.get(key);
      (split && sides.get(c) === "R" ? g.R : g.L).push(c);
    });
    var list = Array.from(groups.values()).sort(function (a, b) {
      for (var i = 0; i < a.sort.length; i++) { if (a.sort[i] !== b.sort[i]) { return a.sort[i] < b.sort[i] ? -1 : 1; } }
      return 0;
    });
    rows.className = "rows" + (split ? "" : " rows--single");
    $("heads").hidden = !split;
    var pairs = split ? A.packRows(list) : [];
    if (!split) { list.forEach(function (g) { g.L.forEach(function (c) { pairs.push([c]); }); }); }
    $("heads").classList.toggle("heads--one", pairs.length < 2);   // breit: zweite Überschrift nur bei zwei Zeilen
    pairs.forEach(function (pair) {
      var row = el("div", "row");
      row.appendChild(pair[0] ? card(pair[0], now) : el("div", "gap"));
      if (split) { row.appendChild(pair[1] ? card(pair[1], now) : el("div", "gap")); }
      rows.appendChild(row);
    });
    if (!list.length) { empty.hidden = false; empty.textContent = state.error ? "Keine aktuellen Daten." : "Derzeit keine Abfahrten."; }
    $("stand").textContent = "Stand " + secF.format(new Date(state.fetchedAt)) + " Uhr · aktualisiert sich alle 30 Sekunden, solange die Seite offen ist.";
  }

  // ---------- Haltestelle wählen ----------
  var dlg = $("settings"), q = $("q"), opts = $("opts"), searchTimer = null, searchSeq = 0;
  var listFor = null;   // zu welcher Eingabe die angezeigte Liste gehört ("" = ohne Eingabe: In der Nähe / zuletzt gewählt)
  var MODES = { UBAHN: ["U", "U-Bahn"], SBAHN: ["S", "S-Bahn"], TRAM: ["T", "Tram"], BUS: ["B", "Bus"], REGIONAL_BUS: ["B", "Bus"] };
  function recent() { return readJSON("abfahrt-zuletzt", []).filter(function (s) { return s && s.globalId && s.name; }); }
  function slim(s) { return { globalId: String(s.globalId), name: String(s.name), place: s.place ? String(s.place) : "", latitude: s.latitude, longitude: s.longitude,
                              transportTypes: Array.isArray(s.transportTypes) ? s.transportTypes.map(String).slice(0, 6) : [] }; }
  function option(s, extra) {
    var b = el("button", "opt"), seen = {};
    b.type = "button"; b.setAttribute("role", "option");
    b.appendChild(el("span", "opt-name", s.name));
    var sub = [];
    if (s.place && s.place !== "München") { sub.push(s.place); }
    if (extra) { sub.push(extra); }
    if (sub.length) { b.appendChild(el("span", "opt-sub", sub.join(" · "))); }
    var modes = el("span", "opt-modes");
    (s.transportTypes || []).forEach(function (t) {
      var m = MODES[t];
      if (m && !seen[m[0]]) { seen[m[0]] = 1; var x = el("span", "mode mode--" + m[0], m[0] === "T" ? "Tram" : m[0] === "B" ? "Bus" : m[0]); x.title = m[1]; modes.appendChild(x); }
    });
    b.appendChild(modes);
    b.addEventListener("click", function () { pickStation(s); });
    return b;
  }
  function message(text) { opts.textContent = ""; opts.appendChild(el("div", "opt-msg", text)); listFor = null; }
  function showStart() {   // ohne Eingabe: „In der Nähe“ und zuletzt gewählte Haltestellen
    opts.textContent = "";
    listFor = "";
    if (navigator.geolocation) {
      var near = el("button", "opt opt--near", "📍 Haltestellen in meiner Nähe");
      near.type = "button";
      near.addEventListener("click", findNearby);
      opts.appendChild(near);
    }
    var r = recent();
    if (r.length) {
      opts.appendChild(el("div", "opt-head", "Zuletzt gewählt"));
      r.forEach(function (s) { opts.appendChild(option(s)); });
    }
  }
  function findNearby() {
    message("Standort wird bestimmt …");
    navigator.geolocation.getCurrentPosition(function (pos) {
      message("Haltestellen in der Nähe werden gesucht …");
      A.fetchNearby(pos.coords.latitude, pos.coords.longitude).then(function (list) {
        if (!list.length) { message("Keine Haltestelle in der Nähe gefunden."); return; }
        opts.textContent = "";
        listFor = q.value.trim() ? null : "";
        opts.appendChild(el("div", "opt-head", "In der Nähe"));
        list.forEach(function (s) {
          var d = typeof s.distanceInMeters === "number" ? (s.distanceInMeters < 1000 ? Math.round(s.distanceInMeters / 10) * 10 + " m" : (s.distanceInMeters / 1000).toFixed(1).replace(".", ",") + " km") : "";
          opts.appendChild(option(s, d));
        });
      }, function () { message("Die MVG ist gerade nicht erreichbar."); });
    }, function (err) {
      message(err && err.code === 1 ? "Standort nicht freigegeben – bitte den Namen der Haltestelle eintippen." : "Standort nicht verfügbar – bitte den Namen eintippen.");
    }, { enableHighAccuracy: false, timeout: 10000, maximumAge: 120000 });
  }
  function search() {
    var text = q.value.trim(), seq = ++searchSeq;
    clearTimeout(searchTimer);
    if (!text) { showStart(); return; }
    if (text.indexOf(";") >= 0) { message("Mehrere Haltestellen: mit der Eingabetaste übernehmen."); return; }
    if (text.length < 2) { return; }
    searchTimer = setTimeout(function () {
      A.searchStations(text).then(function (list) {
        if (seq !== searchSeq) { return; }
        if (!list.length) { message("Nichts gefunden – andere Schreibweise oder eine Adresse versuchen."); return; }
        opts.textContent = "";
        listFor = text;
        list.forEach(function (s) { opts.appendChild(option(s)); });
      }, function () { if (seq === searchSeq) { message("Die MVG ist gerade nicht erreichbar."); } });
    }, 200);
  }
  function apply(h, station) {
    clearTimeout(searchTimer); searchSeq++;   // eine noch wartende Suche gehört zur alten Eingabe
    h = String(h || "").trim().slice(0, LIMIT);
    if (!h) { return; }
    if (station) { store("abfahrt-st:" + h, JSON.stringify([station])); }   // genau die gewählte Haltestelle
    var changed = h !== settings.h;
    settings = sane({ h: h, w: settings.w, d: settings.d, m: settings.m });
    writeSettings(settings);
    if (changed) { state = freshState(state); }
    closeSettings();
    render();
    load();
  }
  function pickStation(s) {
    s = slim(s);
    var r = recent().filter(function (x) { return x.globalId !== s.globalId; });
    r.unshift(s);
    store("abfahrt-zuletzt", JSON.stringify(r.slice(0, 6)));
    // Name im Link, wenn eindeutig (München), sonst die Global-ID – „Rotkreuzstraße“ gibt es mehrfach
    apply(!s.place || s.place === "München" ? s.name : s.globalId, s);
  }
  function openSettings() {
    q.value = "";
    $("dir").checked = settings.d; $("wx").checked = settings.w; $("msg").checked = settings.m;
    showStart();
    if (dlg.showModal) { dlg.showModal(); } else { dlg.setAttribute("open", ""); }
    q.focus();
  }
  function closeSettings() { if (dlg.close) { dlg.close(); } else { dlg.removeAttribute("open"); } }
  q.addEventListener("input", search);
  // Eingabetaste: erster Treffer bzw. mehrere mit „;“. Nur aus einer Liste, die zur Eingabe gehört – ist die Suche
  // noch unterwegs, stünden dort noch „Zuletzt gewählt“ oder die Treffer zur vorigen Eingabe. Dann sucht
  // resolveStation (genauer Name vor dem ersten Treffer).
  // Eine noch wartende Suche zählt dann nicht mehr: kein Abruf zu viel, keine Treffer im geschlossenen Dialog. Ohne Eingabe
  // nimmt sie den ersten Eintrag unter „Zuletzt gewählt“.
  $("setForm").addEventListener("submit", function (e) {
    e.preventDefault();
    var text = q.value.trim();
    clearTimeout(searchTimer); searchSeq++;
    if (text.indexOf(";") >= 0) { apply(text, null); return; }
    var first = listFor === text ? opts.querySelector(".opt:not(.opt--near)") : null;
    if (first) { first.click(); } else if (text) { apply(text, null); }
  });
  function toggle() {
    settings = sane({ h: settings.h, w: $("wx").checked, d: $("dir").checked, m: $("msg").checked });
    if (settings.h) { writeSettings(settings); }
    if (!settings.w) { state.wx = null; state.wxAt = 0; state.radar = null; state.radarAt = 0; }
    if (!settings.m) { state.messages = null; state.msgAt = 0; }
    render();
    if (settings.w || settings.m) { load(); }
  }
  $("dir").addEventListener("change", toggle);
  $("wx").addEventListener("change", toggle);
  $("msg").addEventListener("change", toggle);
  $("cancel").addEventListener("click", closeSettings);

  // ---------- Hell / Dunkel (Schalter unten; thema.js setzt das Design schon im <head>) ----------
  var T = window.AbfahrtThema, dark = $("dark");
  function syncTheme() { dark.checked = T.current() === "dark"; }
  if (T) {
    syncTheme();
    dark.addEventListener("change", function () { T.set(dark.checked ? "dark" : "light"); });
    T.onSystemChange(syncTheme);
    window.addEventListener("storage", function (e) { if (e.key === "mjh-theme" || e.key === null) { T.reload(); syncTheme(); } });
  } else {
    dark.closest(".theme").hidden = true;
  }
  $("edit").addEventListener("click", openSettings);
  $("title").addEventListener("click", openSettings);

  // ---------- Takt ----------
  // Auf volle 10 s ausgerichtet (nicht setInterval ab dem Öffnen): Alle Zeiten der MVG sind volle Minuten, der Countdown
  // wechselt also genau zur vollen Minute – sonst stünde „in 4 Min.“ bis zu 10 s zu lang da. Nach dem Aufwecken richtet
  // sich der Takt von selbst wieder aus.
  function nextTick() { setTimeout(tick, TICK - Date.now() % TICK + 20); }
  function tick() {
    nextTick();
    if (document.visibilityState !== "visible") { return; }
    render();
    if (Date.now() >= nextDue()) { load(); }
  }
  nextTick();
  document.addEventListener("visibilitychange", function () { if (document.visibilityState === "visible") { render(); load(); } });
  window.addEventListener("pageshow", function (e) { if (e.persisted) { load(); } });

  render();
  if (settings.h) { load(); } else { openSettings(); }
})();
