/* Abfahrten – Logik. Übertragung von trmnl-mvg-abfahrten/src/transform.py (TRMNL-Plugin) nach
   JavaScript: reine Funktionen ohne DOM, damit sich das Ergebnis mit der Python-Fassung vergleichen
   lässt. Zeiten bleiben als Millisekunden erhalten, formatiert wird erst beim Anzeigen (Countdown). */
(function (root) {
  "use strict";

  var API = "https://www.mvg.de/api/bgw-pt/v3";
  var WEATHER_API = "https://api.open-meteo.com/v1/forecast";
  var TYPE_RANK = { UBAHN: 1, SBAHN: 2, TRAM: 3, BUS: 4, REGIONAL_BUS: 5 };
  var ALERT_LOOKAHEAD_H = 12;          // Meldungen, die gelten oder in den nächsten 12 h beginnen
  // Regen-Hinweis aus dem DWD-Radar (Bright Sky) – genau wie im TRMNL-Plugin (transform.py, rain_hint) und im
  // Plugin „Regenradar“: ab 0,2 mm/h (Mittel aus 3 × 3 km), einzelner schwacher Wert = Rauschen, Regen vorbei
  // nach 10 trockenen Minuten. Ohne Radar dieselben Regeln aufs Wettermodell (Open-Meteo, 15-Minuten-Werte).
  var RADAR_API = "https://api.brightsky.dev/radar";
  var RADAR_BOX = [46.5, 55.5, 4.5, 15.5];   // ungefähre Reichweite des DWD-Radars; außerhalb nur Nullen
  var FRAME_MS = 5 * 60000, MMH_PER_UNIT = 0.12, WET_MMH = 0.2, DRY_FRAMES = 2;
  var DEP_LIMIT = 80;                  // angefragt – die MVG liefert seit Herbst 2026 je Abruf höchstens 30 (siehe COVER_MS)
  var COVER_MS = 150 * 60000;          // so weit soll die Abfahrtsliste mindestens reichen: Folgezeiten auch im 20-Minuten-Takt,
                                       // „letzte Fahrt“ (braucht 2 h Luft), stabile Anteile für Gabelungen. 30 Abfahrten sind am
                                       // Vogelweideplatz werktags nur eine Stunde – deshalb Fenster an Fenster weiterlesen.
  var FPW_DAYS = 7;                    // Meldungen „Fahrplanwechsel: …“ haben bei der MVG kein Enddatum – so viele Tage zeigen
  var LAST_MARGIN_MS = 2 * 3600000;    // „letzte Fahrt“ nur, wenn die Liste noch 2 h weiter reicht
  var AHEAD_FROM_H = 18, AHEAD_UNTIL_H = 5;   // abends/nachts bis 7 Uhr früh weiterlesen: Linien, die erst später (wieder) fahren
  var AHEAD_HOPS = 4;                  // höchstens so viele weitere Fenster je Kette, also in 10 Minuten (siehe readAhead)
  var AHEAD_FRESH_MS = 10 * 60000, AHEAD_STALE_MS = 30 * 60000;   // weitere Fenster wiederverwenden / notfalls noch nehmen
  var AHEAD_RETRY_MS = 2 * 60000, AHEAD_RETRY_MAX_MS = 10 * 60000;   // fiel ein weiteres Fenster aus: frühestens nach 2 Min. wieder
                                       // versuchen (die Seite lädt alle 30 s); je weiterem Fehlschlag doppelt so lange, höchstens 10 Min.
  var AHEAD_TRIES = 2;                 // weitere Fenster mit zwei Versuchen statt vier – fällt eines aus, liest ein späteres Laden
                                       // am gemerkten Ende weiter; die frische Liste behält ihre vier
  var DEST_EXTRA = { bf: 1, bahnhof: 1, west: 1, ost: 1, nord: 1, "süd": 1, sued: 1 };

  // ---------- kleine Helfer ----------
  function depTime(d) {
    var t = d.realtimeDepartureTime || d.plannedDepartureTime;
    return typeof t === "number" ? t : null;
  }
  // „in N Min.“: volle Minuten bis zum Beginn der angesagten Minute – abgerundet. Die MVG schneidet die Sekunden ab und
  // sagt nicht voraus, dass eine Bahn zu früh dran ist: Sie nennt dann die Planzeit (gemessen am 17. 12. 2026: eine 21 fuhr
  // 66 s vor Plan ab). Aufgerundet, wie noch in minutes_until im Plugin, verspräche „in 4 Min.“ bis zu einer Minute zu viel.
  function minutesUntil(t, nowMs) { return Math.max(0, Math.floor((t - nowMs) / 60000)); }
  function pad4(s) { s = String(s); while (s.length < 4) { s = "0" + s; } return s; }
  function cmp(a, b) {   // Tupel vergleichen wie in Python
    for (var i = 0; i < Math.min(a.length, b.length); i++) {
      if (a[i] < b[i]) { return -1; }
      if (a[i] > b[i]) { return 1; }
    }
    return a.length - b.length;
  }
  function byTime(x, y) { return x[0] - y[0]; }
  function counter(list) { var m = new Map(); list.forEach(function (k) { m.set(k, (m.get(k) || 0) + 1); }); return m; }
  function mostCommon(list) {   // wie Counter.most_common: nach Anzahl, bei Gleichstand erstes Auftreten
    var m = counter(list), out = [];
    m.forEach(function (n, k) { out.push([k, n]); });
    return out.sort(function (a, b) { return b[1] - a[1]; });
  }
  // Betriebstag (wechselt um 4 Uhr): Datum der Münchner Wanduhr, vor 4 Uhr der Vortag – wie im Plugin
  // ((datetime in Europe/Berlin − 4 h).date()). Nicht 4 h als Zeitspanne abziehen: In den Nächten der Zeitumstellung
  // läge die Grenze sonst um 3 bzw. 5 Uhr. Ergebnis „JJJJ-MM-TT“.
  var dayF = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit",
                                                 hour: "2-digit", hourCycle: "h23" });
  function serviceDay(ms) {
    var p = {};
    dayF.formatToParts(new Date(ms)).forEach(function (x) { p[x.type] = x.value; });
    return new Date(Date.UTC(+p.year, +p.month - 1, +p.day - (+p.hour % 24 < 4 ? 1 : 0))).toISOString().slice(0, 10);
  }
  function asInt(v, dflt) { var n = parseFloat(v); return isFinite(n) ? Math.trunc(n) : dflt; }
  function uniq(list) { var seen = new Set(); return list.filter(function (x) { if (!x || seen.has(x)) { return false; } seen.add(x); return true; }); }

  // „swm:03064:G:H:017“ -> „H“ (Hin) bzw. „R“ (Rück). Die letzte Stelle ist das Fahrplanjahr (016 bis Dezember 2026,
  // 017 danach) – sie wird nicht ausgewertet.
  function direction(d) {
    var p = String(d.lineId || "").split(":");
    return p.length > 4 && (p[3] === "H" || p[3] === "R") ? p[3] : "";
  }
  function groupKey(d) {    // Linie + Richtung (+ Steig); ohne Richtung der Steig bzw. das Ziel
    var dr = direction(d);
    return [String(d.label), dr, String(d.stopPointGlobalId || (dr ? "" : (d.destination || "")))];
  }
  function words(x) {
    x = String(x || "").toLowerCase().replace(/\(.*?\)/g, " ");
    return (x.match(/[^\s,\/.\-]+\.?/g) || []).map(function (w) {   // „Dachau Bahnhof“ = „Dachau Bf.“
      var s = w.replace(/\.$/, "");
      return [s === "bahnhof" ? "bf" : s, /\.$/.test(w)];
    });
  }
  // Dasselbe Ziel, nur anders geschrieben? („Unterföhr.Fichtenst.“ / „Unterföhring, Fichtenstraße“)
  function sameDest(a, b) {
    var A = words(a), B = words(b);
    if (A.length > B.length) { var t = A; A = B; B = t; }
    for (var i = 0; i < A.length; i++) {
      var wa = A[i][0], ca = A[i][1], wb = B[i][0], cb = B[i][1];
      if (!(wa === wb || (ca && wb.indexOf(wa) === 0) || (cb && wa.indexOf(wb) === 0))) { return false; }
    }
    if (!A.length) { return false; }
    for (var j = A.length; j < B.length; j++) { if (!DEST_EXTRA[B[j][0]]) { return false; } }
    return true;
  }
  function destKey(dest) { return String(dest).toLowerCase().replace(/bf\./g, "").replace(/[()]/g, "").trim(); }
  function clean(text) {
    text = String(text || "").split(/\s+/).join(" ").replace(/^[ \-–]+|[ \-–]+$/g, "");
    return text.replace(/\(H\) /g, "Haltestelle ");
  }
  function shortLabel(label) {   // „LUFTHANSA EXPRESS BUS“ -> „Lufthansa“
    label = String(label);
    if (label.length <= 5) { return label; }
    var w = label.split(/\s+/)[0];
    if (w === w.toUpperCase() && w.length > 3) { w = w.charAt(0) + w.slice(1).toLowerCase(); }
    return w.length <= 9 ? w : w.slice(0, 8) + "…";
  }
  function arr(x) { return Array.isArray(x) ? x : []; }   // Daten von außen: nur echte Listen durchlassen
  function num(v, dflt) { return typeof v === "number" && isFinite(v) ? v : dflt; }
  function hintTexts(d) {
    var infos = arr(d.infos).filter(function (i) { return i && typeof i === "object" && i.message; });
    infos.sort(function (a, b) { return (a.type !== "INCIDENT") - (b.type !== "INCIDENT"); });   // Störungen zuerst
    var texts = infos.map(function (i) { return clean(i.message); })
      .concat(arr(d.messages).filter(function (m) { return typeof m === "string"; }).map(clean));
    if (d.sev) { texts.unshift("Ersatzverkehr"); }
    return texts;
  }

  // ---------- Karten: eine je Linie + Richtung ----------
  // opts: {maxWaitMs, lines (Set, klein geschrieben), horizonMs, laterN, dormant (Array zum Füllen),
  //        stop ([lat, lon]), coordsOf (Ziel -> [lat, lon] | null),
  //        graceMs (so lange nach der angegebenen Minute bleibt eine Fahrt stehen – die MVG liefert nur volle Minuten),
  //        forks (false: Gabelungen – Ziel mit mindestens 40 % der Fahrten – bekommen keine eigene Karte, sondern
  //               bleiben Hinweis „fährt nur bis …“; das Plugin nutzt das, wenn sonst der Platz nicht reicht.
  //               Die Webseite hat keine Kartenobergrenze und lässt es bei true),
  //        day (Funktion ms -> Betriebstag, serviceDay; damit enden die Folgezeiten „danach“ an der Betriebspause,
  //             die nächste Fahrt wird nur bis dorthin gesucht, und „letzte Fahrt“ heißt: die letzte des Betriebstags)}
  // Mit stop/coordsOf: „fährt nur bis X“ nur, wenn X auf dem Weg zum Hauptziel liegt; liegt X in der
  // Gegenrichtung (Umleitung, Wendeschleife – Marathon 11. 10.: 19 „Einsteinstraße“ vom Steig Richtung
  // Berg am Laim), bekommt X eine eigene Karte (wie im TRMNL-Plugin).
  function buildCards(deps, nowMs, fmt, opts) {
    opts = opts || {};
    function spot(dest) {   // Lage eines Ziels – nur glaubwürdige (nicht direkt an der Haltestelle, kein Namensvetter weit weg)
      var p = opts.stop && opts.coordsOf && dest ? opts.coordsOf(dest) : null;
      if (!p) { return null; }
      var km = distKm(opts.stop, p);
      return km >= 0.2 && km <= 80 ? p : null;
    }
    function away(dest, main) { var g = headingGap(opts.stop, spot(dest), spot(main)); return g !== null && g > 90; }
    var laterN = opts.laterN || 3, groups = new Map();
    deps.forEach(function (d) {
      if (!d || typeof d !== "object") { return; }
      if (opts.lines && opts.lines.size && !opts.lines.has(String(d.label || "").toLowerCase())) { return; }
      var t = depTime(d);
      if (t === null || t + (opts.graceMs || 0) < nowMs || !d.label) { return; }
      var gk = groupKey(d), key = [TYPE_RANK[d.transportType] || 9, pad4(gk[0]), gk[1], gk[2]], ks = JSON.stringify(key);
      if (!groups.has(ks)) { groups.set(ks, { key: key, trips: [] }); }
      groups.get(ks).trips.push([t, d]);
    });
    // Steige derselben Linie + Richtung mit gleichen Zielen zusammenlegen (S1 nachts von anderem Gleis)
    var gs = Array.from(groups.values()).sort(function (a, b) { return cmp(a.key, b.key); });
    var parent = new Map(gs.map(function (g) { return [g, g]; }));
    function rootOf(g) { while (parent.get(g) !== g) { g = parent.get(g); } return g; }
    var dests = new Map(gs.map(function (g) { return [g, new Set(g.trips.map(function (x) { return x[1].destination; }))]; }));
    for (var i = 0; i < gs.length; i++) {
      for (var j = i + 1; j < gs.length; j++) {
        var a = gs[i], b = gs[j];
        if (a.key[0] === b.key[0] && a.key[1] === b.key[1] && (!a.key[2] || !b.key[2] || a.key[2] === b.key[2])) {
          var overlap = false;
          dests.get(a).forEach(function (x) { if (dests.get(b).has(x)) { overlap = true; } });
          if (overlap) { parent.set(rootOf(b), rootOf(a)); }
        }
      }
    }
    var merged = new Map();
    gs.forEach(function (g) { var r = rootOf(g); if (!merged.has(r)) { merged.set(r, []); } merged.get(r).push.apply(merged.get(r), g.trips); });
    var roots = Array.from(merged.keys()).sort(function (a, b) { return cmp(a.key, b.key); });

    // Gabelung (S2 nach Petershausen bzw. Altomünster): Ziele mit ≥ 40 % der Fahrten eigene Karte.
    // Anteile und Hauptziel nur aus der nahen Zukunft (COVER_MS ab der ersten Fahrt): Die MVG schreibt dasselbe Ziel
    // weiter voraus oft anders (Tram 25: bis ~100 Min. „Grünwald“, danach „Grünwald, Derbolfinger Pl.“). Seit die Liste
    // weiter reicht, hätte sonst die Fahrplan-Schreibweise die Mehrheit – mit Schein-Gabelung und falschem „nur bis“.
    function destOf(x) { return x[1].destination || ""; }
    function nearOf(trips) { return trips.filter(function (x) { return x[0] <= trips[0][0] + COVER_MS; }); }
    var split = [];
    roots.forEach(function (r) {
      var trips = merged.get(r).slice().sort(byTime), near = nearOf(trips), edge = trips[0][0] + COVER_MS, clusters = [];
      // nach Häufigkeit in der nahen Zukunft; was nur weiter voraus vorkommt, dahinter (wie Counter.update im Plugin)
      var order = counter(near.map(destOf)), ranked = [];
      trips.forEach(function (x) { if (!order.has(destOf(x))) { order.set(destOf(x), 0); } });
      order.forEach(function (n, k) { ranked.push([k, n]); });
      ranked.sort(function (a, b) { return b[1] - a[1]; }).forEach(function (e) {
        if (!clusters.some(function (c) { return sameDest(e[0], c[0]); })) { clusters.push([e[0], []]); }
      });
      trips.forEach(function (x) {
        var dst = destOf(x);
        clusters.find(function (c) { return c[0] === dst || sameDest(dst, c[0]); })[1].push(x);
      });
      var nNear = function (c) { return c[1].filter(function (x) { return x[0] <= edge; }).length; };
      var far = clusters.slice(1).filter(function (c) { return away(c[0], clusters[0][0]); });   // Gegenrichtung: nie „nur bis“
      // Gabelung nur, wenn sich die Ziele abwechseln: Kurzläufer erst nach der letzten nahen Fahrt des Hauptziels
      // (21 nachts 00:57/01:17 nur bis Max-Weber-Platz) bleiben auf dessen Karte (wie im Plugin)
      var mainLast = clusters[0][1].reduce(function (m, x) { return x[0] <= edge && x[0] > m ? x[0] : m; }, 0);
      var big = opts.forks === false ? [] :
        clusters.filter(function (c) {
          return far.indexOf(c) < 0 && nNear(c) >= 2 && nNear(c) * 5 >= near.length * 2 && (c === clusters[0] || c[1][0][0] < mainLast);
        });
      if (!big.length) { big = clusters.slice(0, 1); }
      if (big.length + far.length < 2) { split.push(trips); return; }
      clusters.forEach(function (c) { if (big.indexOf(c) < 0 && far.indexOf(c) < 0) { big[0][1].push.apply(big[0][1], c[1]); } });
      big.concat(far).forEach(function (c) { split.push(c[1].slice().sort(byTime)); });
    });

    var cards = [];
    function pause(a, b) { return !!opts.day && b - a > LAST_MARGIN_MS && opts.day(b) !== opts.day(a); }   // Betriebspause dazwischen?
    split.forEach(function (trips) {
      var first = trips[0][1];
      var sort = [TYPE_RANK[first.transportType] || 9, pad4(first.label)];
      // Hauptziel aus der nahen Zukunft – hat sie nur wenige Fahrten (nachts: 00:37 Westfriedhof, dann 00:57/01:17 nur
      // bis Max-Weber-Platz), aus der ganzen Liste: „Westfriedhof · fährt nur bis Max-Weber-Platz“ (wie transform.py)
      var pool = nearOf(trips), mainDest = mostCommon((pool.length >= 4 ? pool : trips).map(destOf))[0][0];
      var dc = counter(trips.map(function (x) { return (x[1].destination || "").toLowerCase(); }));
      // fährt erst nach der Wartezeit wieder: ruhende Richtung (z. B. 149 nach Betriebsschluss)
      if (opts.maxWaitMs != null && trips[0][0] > nowMs + opts.maxWaitMs) {
        var nx = trips.find(function (x) { return !x[1].cancelled; });
        // nur bis zum Listenende: Fahrten aus dem Mitternachts-Block dahinter (N27 01:05 am Mittag) sind unsicher
        if (opts.dormant && nx && (opts.horizonMs == null || nx[0] <= opts.horizonMs)) {
          opts.dormant.push({ line: String(first.label), badge: shortLabel(first.label), type: first.transportType || "BUS",
                              destination: mainDest, t: nx[0], dormant: true, dests: dc, sort: sort });
        }
        return;
      }
      // groß: die nächste Fahrt, die nicht ausfällt; fallen alle aus, bleibt die Karte durchgestrichen. Gesucht wird nur
      // bis zur Betriebspause: Fällt die letzte Fahrt des Abends aus, steht sie durchgestrichen da – nicht die Fahrt von
      // morgen früh als nächste Abfahrt.
      var cut = trips.length;
      for (var ci = 1; ci < trips.length; ci++) { if (pause(trips[ci - 1][0], trips[ci][0])) { cut = ci; break; } }
      var iNxt = trips.slice(0, cut).findIndex(function (x) { return !x[1].cancelled; });
      var allCancelled = iNxt < 0, nxt = allCancelled ? trips[0] : trips[iNxt], gone = allCancelled ? [] : trips.slice(0, iNxt);
      var t = nxt[0], d = nxt[1];
      // Folgezeiten („danach“). Was erst nach der Betriebspause fährt (anderer Betriebstag und über zwei Stunden
      // später), gehört nicht dazu: Der 149 um 20:16 ist die letzte Fahrt – „danach 05:56“ wäre irreführend; die
      // Linie erscheint dann als ruhende Karte („morgen 05:56“). Dieselbe Minute zweimal (S1-Flügelzug: ein Zug, zwei
      // Einträge) zählt einmal; eine Fahrt hinter dem Listenende mit über zwei Stunden Abstand (Ausreißer von Mitternacht)
      // gehört nicht unter „danach“.
      var later = [], prev = t;
      for (var k = 0; k < trips.length; k++) {
        var lt = trips[k][0];
        if (lt <= prev) { continue; }
        if (later.length === laterN ||
            (lt - prev > LAST_MARGIN_MS && (pause(prev, lt) || (opts.horizonMs != null && lt > opts.horizonMs)))) { break; }
        later.push(trips[k]);
        prev = lt;
      }
      var texts = hintTexts(d);
      if (mainDest && d.destination && !sameDest(d.destination, mainDest) &&
          !texts.some(function (x) { return x.toLowerCase().indexOf("nur bis") >= 0; })) {
        // „nur bis“ nur, wenn das Ziel näher auf dem Weg liegt; weiter oder seitlich: „fährt bis“
        var p = spot(d.destination), q = spot(mainDest);
        var beyond = !!(p && q) && (distKm(opts.stop, p) >= distKm(opts.stop, q) || (headingGap(opts.stop, p, q) || 0) > 90);
        texts.unshift("fährt " + (beyond ? "" : "nur ") + "bis " + d.destination);
      }
      if (gone.length) { texts.unshift(gone.length === 1 ? fmt(gone[0][0]) + " fällt aus" : "Ausfälle bis " + fmt(gone[gone.length - 1][0])); }
      cards.push({
        line: String(d.label), badge: shortLabel(d.label), type: d.transportType || "BUS",
        destination: mainDest || d.destination || "", t: t, live: !!d.realtime, cancelled: allCancelled,
        platform: d.platform, delay: asInt(d.delayInMinutes, 0),
        later: later.map(function (x) { return { t: x[0], cancelled: !!x[1].cancelled }; }),
        // „letzte Fahrt“: die letzte des Betriebstags – die Liste muss in den nächsten Betriebstag reichen (oder 3 h weit);
        // sonst bekäme tagsüber jede Linie mit 2–3 Stunden Pause und der N74 um 05:11 den Zusatz (wie im Plugin)
        last: !later.length && opts.horizonMs != null && opts.horizonMs - t >= LAST_MARGIN_MS &&
              (!opts.day || opts.day(opts.horizonMs) !== opts.day(t) || opts.horizonMs - t >= 3 * 3600000),
        hint: uniq(texts).join(" · ") || null, dests: dc, sort: sort
      });
    });
    return cards;
  }

  // ---------- Richtungsspalten ----------
  // links, wenn das Hauptziel passt oder die Mehrheit der Fahrten dorthin geht (Kurzläufer zählen nicht)
  function isLeft(c, terms) {
    var hits = 0, total = 0;
    (c.dests || new Map()).forEach(function (n, d) { total += n; if (terms.some(function (t) { return d.indexOf(t) >= 0; })) { hits += n; } });
    return terms.some(function (t) { return c.destination.toLowerCase().indexOf(t) >= 0; }) || hits * 2 > total;
  }
  function parseTerms(s) { return String(s || "").split(",").map(function (t) { return t.trim().toLowerCase(); }).filter(Boolean); }

  // ---------- stadteinwärts / stadtauswärts – automatisch ----------
  // Liegt das Ziel von der Haltestelle aus in Richtung Marienplatz (Winkel unter 90°), ist es
  // stadteinwärts. Je Linie stehen die beiden Richtungen dann links und rechts – auch bei Linien,
  // die die Stadt umfahren (Bus 64, früher X30): die Richtung mit dem kleineren Winkel kommt nach links.
  var CENTER = [48.13725, 11.57542];   // Marienplatz
  function flat(p, ref) { return [(p[1] - ref[1]) * Math.cos(ref[0] * Math.PI / 180), p[0] - ref[0]]; }
  function distKm(a, b) { var v = flat(b, a); return Math.sqrt(v[0] * v[0] + v[1] * v[1]) * 111.2; }
  function angleToCenter(stop, dest) {
    var a = flat(dest, stop), b = flat(CENTER, stop), la = Math.hypot(a[0], a[1]), lb = Math.hypot(b[0], b[1]);
    if (!la || !lb) { return null; }
    return Math.acos(Math.max(-1, Math.min(1, (a[0] * b[0] + a[1] * b[1]) / (la * lb)))) * 180 / Math.PI;
  }
  // Winkel (Grad) zwischen den Richtungen stop→a und stop→b – oder null, wenn eine Lage fehlt
  function headingGap(stop, a, b) {
    if (!stop || !a || !b) { return null; }
    var u = flat(a, stop), v = flat(b, stop), lu = Math.hypot(u[0], u[1]), lv = Math.hypot(v[0], v[1]);
    if (!lu || !lv) { return null; }
    return Math.acos(Math.max(-1, Math.min(1, (u[0] * v[0] + u[1] * v[1]) / (lu * lv)))) * 180 / Math.PI;
  }
  // cards: Karten (auch ruhende), stop: [lat, lon], coordsOf(ziel) -> [lat, lon] | null
  // Ergebnis: Map Karte -> "L" | "R"; null, wenn die Haltestelle selbst in der Innenstadt liegt
  function directionSides(cards, stop, coordsOf) {
    if (!stop || distKm(stop, CENTER) < 1.5) { return null; }   // Innenstadt: eine Liste
    var sides = new Map(), groups = new Map();
    cards.forEach(function (c) {
      var p = coordsOf(c.destination), ang = p ? angleToCenter(stop, p) : null;
      c._angle = ang;
      if (!groups.has(c.line)) { groups.set(c.line, []); }
      groups.get(c.line).push(c);
    });
    if (cards.every(function (c) { return c._angle === null; })) {   // Lage noch unbekannt: erst einmal eine Liste
      cards.forEach(function (c) { delete c._angle; });
      return null;
    }
    groups.forEach(function (list) {
      var known = list.filter(function (c) { return c._angle !== null; }).sort(function (a, b) { return a._angle - b._angle; });
      known.forEach(function (c) { sides.set(c, c._angle < 90 ? "L" : "R"); });
      var hasL = known.some(function (c) { return sides.get(c) === "L"; }), hasR = known.some(function (c) { return sides.get(c) === "R"; });
      if (known.length >= 2 && !hasL) { sides.set(known[0], "L"); hasL = true; }                     // umfährt die Stadt
      if (known.length >= 2 && !hasR) { sides.set(known[known.length - 1], "R"); hasR = true; }
      list.forEach(function (c) { if (c._angle === null) { sides.set(c, hasL && !hasR ? "R" : "L"); } });   // Lage unbekannt
    });
    cards.forEach(function (c) { delete c._angle; });
    return sides;
  }

  // Zeilen aus den Linien (je {L: [...], R: [...]}, nach Linie sortiert) -> [[links, rechts], ...] (fehlend: null).
  // Fährt eine Linie in beide Richtungen, stehen sie nebeneinander. Was nur in eine Richtung fährt
  // (Endhaltestelle, abends) oder überzählig ist (S1 nach Freising und zum Flughafen), rückt in seiner
  // Spalte auf – sonst stünde es allein neben einer Lücke (Arabellapark: acht Zeilen, jede halb leer).
  // Wie pack_rows im Plugin.
  function packRows(groups) {
    var rows = [], L = [], R = [];
    function put(ls, rs) {
      for (var i = 0; i < Math.max(ls.length, rs.length); i++) { rows.push([ls[i] || null, rs[i] || null]); }
    }
    groups.forEach(function (g) {
      var n = Math.min(g.L.length, g.R.length);
      if (n) { put(L, R); L = []; R = []; put(g.L.slice(0, n), g.R.slice(0, n)); }
      L = L.concat(g.L.slice(n)); R = R.concat(g.R.slice(n));
    });
    put(L, R);
    return rows;
  }

  // ---------- Meldungen ----------
  // Meldungen zu diesen Linien, die jetzt gelten oder bis untilMs (Standard: 12 h) beginnen
  function buildAlerts(messages, labels, nowMs, fmt, untilMs) {
    var horizon = typeof untilMs === "number" ? untilMs : nowMs + ALERT_LOOKAHEAD_H * 3600000, out = [];
    (Array.isArray(messages) ? messages : []).forEach(function (m) {
      if (!m || typeof m !== "object") { return; }
      var ls = new Set();
      arr(m.lines).forEach(function (l) {
        var lab = Array.isArray(l) ? l[0] : l && typeof l === "object" ? l.label : null;
        if (lab) { ls.add(String(lab).replace(/^SEV\s+/, "")); }   // „SEV S2“ betrifft die S2
      });
      var hit = Array.from(ls).filter(function (l) { return labels.has(l); }).sort(function (a, b) { return pad4(a) < pad4(b) ? -1 : pad4(a) > pad4(b) ? 1 : 0; });
      if (!hit.length) { return; }
      var spans = arr(m.incidentDurations).length ? m.incidentDurations : [{ from: m.validFrom, to: m.validTo }];
      var span = spans.find(function (s) { return s && typeof s === "object" && num(s.from, 0) <= horizon && num(s.to, 9e15) >= nowMs; });
      if (!span) { return; }
      var starts = num(span.from, 0), title = clean(m.title);
      // „Fahrplanwechsel: Tausch der Linienäste im Münchner Osten“ (13. 12. 2026) hat kein Enddatum und hinge sonst
      // für immer an beiden 21-Karten. Solche Meldungen nur FPW_DAYS zeigen und hinter alles andere einreihen –
      // eine Umleitung oder Baustelle derselben Linie geht vor (wie im TRMNL-Plugin).
      // Erkannt am Anfang des Titels, auch „Zum Fahrplanwechsel: …“, als ganzes Wort (re.match(r"(zum\s+)?fahrplanwechsel\b")
      // im Plugin – \b dort mit Umlauten, daher hier ausgeschrieben); befristet nur mit bekanntem Beginn.
      var fpw = /^(zum\s+)?fahrplanwechsel(?![0-9a-z_\u00b5\u00c0-\u024f])/.test(title.toLowerCase());
      if (fpw && starts && nowMs - starts > FPW_DAYS * 86400000) { return; }
      out.push([[m.type !== "INCIDENT" ? 1 : 0, fpw ? 1 : 0, starts], {
        lines: hit.slice(0, 4).join(" · ") + (hit.length > 4 ? " …" : ""), title: title,
        from: starts <= nowMs ? null : starts, hit: hit, description: clean(m.description || "")
      }]);
    });
    out.sort(function (a, b) { return cmp(a[0], b[0]); });
    return out.map(function (x) { return x[1]; });
  }
  function stripDirection(text, dest) {   // „in Richtung Arabellapark“ ist auf der Arabellapark-Karte doppelt
    var key = destKey(dest), low = text.toLowerCase(), i = low.indexOf(key), prefixes = ["in richtung ", "richtung "];
    for (var p = 0; p < prefixes.length; p++) {
      var j = i - prefixes[p].length;
      if (i >= 0 && j >= 0 && low.slice(j, i) === prefixes[p]) {
        var rest = text.slice(i + key.length).replace(/^\s+/, "");
        if (rest.toLowerCase().indexOf("bf") === 0) { rest = rest.charAt(2) === "." ? rest.slice(3) : rest.slice(2); }
        var stripped = (text.slice(0, j) + " " + rest).split(/\s+/).join(" ").trim();
        return stripped.length >= 8 ? stripped : text;
      }
    }
    return text;
  }
  // Laufende Meldungen an die passenden Karten hängen; Rest (und Künftiges) fürs Banner
  function attachHints(cards, alerts) {
    var rest = [];
    alerts.forEach(function (a) {
      var used = false;
      if (a.from === null) {
        var same = cards.filter(function (c) { return c && !c.dormant && a.hit.indexOf(c.line) >= 0; });
        var title = a.title.toLowerCase();
        var named = same.filter(function (c) { return title.indexOf(destKey(c.destination)) >= 0; });
        if (!named.length && title.indexOf("richtung") >= 0) { same = []; }   // Richtung ohne Karte -> Banner
        (named.length ? named : same).forEach(function (c) {
          if (!c.hint) { c.hint = named.length ? stripDirection(a.title, c.destination) : a.title; }
          used = true;
        });
      }
      if (!used) { rest.push(a); }
    });
    return rest;
  }
  // Ruhende Richtungen („erst 22:51“): die Meldung zur Linie, die bis zu ihrer nächsten Fahrt beginnt (eine Stunde
  // Spielraum – „ca. 23:00“, erste umgeleitete Fahrt 22:51). Erklärt, warum eine Linie auftaucht (13. 10.: die 21 fuhr
  // nachts wegen Bauarbeiten über den Vogelweideplatz). Ohne den Abschnitt vorn („A <> B: …“) – der Grund zählt.
  function attachRestHints(cards, messages, nowMs, fmt) {
    cards.forEach(function (c) {
      if (!c || !c.dormant || c.hint || typeof c.t !== "number") { return; }
      var hits = buildAlerts(messages, new Set([c.line]), nowMs, fmt, c.t + 3600000);
      for (var i = 0; i < hits.length; i++) {
        var title = hits[i].title.toLowerCase(), named = title.indexOf(destKey(c.destination)) >= 0;
        if (title.indexOf("richtung") >= 0 && !named) { continue; }   // gilt für die andere Richtung
        var text = named ? stripDirection(hits[i].title, c.destination) : hits[i].title;
        c.hint = text.replace(/^[^:<>]{2,60}<>[^:<>]{2,60}:\s*/, "") || text;
        return;
      }
    });
  }

  // ---------- Wetter ----------
  function weatherKind(code, isDay) {
    if (code === 0) { return [isDay ? "sun" : "moon", "klar"]; }
    if (code === 1 || code === 2) { return [isDay ? "partly" : "moon", code === 1 ? "heiter" : "wolkig"]; }
    if (code === 3) { return ["cloud", "bedeckt"]; }
    if (code === 45 || code === 48) { return ["fog", "Nebel"]; }
    if ((code >= 71 && code <= 77) || code === 85 || code === 86) { return ["snow", "Schnee"]; }
    if (code >= 95) { return ["thunder", "Gewitter"]; }
    if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82)) { return ["rain", "Regen"]; }
    return ["cloud", ""];
  }
  function inRadarRange(lat, lon) {
    return lat >= RADAR_BOX[0] && lat <= RADAR_BOX[1] && lon >= RADAR_BOX[2] && lon <= RADAR_BOX[3];
  }
  // Bright Sky, Format „plain“ -> [[Beginn ms, mm/h]] am Ort ab viewMs (ein Bild umfasst die 5 Minuten davor)
  function radarSeries(r, viewMs) {
    var out = [];
    try {
      var cx = Math.round(+r.latlon_position.x), cy = Math.round(+r.latlon_position.y);
      r.radar.forEach(function (f) {
        var t = Date.parse(f && f.timestamp), g = f && f.precipitation_5, vals = [];
        if (!(t > viewMs) || !Array.isArray(g)) { return; }
        for (var y = cy - 1; y <= cy + 1; y++) {
          for (var x = cx - 1; x <= cx + 1; x++) {
            var v = Array.isArray(g[y]) ? g[y][x] : undefined;
            if (typeof v === "number") { vals.push(v < 32768 ? v : 0); }
          }
        }
        if (vals.length) { out.push([t - FRAME_MS, vals.reduce(function (a, b) { return a + b; }, 0) / vals.length * MMH_PER_UNIT]); }
      });
    } catch (e) {
      return [];
    }
    return out.sort(byTime);
  }
  // Ersatz ohne Radar: 15-Minuten-Summen (Wert = die 15 Minuten davor), zwei Stunden ab viewMs
  function modelSeries(w, viewMs) {
    var out = [];
    try {
      var times = w.minutely_15.time, pr = w.minutely_15.precipitation;
      for (var i = 0; i < times.length && out.length < 8; i++) {
        var end = typeof times[i] === "number" ? times[i] * 1000 : Date.parse(times[i]);
        if (end > viewMs) { out.push([end - 15 * 60000, (pr[i] || 0) * 4]); }
      }
    } catch (e) {
      return [];
    }
    return out;
  }
  // einzelner sehr schwacher Wert zwischen trockenen = Rauschen in der Vorhersage – außer jetzt (gemessen)
  function wetMask(series) {
    var raw = series.map(function (s) { return s[1] >= WET_MMH; });
    return raw.map(function (w, i) {
      var v = series[i][1];
      return w && (i === 0 || !(v < 2 * WET_MMH && !(i + 1 < raw.length && raw[i + 1]) && !raw[i - 1]));
    });
  }
  // „Regen bis 22:30“ / „Regen hält an“ / „Regen ab 22:05“ / null
  function rainHint(series, word, hhmm) {
    if (!series || !series.length) { return null; }
    var wet = wetMask(series);
    function dryFrom(start) {
      for (var i = start; i < wet.length; i++) {
        if (!wet.slice(i, i + DRY_FRAMES).some(Boolean)) { return i; }
      }
      return null;
    }
    if (wet[0]) {
      var stop = dryFrom(0);
      return stop === null ? word + " hält an" : word + " bis " + hhmm(series[stop][0]);
    }
    var first = wet.indexOf(true);
    return first >= 0 ? word + " ab " + hhmm(series[first][0]) : null;
  }
  // rainSeries: Radar-Verlauf (leer/ohne: Wettermodell); viewMs + hhmm: ab wann und wie formatieren
  function buildWeather(w, rainSeries, viewMs, hhmm) {
    var full = fromModel();
    if (full) { return full; }
    // Wettermodell fehlt (Open-Meteo gestört): der Regen-Hinweis aus dem Radar gilt trotzdem – ohne Temperatur,
    // „Regen“ (Schnee erkennt das Radar nicht). Trocken: nichts. Wie im TRMNL-Plugin.
    var r = rainSeries && rainSeries.length && hhmm && typeof viewMs === "number" ? rainHint(rainSeries, "Regen", hhmm) : null;
    return r ? { temp: null, kind: "rain", text: "", rain: r, lo: null, hi: null } : null;
    function fromModel() {
      try {
        var cur = w.current, k = weatherKind(Math.trunc(cur.weather_code), !!(cur.is_day === undefined ? 1 : cur.is_day));
        if (typeof cur.temperature_2m !== "number") { return null; }
        // Radar sieht nur Niederschlag – Schnee nach Wettercode oder bei Frost
        var word = k[0] === "snow" || cur.temperature_2m <= 0.5 ? "Schnee" : "Regen", rain = null;
        if (hhmm && typeof viewMs === "number") {
          rain = rainHint(rainSeries && rainSeries.length ? rainSeries : modelSeries(w, viewMs), word, hhmm);
        }
        var temps = ((w.hourly || {}).temperature_2m || []).filter(function (x) { return typeof x === "number"; });
        var lo = temps.length ? Math.round(Math.min.apply(null, temps)) : null, hi = temps.length ? Math.round(Math.max.apply(null, temps)) : null;
        return { temp: Math.round(cur.temperature_2m), kind: k[0], text: k[1], rain: rain, lo: lo, hi: lo !== null && hi !== lo ? hi : null };
      } catch (e) {
        return null;
      }
    }
  }

  // ---------- Abrufe ----------
  function getJSON(url, params, timeoutMs, tries) {
    var q = params ? "?" + Object.keys(params).filter(function (k) { return params[k] !== undefined && params[k] !== ""; })
      .map(function (k) { return encodeURIComponent(k) + "=" + encodeURIComponent(params[k]); }).join("&") : "";
    var ctl = typeof AbortController !== "undefined" ? new AbortController() : null;
    var timer = ctl ? setTimeout(function () { ctl.abort(); }, timeoutMs || 8000) : null;
    // Serverfehler und Verbindungsfehler: bis zu 4 (bzw. tries) Versuche mit kurzer Pause, alle innerhalb derselben
    // Frist (14. 10. morgens beantwortete die MVG jede zweite Abfahrten-Abfrage mit 500 – wie im TRMNL-Plugin)
    function attempt(n) {
      return fetch(url + q, { headers: { Accept: "application/json" }, signal: ctl ? ctl.signal : undefined,
                              credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store" })
        .then(function (r) {
          if (r.status >= 400 && r.status < 500) { return { _http_error: r.status }; }
          if (!r.ok) { throw new Error("HTTP " + r.status); }
          return r.json();
        })
        .catch(function (e) {
          if (n >= (tries || 4) - 1 || (ctl && ctl.signal.aborted)) { throw e; }
          return new Promise(function (ok) { setTimeout(ok, 150 * (n + 1)); }).then(function () { return attempt(n + 1); });
        });
    }
    return attempt(0).finally(function () { if (timer) { clearTimeout(timer); } });
  }
  // Heißt eine Haltestelle genau wie die Eingabe, ist sie gemeint: Die Suche der MVG nennt bei „Laim“ zuerst
  // „Berg am Laim“ – aber nur am selben Ort wie der erste Treffer („Flughafen“ heißt auch eine Haltestelle in
  // Nürnberg). hits: die Antwort der Suche, wie sie kommt (wie resolve_station im Plugin).
  function exactStation(hits, query) {
    var q = String(query || "").trim().toLowerCase(), list = arr(hits), first = list[0];
    var place = first && typeof first === "object" && first.place != null ? first.place : null;
    return list.find(function (h) {
      return h && typeof h === "object" && h.type === "STATION" && h.globalId && String(h.name || "").trim().toLowerCase() === q &&
             (h.place != null ? h.place : null) === place;
    }) || null;
  }
  // Haltestelle aus Name, Adresse oder Global-ID
  function resolveStation(query) {
    var q = String(query || "").trim();
    if (/^de:\d+:\d+$/.test(q)) {
      return getJSON(API + "/stations/" + q).then(function (s) { return s && s.globalId ? s : { globalId: q, name: q }; },
                                                   function () { return { globalId: q, name: q }; });
    }
    return getJSON(API + "/locations", { query: q }).then(function (hits) {
      hits = arr(hits).filter(function (h) { return h && typeof h === "object"; });
      if (!hits.length) { return null; }
      var exact = exactStation(hits, q);
      if (exact) { return exact; }
      if (hits[0].type === "STATION" && hits[0].globalId) { return hits[0]; }
      var first = hits[0];
      if (first.latitude && first.longitude) {
        return getJSON(API + "/stations/nearby", { latitude: first.latitude, longitude: first.longitude }).then(function (near) {
          return Array.isArray(near) && near.length ? near[0] : hits.find(function (h) { return h.type === "STATION"; }) || null;
        });
      }
      return hits.find(function (h) { return h.type === "STATION"; }) || null;
    });
  }
  function searchStations(query) {
    return getJSON(API + "/locations", { query: query }).then(function (hits) {
      var list = arr(hits).filter(function (h) { return h && h.type === "STATION" && h.globalId && h.name; });
      var exact = exactStation(hits, query);   // steht oben: Die Eingabetaste nimmt den ersten Treffer
      if (exact) { list.splice(list.indexOf(exact), 1); list.unshift(exact); }
      return list.slice(0, 8);
    });
  }
  function fetchNearby(lat, lon) {   // auf ~100 m gerundet: genauer muss die MVG den Standort nicht kennen
    return getJSON(API + "/stations/nearby", { latitude: lat.toFixed(3), longitude: lon.toFixed(3) }).then(function (list) {
      return arr(list).filter(function (h) { return h && h.globalId && h.name; }).slice(0, 8);
    });
  }
  function locate(name) {           // Lage eines Ziels (für stadteinwärts / stadtauswärts)
    return getJSON(API + "/locations", { query: String(name).replace(/\s*\([^)]*\)\s*$/, "") }).then(function (hits) {
      var h = arr(hits).find(function (x) { return x && x.type === "STATION" && typeof x.latitude === "number"; }) ||
              arr(hits).find(function (x) { return x && typeof x.latitude === "number"; });
      return h ? [h.latitude, h.longitude] : null;
    });
  }
  function fetchDepartures(globalId, types, offsetMin, tries) {
    return getJSON(API + "/departures", { globalId: globalId, limit: DEP_LIMIT, transportTypes: types || "", offsetInMinutes: offsetMin }, 8000, tries);
  }
  // ---------- Weiterlesen: die Liste Fenster an Fenster verlängern (wie run() in transform.py) ----------
  // Die MVG liefert je Abruf höchstens 30 Abfahrten: am Vogelweideplatz werktags eine Stunde, abends und nachts
  // zwei bis fünf. Deshalb lückenlos weiterlesen – das nächste Fenster beginnt, wo das vorige endet: tagsüber bis
  // COVER_MS (genug Folgezeiten je Richtung, „letzte Fahrt“, stabile Gabelungen), abends und nachts bis 7 Uhr
  // früh – dann stehen auch Linien da, die heute enden (149 „morgen 05:56“) oder erst später fahren (Nachtbus
  // N74 „erst 01:41“). Alles Gelesene zählt, je Linie und Richtung. Fällt ein Fenster aus, ist Schluss: lieber
  // keine Karte als eine falsche erste Fahrt.
  var hmF = new Intl.DateTimeFormat("de-DE", { timeZone: "Europe/Berlin", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  function localHM(ms) { return hmF.format(new Date(ms)).split(":").map(Number); }   // [Stunde, Minute] in München
  function aheadTarget(nowMs) {   // bis wohin die Liste reichen soll
    var target = nowMs + COVER_MS, hm = localHM(nowMs);
    if (hm[0] >= AHEAD_FROM_H || hm[0] < AHEAD_UNTIL_H) {
      var morning = nowMs - nowMs % 60000 + (((7 - hm[0] + 24) % 24) * 60 - hm[1]) * 60000;   // 7 Uhr früh
      morning += (7 - localHM(morning)[0]) * 3600000;                                           // Nacht der Zeitumstellung
      target = Math.max(target, morning);
    }
    return target;
  }
  // Schlüssel einer Fahrt zum Entdoppeln (dep_key im Plugin) – an der Naht steht dieselbe Fahrt in beiden Fenstern: die
  // tripId – oder, solange die MVG keine vergeben hat, Ziel, Linie, Planzeit und Richtung (eine Ringlinie fährt zur selben
  // Minute in beide Richtungen). Die tripId vergibt die MVG erst rund 20 Min. vor der Abfahrt: dieselbe Fahrt kann einmal
  // mit, einmal ohne stehen – deshalb zusätzlich immer ohne tripId vergleichen (plain_key im Plugin).
  function plainKey(d) { return JSON.stringify([d.destination, d.label, d.plannedDepartureTime, direction(d)]); }
  function depKey(d) { return d.tripId ? JSON.stringify([d.tripId, d.label, d.plannedDepartureTime]) : plainKey(d); }

  // Eine Kette weiterer Fenster, Schritt für Schritt – die Abrufe macht der Aufrufer (readAhead; in den Tests
  // ohne Netz). cached: das zuletzt Gemerkte dieser Haltestelle {at, step, from, deps, reach, done, hops, old} oder nichts;
  // first: die frische Liste {deps, horizonMs} (mergeDepartures); targetMs: bis wohin (aheadTarget).
  // Gemerkt: at = Beginn der Kette (von vorn gelesen), step = Beginn der laufenden 10 Minuten mit höchstens AHEAD_HOPS
  // Abrufen (= at, außer die Kette wurde fortgesetzt), hops = Abrufe darin, done = fertig (Ziel erreicht oder nichts Weiteres).
  //   next()   -> offsetInMinutes des nächsten Abrufs – oder null: nichts (mehr) zu lesen
  //   take(r)  -> Antwort einarbeiten (keine Liste: Abruf ausgefallen); true = weiterlesen
  //   failed() -> ist ein Abruf ausgefallen?
  //   result() -> {deps, horizonMs, cache}: die Liste samt weiteren Fenstern, wie weit sie lückenlos reicht,
  //               und – wenn sich etwas geändert hat – der neue Stand zum Merken
  // Die Seite lädt alle 30 s neu (das Plugin alle 5 Min.), deshalb zwei Unterschiede zum Plugin:
  // – AHEAD_HOPS gilt je Kette, nicht je Lauf: Gemerktes ist 10 Min. frisch, also höchstens vier weitere Abrufe
  //   in 10 Min. – auch an großen Knoten, wo vier Fenster nicht bis COVER_MS reichen. Das Plugin liest dort gar
  //   nicht weiter (es zeigt die Abfahrtstafel); die Webseite zeigt auch dort Karten und hat sonst nur die
  //   nächsten Minuten (Hauptbahnhof, So 13. 12. mittags: 30 Abfahrten = 20 Min., mit vier Fenstern mehr 90 Min.).
  // – Gemerkt wird auch die frische Liste von damals („from“ = ihr Anfang, nicht ihr Ende). Rutscht das
  //   Listenende einmal zurück (eine Fahrt taucht wieder auf), schließt das Gemerkte trotzdem lückenlos an –
  //   das Plugin liest dann neu, hier wären das bis zu vier Abrufe alle 30 s.
  // – „Nichts Weiteres“ (leere Antwort, kein Fortschritt) gleich am Anfang einer neuen Kette zählt wie ein Ausfall,
  //   solange das Gemerkte noch brauchbar ist (bis 30 Min.): Sonst verdrängte eine einzelne leere Antwort das
  //   Gemerkte und sperrte das Weiterlesen für 10 Min. (das Plugin merkt sich in dem Fall nichts).
  // Wie im Plugin: Wird die Kette nach 10 Min. neu gelesen und reicht sie (noch) nicht so weit wie die alte – ein
  // Fenster fiel aus –, bleibt das Ende der alten (höchstens 30 Min. alt, „old“) stehen, bis die neue so weit reicht.
  // Wie im Plugin (S6): Kam die Kette in ihren 10 Minuten nicht bis zum Ziel (AHEAD_HOPS reichen abends um 18 Uhr nur bis
  // 3–6 Uhr früh; langsame MVG), wird sie danach nicht von vorn gelesen, sondern hinten fortgesetzt – mit neuen AHEAD_HOPS
  // Abrufen für die nächsten 10 Minuten; nach 30 Min. (ab ihrem Beginn) doch von vorn. Anders als im Plugin zählt für das
  // Alter des alten Endes, wann es zuletzt weitergelesen wurde (step): Die Seite zeigt das Gemerkte, bevor sie weiterliest –
  // sonst fehlten beim Fortsetzen ein, zwei Sekunden lang die ruhenden Karten (149 „morgen 05:56“).
  function aheadChain(cached, first, nowMs, targetMs) {
    var horizon = first.horizonMs;
    var usable = !!cached && cached.from <= horizon;              // schließt lückenlos an die neue Liste an
    var step = usable ? cached.step || cached.at : 0;
    var keep = usable && nowMs - cached.at < AHEAD_STALE_MS;      // Gemerktes notfalls noch brauchbar
    var fresh = keep && nowMs - step < AHEAD_FRESH_MS;            // höchstens alle 10 Min. AHEAD_HOPS Abrufe
    var cont = !fresh && keep && !cached.done && cached.reach > horizon;   // nicht fertig: hinten fortsetzen
    var go = fresh || cont;                                       // das Gemerkte gilt weiter (sonst von vorn)
    var ahead = go ? cached.deps.slice() : [], reach = go ? cached.reach : horizon;
    var done = go ? cached.done : false, hops = fresh ? cached.hops : 0, grown = false, stopped = false, failed = false;
    var old = go ? cached.old : (usable ? { at: step, deps: cached.deps, reach: cached.reach } : null);   // Ende der vorigen Kette
    if (old && nowMs - old.at >= AHEAD_STALE_MS) { old = null; }
    return {
      next: function () {
        if (stopped || done || reach >= targetMs || hops >= AHEAD_HOPS) { return null; }
        return Math.max(0, Math.floor((reach - nowMs) / 60000));
      },
      take: function (r) {
        var list = arr(r).filter(function (d) { return d && typeof d === "object"; });
        var edge = robustHorizon(list.map(depTime));
        if (edge === null || edge <= reach) {
          // die MVG hat nichts Weiteres (anders als ein ausgefallener Abruf) – am Anfang einer neuen Kette mit
          // brauchbarem Gemerkten: wie ein Ausfall (nächster Versuch nach AHEAD_RETRY_MS)
          done = Array.isArray(r) && (go || grown || !keep);
          failed = !done;
          stopped = true;
          return false;
        }
        ahead = ahead.concat(list); reach = edge; grown = true; hops++;
        return true;
      },
      failed: function () { return failed; },
      result: function () {
        var entry = null, use = ahead, to = reach, tail = old;
        if (grown || (done && !go)) {   // reichte es nicht bis zum Ziel, liest das nächste Laden dort weiter (nicht done)
          entry = { at: go ? cached.at : nowMs, from: go ? cached.from : nowMs, step: fresh ? step : nowMs,
                    deps: go ? ahead : first.deps.concat(ahead), reach: reach, done: done || reach >= targetMs, hops: hops };
          // altes Ende merken, solange die neue Kette nicht fertig ist (wie im Plugin)
          if (old && !(done || reach >= targetMs) && old.reach > reach) { entry.old = { at: old.at, deps: old.deps, reach: old.reach }; }
        }
        if (!grown) {
          if (go) {
            cached.done = cached.done || done;
            if (cont && done) { cached.step = nowMs; }   // fortgesetzt, die MVG hat nichts Weiteres: 10 Min. Ruhe
          } else if (keep) { use = cached.deps; to = cached.reach; tail = null; }   // MVG gerade nicht erreichbar: das zuletzt Gelesene
        }
        // Ende der alten Kette hinter dem neu Gelesenen – auch schon vor dem Neulesen (!keep), sonst wird die Liste an
        // großen Knoten abends alle 30 Min. kurz kürzer
        if (!(tail && tail.reach > to && (grown || go || !keep))) { tail = null; }
        // Gemerkte Fenster können bis zu 10 (notfalls 30) Minuten alt sein: Im Bereich der frischen Liste gilt nur
        // diese; frisch Gelesenes schließt an der Naht an (dieselbe Fahrt steht in beiden Fenstern – einmal nehmen).
        var floor = grown && !go ? nowMs : horizon;
        var deps = first.deps.slice(), seen = new Set(), plain = new Set();
        deps.forEach(function (d) { seen.add(depKey(d)); plain.add(plainKey(d)); });
        function add(d) {
          var t = depTime(d);
          if (t === null || t < floor) { return; }
          var k = depKey(d), p = plainKey(d);
          if (seen.has(k) || plain.has(p)) { return; }
          seen.add(k); plain.add(p);
          deps.push(d);
        }
        use.forEach(add);
        if (tail) { tail.deps.forEach(function (d) { if (d && typeof d === "object" && (depTime(d) || 0) > to) { add(d); } }); }
        var end = tail ? tail.reach : to;
        return { deps: deps, horizonMs: use.length || tail ? Math.max(horizon, end) : horizon, cache: entry };   // so weit lückenlos bekannt
      }
    };
  }
  // je Haltestelle (globalId): das Gemerkte / die Kette, die gerade liest (Promise) / wann zuletzt ein Fenster ausfiel und
  // wie oft nacheinander
  var AHEAD = new Map(), aheadBusy = new Map(), aheadFailed = new Map();
  // Die frische Liste einer Haltestelle um die weiteren Fenster ergänzen. Ergebnis: {known, more} –
  // known = {deps, horizonMs} mit dem, was schon gemerkt ist (sofort anzeigen); more = Promise auf dasselbe
  // mit den neu gelesenen Fenstern, oder null, wenn nichts zu lesen ist (Gemerktes frisch und vollständig, oder
  // gerade erst ist ein Fenster ausgefallen: dann frühestens nach 2 Min. wieder, nach jedem weiteren Fehlschlag doppelt
  // so lange – 2, 4, 8, höchstens 10 Min.). Liest schon eine Kette dieser Haltestelle (Haltestelle gewechselt und gleich
  // zurück, die Seite lud währenddessen neu): kein zweiter Abruf – more hängt deren Ergebnis an diese Liste, sobald es da ist.
  // fetchWindow(offsetMin) -> Promise: nur für Tests; sonst fetchDepartures (mit AHEAD_TRIES Versuchen).
  function readAhead(globalId, first, nowMs, fetchWindow) {
    if (!first.horizonMs) { return { known: { deps: first.deps, horizonMs: first.horizonMs }, more: null }; }
    var target = aheadTarget(nowMs), chain = aheadChain(AHEAD.get(globalId), first, nowMs, target);
    function out() {
      var r = chain.result();
      if (r.cache) {
        if (AHEAD.size > 10 && !AHEAD.has(globalId)) { AHEAD.clear(); }
        AHEAD.set(globalId, r.cache);
      }
      return { deps: r.deps, horizonMs: r.horizonMs };
    }
    var known = out(), f = aheadFailed.get(globalId), running = aheadBusy.get(globalId);
    if (running) {
      var again = function () { chain = aheadChain(AHEAD.get(globalId), first, nowMs, target); return out(); };
      return { known: known, more: running.then(again, again) };
    }
    var wait = f ? Math.min(AHEAD_RETRY_MS * Math.pow(2, f.n - 1), AHEAD_RETRY_MAX_MS) : 0;
    if (chain.next() === null || (f && nowMs - f.at < wait)) {
      return { known: known, more: null };
    }
    function hop() {
      var off = chain.next();
      if (off === null) { return Promise.resolve(); }
      return (fetchWindow ? fetchWindow(off) : fetchDepartures(globalId, "", off, AHEAD_TRIES))
        .then(function (r) { return chain.take(r) ? hop() : null; }, function () { chain.take(null); });
    }
    function finish() {
      aheadBusy.delete(globalId);
      if (chain.failed()) {
        var p = aheadFailed.get(globalId);
        aheadFailed.set(globalId, { at: nowMs, n: p ? Math.min(p.n + 1, 9) : 1 });
      } else {
        aheadFailed.delete(globalId);
      }
      return out();
    }
    var more = hop().then(finish, finish);
    aheadBusy.set(globalId, more);
    return { known: known, more: more };
  }
  function fetchMessages() { return getJSON(API + "/messages", null, 12000, 2); }   // ~370 KB: höchstens 2 Versuche
  function fetchWeather(lat, lon) {
    return getJSON(WEATHER_API, { latitude: lat, longitude: lon, timezone: "Europe/Berlin",
                                  current: "temperature_2m,weather_code,is_day", minutely_15: "precipitation",
                                  forecast_minutely_15: 10, hourly: "temperature_2m", forecast_hours: 12, timeformat: "unixtime" });
  }
  // Radar am Ort (5 × 5 km), ab dem laufenden 5-Minuten-Bild für gut zwei Stunden; „plain“ ist klein genug
  function fetchRadar(lat, lon, nowMs) {
    var first = nowMs - nowMs % FRAME_MS, iso = function (ms) { return new Date(ms).toISOString().slice(0, 19) + "Z"; };
    return getJSON(RADAR_API, { lat: (+lat).toFixed(5), lon: (+lon).toFixed(5), distance: 2000, format: "plain",
                                date: iso(first), last_date: iso(first + 125 * 60000) });
  }
  // Ende einer Abfahrtsliste ohne Ausreißer am Ende (wie robust_horizon in transform.py): Am Karlsplatz kamen
  // 79 Abfahrten bis 17:55 und eine um 00:01 – mit 00:01 als Ende stünde „letzte Fahrt“ an Linien, die um 18 Uhr
  // fahren, und weitergelesen würde erst ab 00:01. Seit die MVG nur noch 30 Abfahrten liefert, hängen an Knoten
  // oft zwei bis neun Fahrten von Mitternacht am Ende (Rotkreuzplatz: … 09:25, 00:00, 00:00; Max-Weber-Platz: 20 bis
  // 09:52, dann 7 ab 00:12). Abgeschnitten wird deshalb ein Block in der hinteren Hälfte hinter einer großen Lücke.
  // Echte Lücken weiter vorn (Tram nachts 01:26 → 04:30) bleiben; liegt eine echte Nachtlücke hinten, kostet das nur
  // ein Fenster mehr beim Weiterlesen.
  function robustHorizon(times) {
    var ts = times.filter(function (x) { return typeof x === "number"; }).sort(function (a, b) { return a - b; });
    if (ts.length < 3) { return ts.length ? ts[ts.length - 1] : null; }
    var gaps = ts.slice(1).map(function (t, i) { return t - ts[i]; }).sort(function (a, b) { return a - b; });
    var limit = Math.max(30 * 60000, 4 * gaps[Math.floor(gaps.length / 2)]);
    for (var i = Math.max(ts.length - Math.max(1, Math.floor(ts.length / 2)), 2); i < ts.length; i++) {
      if (ts[i] - ts[i - 1] > limit) { return ts[i - 1]; }
    }
    return ts[ts.length - 1];
  }
  // mehrere Haltestellen zusammenführen: eine Fahrt nur einmal, innerhalb einer Haltestelle nie aussortieren
  function mergeDepartures(results) {
    var deps = [], seen = new Set(), horizons = [];
    results.forEach(function (r) {
      if (!Array.isArray(r)) { return; }
      var mine = [];
      r.forEach(function (d) {
        if (!d || typeof d !== "object") { return; }
        var k = depKey(d);
        if (seen.has(k)) { return; }
        mine.push(k);
        deps.push(d);
      });
      mine.forEach(function (k) { seen.add(k); });
      var ts = r.map(function (d) { return d && depTime(d); }).filter(function (x) { return typeof x === "number"; });
      if (ts.length) { horizons.push(robustHorizon(ts)); }
    });
    return { deps: deps, horizonMs: horizons.length ? Math.min.apply(null, horizons) : null };
  }

  root.Abfahrt = {
    API: API, buildCards: buildCards, isLeft: isLeft, parseTerms: parseTerms, buildAlerts: buildAlerts,
    attachHints: attachHints, attachRestHints: attachRestHints, buildWeather: buildWeather, sameDest: sameDest, direction: direction,
    shortLabel: shortLabel, stripDirection: stripDirection, resolveStation: resolveStation,
    searchStations: searchStations, exactStation: exactStation, fetchDepartures: fetchDepartures, fetchNearby: fetchNearby, locate: locate,
    readAhead: readAhead, aheadChain: aheadChain, aheadTarget: aheadTarget, COVER_MS: COVER_MS, AHEAD_HOPS: AHEAD_HOPS,
    serviceDay: serviceDay,
    directionSides: directionSides, packRows: packRows, angleToCenter: angleToCenter, headingGap: headingGap, distKm: distKm, fetchMessages: fetchMessages,
    fetchWeather: fetchWeather, mergeDepartures: mergeDepartures, depTime: depTime, minutesUntil: minutesUntil, robustHorizon: robustHorizon,
    fetchRadar: fetchRadar, inRadarRange: inRadarRange, radarSeries: radarSeries, modelSeries: modelSeries, rainHint: rainHint
  };
})(window);
