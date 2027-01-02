/**
 * CarLog beta 0.9.86 — Google Apps Script バックエンド
 *
 * スプレッドシート構成:
 *   1枚目「記録」…経費レコード
 *   「車両」「点検間隔」「費目」「ゴミ箱」
 *
 * 安全対策:
 *  - 全セルをテキストとして保存（数式インジェクション防止: 先頭 ' と書式 @）
 *  - LockService で同時書き込みを排他（一括トランザクション sync_all 対応）
 *  - 点検間隔は「車両ID + 項目ID」の複合キーで車両ごとに確実に分離・重複自動整理
 *  - 安定ID（空IDの手入力行にも内容ベースのID）
 *  - 削除はゴミ箱へ退避（90日保持）
 *  - doGet は getDisplayValues() を使用
 *
 * カレンダー通知（車検・月数が決まっている点検項目の期限）:
 *  - 専用カレンダー「CarLog」に終日予定を作り、約1か月前・1週間前・前日の朝9時に通知します。
 *  - 初回だけ、エディタで authorizeCalendar を実行してカレンダーの承認をしてください。
 */

var TRASH_RETENTION_DAYS = 90;

var RECORD_HEADERS = [
  'ID','車両','日付','カテゴリ','サブカテゴリ','金額','走行距離','メモ',
  '給油L','単価','満タン','重量税','自賠責','印紙代','整備費','端末ID','更新日時','カテゴリID','油種',
  '車両ID','点検項目ID'
];
var VEHICLE_HEADERS = [
  'ID','名前','排気量cc','燃料','初度登録','車両重量kg','軽自動車','エコカー',
  '現在距離','次回車検','自賠責月数','更新日時',
  '新車','初回車検','車検期限','車検予約済','車検予約日','前回油種'
];
var INTERVAL_HEADERS = ['ID','車両ID','名称','カテゴリ','サブカテゴリ','間隔km','間隔月','更新日時','削除','前回日付','前回km'];
var CATEGORY_HEADERS = ['ID','名前','アイコン','色','サブカテゴリ','点検km','点検月','削除','更新日時','スタイル','サイズ'];
var BUILTIN_INTERVAL_IDS = {
  engine_oil: 1, oil_filter: 1, mission_oil: 1, diff_oil: 1,
  spark_plug: 1, air_filter: 1, brake_fluid: 1, coolant: 1
};

function getSs_() {
  return SpreadsheetApp.getActiveSpreadsheet();
}

function ensureHeaders_(sh, headers) {
  var lastCol = Math.max(sh.getLastColumn(), 1);
  var cur = sh.getRange(1, 1, 1, Math.max(lastCol, headers.length)).getDisplayValues()[0];
  var need = false;
  for (var i = 0; i < headers.length; i++) {
    if (String(cur[i] || '').trim() !== headers[i]) { need = true; break; }
  }
  if (need) {
    sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    sh.getRange(1, 1, sh.getMaxRows(), headers.length).setNumberFormat('@');
  }
  return sh;
}

function getOrCreateSheet_(name, headers) {
  var ss = getSs_();
  var sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  if (sh.getLastRow() === 0) {
    sh.appendRow(headers);
    sh.getRange(1, 1, 1, headers.length).setFontWeight('bold');
    sh.getRange(1, 1, sh.getMaxRows(), headers.length).setNumberFormat('@');
  }
  return ensureHeaders_(sh, headers);
}

function getRecordSheet_() {
  var ss = getSs_();
  var sh = ss.getSheetByName('記録');
  if (!sh) {
    sh = ss.getSheets()[0];
    if (sh.getLastRow() === 0 && (sh.getName() === 'シート1' || sh.getName() === 'Sheet1')) {
      sh.setName('記録');
    } else if (sh.getName() !== '記録') {
      sh = ss.insertSheet('記録', 0);
    }
  }
  if (sh.getLastRow() === 0) {
    sh.appendRow(RECORD_HEADERS);
    sh.getRange(1, 1, 1, RECORD_HEADERS.length).setFontWeight('bold');
    sh.getRange(1, 1, sh.getMaxRows(), RECORD_HEADERS.length).setNumberFormat('@');
  }
  return ensureHeaders_(sh, RECORD_HEADERS);
}

function getVehicleSheet_() { return getOrCreateSheet_('車両', VEHICLE_HEADERS); }
function getIntervalSheet_() { return getOrCreateSheet_('点検間隔', INTERVAL_HEADERS); }
function getCategorySheet_() { return getOrCreateSheet_('費目', CATEGORY_HEADERS); }

function getTrashSheet_() {
  var ss = getSs_();
  var headers = RECORD_HEADERS.concat(['削除日時']);
  var trash = ss.getSheetByName('ゴミ箱');
  if (!trash) {
    trash = ss.insertSheet('ゴミ箱');
    trash.appendRow(headers);
    trash.getRange(1, 1, trash.getMaxRows(), headers.length).setNumberFormat('@');
  }
  return ensureHeaders_(trash, headers);
}

function txt_(v) {
  if (v === null || v === undefined) return '';
  var s = String(v);
  if (s === '') return '';
  if (s.charAt(0) === "'") return s;
  if (/^[=+\-@]/.test(s) || (s.trim() !== '' && !isNaN(Number(s)))) return "'" + s;
  return s;
}

function clean_(v) {
  return String(v === null || v === undefined ? '' : v).trim().replace(/^'/, '');
}

function flag_(v) {
  var s = clean_(v);
  return s === '1' || s === 'true' || s === 'TRUE';
}

function numOrNull_(v) {
  var x = parseFloat(clean_(v));
  return isNaN(x) ? null : x;
}

function parseTime_(v, fallback) {
  if (!v) return (fallback !== undefined ? fallback : 0);
  var t = new Date(v).getTime();
  return isNaN(t) ? (fallback !== undefined ? fallback : 0) : t;
}

function rowKey_(row) {
  var raw = clean_(row[0]);
  if (raw) return raw;
  return 'manual_' + clean_(row[2]) + '_' + clean_(row[1]) + '_' + clean_(row[3]) + '_' + clean_(row[5]) + '_' + clean_(row[6]);
}

function intervalRowKey_(row) {
  var id = clean_(row[0]);
  if (!id) return '';
  return clean_(row[1]) + '::' + id;
}

function intervalObjKey_(it) {
  var id = clean_(it && it.id);
  if (!id) return '';
  return clean_(it && it.vehicleId) + '::' + id;
}

function buildRecordRow_(entry) {
  var safeUpdated = entry.updatedAt;
  if (!safeUpdated || isNaN(new Date(safeUpdated).getTime())) {
    safeUpdated = new Date().toISOString();
  }
  return [
    String(clean_(entry.id)),
    txt_(entry.vehicle || entry.vehicleName || ''),
    txt_(entry.date || ''),
    txt_(entry.category || ''),
    txt_(entry.subcategory || ''),
    txt_(entry.amount),
    txt_(entry.odometer),
    txt_(entry.memo || ''),
    txt_(entry.liters),
    txt_(entry.unitPrice),
    txt_(entry.isFullTank === true || entry.isFullTank === '1' || entry.isFullTank === 'true' ? '1' : ''),
    txt_(entry.weightTax),
    txt_(entry.liability),
    txt_(entry.stampFee),
    txt_(entry.serviceFee),
    String(entry.deviceId || ''),
    String(safeUpdated),
    txt_(entry.categoryId || ''),
    txt_(entry.fuelGrade || ''),
    txt_(entry.vehicleId || ''),
    txt_(entry.maintenanceItemId || '')
  ];
}

function rowToEntry_(row) {
  var out = {
    id: rowKey_(row),
    vehicle: clean_(row[1]),
    date: clean_(row[2]),
    category: clean_(row[3]),
    subcategory: clean_(row[4]),
    amount: numOrNull_(row[5]),
    odometer: numOrNull_(row[6]),
    memo: clean_(row[7]) || '',
    liters: numOrNull_(row[8]),
    unitPrice: numOrNull_(row[9]),
    isFullTank: flag_(row[10]),
    weightTax: numOrNull_(row[11]),
    liability: numOrNull_(row[12]),
    stampFee: numOrNull_(row[13]),
    serviceFee: numOrNull_(row[14]),
    deviceId: clean_(row[15]) || null,
    updatedAt: clean_(row[16]) || '',
    categoryId: clean_(row[17]) || '',
    fuelGrade: clean_(row[18]) || ''
  };
  var vid = clean_(row[19]);
  var mid = clean_(row[20]);
  if (vid) out.vehicleId = vid;
  if (mid) out.maintenanceItemId = mid;
  return out;
}

function buildVehicleRow_(v) {
  var due = v.shakenDueDate || v.nextShakenDate || '';
  return [
    String(clean_(v.id)),
    txt_(v.name || ''),
    txt_(v.displacementCc),
    txt_(v.fuelType || 'gasoline'),
    txt_(v.registeredYm || ''),
    txt_(v.weightKg),
    txt_(v.isKei ? '1' : ''),
    txt_(v.isEco ? '1' : ''),
    txt_(v.currentOdometer),
    txt_(v.nextShakenDate || due),
    txt_(v.jibaisekiMonths || 24),
    String(v.updatedAt || new Date().toISOString()),
    txt_(v.isNewCar ? '1' : '0'),
    txt_(v.firstShakenDate || ''),
    txt_(due),
    txt_(v.shakenReserved ? '1' : '0'),
    txt_(v.shakenReservedDate || ''),
    txt_(v.lastFuelGrade || '')
  ];
}

function rowToVehicle_(row) {
  var nextShaken = clean_(row[9]) || '';
  var hasExt = clean_(row[12]) !== '' || clean_(row[13]) !== '' || clean_(row[14]) !== '' ||
               clean_(row[15]) !== '' || clean_(row[16]) !== '' || clean_(row[17]) !== '';
  var due = clean_(row[14]) || nextShaken;
  var out = {
    id: clean_(row[0]),
    name: clean_(row[1]),
    displacementCc: numOrNull_(row[2]),
    fuelType: clean_(row[3]) || 'gasoline',
    registeredYm: clean_(row[4]),
    weightKg: numOrNull_(row[5]),
    isKei: flag_(row[6]),
    isEco: flag_(row[7]),
    currentOdometer: numOrNull_(row[8]),
    nextShakenDate: nextShaken || due,
    jibaisekiMonths: numOrNull_(row[10]) || 24,
    updatedAt: clean_(row[11]) || ''
  };
  if (hasExt) {
    var resDate = clean_(row[16]) || '';
    out.isNewCar = flag_(row[12]);
    out.firstShakenDate = clean_(row[13]) || '';
    out.shakenDueDate = due;
    out.shakenReserved = flag_(row[15]) || !!resDate;
    out.shakenReservedDate = resDate;
    out.lastFuelGrade = clean_(row[17]) || '';
  }
  return out;
}

function buildIntervalRow_(it) {
  return [
    String(clean_(it.id)),
    txt_(clean_(it.vehicleId)),
    txt_(it.label || ''),
    txt_(it.category || ''),
    txt_(it.subcategory || ''),
    txt_(it.km),
    txt_(it.months),
    String(it.updatedAt || new Date().toISOString()),
    txt_(it.deleted ? '1' : ''),
    txt_(it.lastReplacedDate || ''),
    txt_(it.lastReplacedOdo)
  ];
}

function rowToInterval_(row) {
  var id = clean_(row[0]);
  return {
    id: id,
    vehicleId: clean_(row[1]) || '',
    label: clean_(row[2]),
    category: clean_(row[3]),
    subcategory: clean_(row[4]),
    km: numOrNull_(row[5]),
    months: numOrNull_(row[6]),
    updatedAt: clean_(row[7]) || '',
    deleted: flag_(row[8]),
    lastReplacedDate: clean_(row[9]) || '',
    lastReplacedOdo: numOrNull_(row[10]),
    custom: !!(id && !BUILTIN_INTERVAL_IDS[id])
  };
}

function splitStyle_(s) {
  s = String(s == null ? '' : s).trim();
  var base = s, op = null;
  var m = s.match(/^(.*?)[:：](\d{1,3})$/);
  if (m) { base = m[1].trim(); op = parseInt(m[2], 10); }
  if (op != null && (isNaN(op) || op < 10 || op > 100)) op = null;
  var style = '';
  if (base === 'fill' || base === '塗り') style = 'fill';
  else if (base === 'line' || base === '線') style = 'line';
  return { style: style, opacity: op };
}

function styleText_(s, opacity) {
  var st = splitStyle_(s);
  var label = st.style === 'fill' ? '塗り' : (st.style === 'line' ? '線' : '');
  var op = opacity != null && opacity !== '' ? parseInt(opacity, 10) : st.opacity;
  if (label && op != null && !isNaN(op)) {
    if (op < 10) op = 10;
    if (op > 100) op = 100;
    return label + ':' + op;
  }
  return label;
}

function buildCategoryRow_(c) {
  var subs = Array.isArray(c.subs) ? c.subs.join('|') : (c.subs || '');
  return [
    String(clean_(c.id)),
    txt_(c.name || ''),
    txt_(c.icon || 'star'),
    txt_(c.color || ''),
    txt_(subs),
    txt_(c.alertKm),
    txt_(c.alertMonths),
    txt_(c.deleted ? '1' : ''),
    String(c.updatedAt || new Date().toISOString()),
    txt_(styleText_(c.style, c.opacity)),
    txt_(c.size || '')
  ];
}

function rowToCategory_(row) {
  var subs = clean_(row[4]);
  var st = splitStyle_(row[9]);
  return {
    id: clean_(row[0]),
    name: clean_(row[1]),
    icon: clean_(row[2]) || 'star',
    color: clean_(row[3]) || '',
    subs: subs ? subs.split('|').filter(function (x) { return x; }) : [],
    alertKm: numOrNull_(row[5]),
    alertMonths: numOrNull_(row[6]),
    deleted: flag_(row[7]),
    updatedAt: clean_(row[8]) || '',
    style: st.style,
    opacity: st.opacity,
    size: clean_(row[10]) || ''
  };
}

function dedupeIncoming_(incoming, idOf) {
  var byKey = {}, order = [], noKey = [];
  (incoming || []).forEach(function (en) {
    if (!en) return;
    var k = idOf(en);
    if (!k) { noKey.push(en); return; }
    if (byKey[k] === undefined) {
      byKey[k] = en;
      order.push(k);
    } else if (parseTime_(en.updatedAt, 0) >= parseTime_(byKey[k].updatedAt, 0)) {
      byKey[k] = en;
    }
  });
  return order.map(function (k) { return byKey[k]; }).concat(noKey);
}

function upsertById_(sheet, colCount, incoming, buildRow, getIdFromDisplayRow, idOf, updatedIdx) {
  var list = dedupeIncoming_(incoming, idOf);
  var lastRow = sheet.getLastRow();
  var toAppend = [];
  var updated = 0, skipped = 0;
  var uidx = (updatedIdx == null) ? (colCount - 1) : updatedIdx;
  var dupRowsToDelete = [];

  if (lastRow > 1) {
    var allValues = sheet.getRange(2, 1, lastRow - 1, colCount).getValues();
    var allDisplay = sheet.getRange(2, 1, lastRow - 1, colCount).getDisplayValues();
    var idMap = {};
    for (var i = 0; i < allDisplay.length; i++) {
      var idStr = getIdFromDisplayRow(allDisplay[i]);
      if (!idStr) continue;
      if (idMap[idStr] === undefined) {
        idMap[idStr] = i;
      } else {
        var prevIdx = idMap[idStr];
        var prevT = parseTime_(clean_(allDisplay[prevIdx][uidx]), 0);
        var curT = parseTime_(clean_(allDisplay[i][uidx]), 0);
        if (curT >= prevT) {
          dupRowsToDelete.push(prevIdx + 2);
          idMap[idStr] = i;
        } else {
          dupRowsToDelete.push(i + 2);
        }
      }
    }
    var changed = {};
    list.forEach(function (en) {
      var row = buildRow(en);
      var entryId = idOf(en);
      if (entryId && idMap[entryId] !== undefined) {
        var rowIdx = idMap[entryId];
        var existingUpdate = parseTime_(clean_(allDisplay[rowIdx][uidx]), 0);
        var incomingUpdate = parseTime_(en.updatedAt, 0);
        if (incomingUpdate >= existingUpdate || existingUpdate === 0) {
          allValues[rowIdx] = row;
          allDisplay[rowIdx] = row.map(clean_);
          changed[rowIdx] = true;
          updated++;
        } else {
          skipped++;
        }
      } else {
        toAppend.push(row);
      }
    });
    var keys = Object.keys(changed);
    if (keys.length > 0 && keys.length <= 40) {
      keys.forEach(function (k) {
        var ri = Number(k);
        sheet.getRange(ri + 2, 1, 1, colCount).setValues([allValues[ri]]);
      });
    } else if (keys.length > 0) {
      sheet.getRange(2, 1, allValues.length, colCount).setValues(allValues);
    }
    if (dupRowsToDelete.length > 0) {
      dupRowsToDelete.sort(function (a, b) { return b - a; });
      for (var d = 0; d < dupRowsToDelete.length; d++) {
        sheet.deleteRow(dupRowsToDelete[d]);
      }
    }
  } else {
    list.forEach(function (en) { toAppend.push(buildRow(en)); });
  }
  if (toAppend.length > 0) {
    var start = sheet.getLastRow() + 1;
    sheet.getRange(start, 1, toAppend.length, colCount).setValues(toAppend);
  }
  return { updated: updated, appended: toAppend.length, skipped: skipped };
}

function purgeOldTrash_(days) {
  try {
    var trash = getSs_().getSheetByName('ゴミ箱');
    if (!trash) return;
    var lastRow = trash.getLastRow();
    if (lastRow <= 1) return;
    var limitMs = (days || 90) * 24 * 60 * 60 * 1000;
    var now = Date.now();
    var col = RECORD_HEADERS.length + 1;
    var values = trash.getRange(2, col, lastRow - 1, 1).getValues();
    for (var i = values.length - 1; i >= 0; i--) {
      var t = new Date(values[i][0]).getTime();
      if (!isNaN(t) && (now - t) > limitMs) trash.deleteRow(i + 2);
    }
  } catch (err) {}
}

// ---------- カレンダー通知 ----------
var CAL_NAME = 'CarLog';
var CAL_REMINDERS = [28 * 1440 - 540, 7 * 1440 - 540, 1 * 1440 - 540];

function authorizeCalendar() {
  var cal = getCarlogCalendar_();
  Logger.log('OK: ' + cal.getName());
}

function getCarlogCalendar_() {
  var found = CalendarApp.getCalendarsByName(CAL_NAME);
  for (var i = 0; i < found.length; i++) {
    if (found[i].isOwnedByMe()) return found[i];
  }
  return CalendarApp.createCalendar(CAL_NAME);
}

function getCalEvent_(cal, id) {
  if (!id) return null;
  try { return cal.getEventById(id) || null; } catch (err) { return null; }
}

function callCalRetry_(fn) {
  for (var a = 0; a < 2; a++) {
    try { return fn(); } catch (err) {
      if (a === 0 && /too many times|rate|limit/i.test(String(err))) {
        if (typeof Utilities !== 'undefined' && Utilities.sleep) Utilities.sleep(1500);
        continue;
      }
      throw err;
    }
  }
}

function isCalNotFoundErr_(err) {
  return /exist|deleted|not found|存在しない|削除されて/i.test(String(err));
}

function deleteCalEvent_(ev) {
  if (!ev) return false;
  try {
    callCalRetry_(function () { ev.deleteEvent(); });
    return true;
  } catch (err) {
    if (isCalNotFoundErr_(err)) return false;
    throw err;
  }
}

function findActiveCalEvent_(cal, rec, dayCache) {
  if (!rec || !rec.id) return null;
  var dm = String(rec.date || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dm && typeof cal.getEvents === 'function') {
    var cacheKey = rec.date;
    var list = dayCache[cacheKey];
    if (!list) {
      var y = Number(dm[1]), mo = Number(dm[2]) - 1, d = Number(dm[3]);
      try {
        list = callCalRetry_(function () {
          return cal.getEvents(new Date(y, mo, d - 1), new Date(y, mo, d + 2));
        }) || [];
      } catch (err) {
        list = [];
      }
      dayCache[cacheKey] = list;
    }
    for (var i = 0; i < list.length; i++) {
      try {
        if (list[i] && list[i].getId() === rec.id) return list[i];
      } catch (err2) {}
    }
    return null;
  }
  return null;
}

function syncCalendar_(events, force) {
  var cal = getCarlogCalendar_();
  var props = PropertiesService.getScriptProperties();
  var res = { created: 0, updated: 0, removed: 0, unchanged: 0 };
  var mutated = 0;
  var dayCache = {};
  events.forEach(function (ev) {
    if (!ev || !ev.key) return;
    var pkey = 'cal:' + String(ev.key).slice(0, 80);
    var raw = props.getProperty(pkey);
    var rec = null;
    try { rec = raw ? JSON.parse(raw) : null; } catch (err) { rec = null; }
    var active = rec ? findActiveCalEvent_(cal, rec, dayCache) : null;
    var date = String(ev.date || '').trim();
    var m = date.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) {
      var rmTarget = active || (rec ? getCalEvent_(cal, rec.id) : null);
      if (rmTarget && deleteCalEvent_(rmTarget)) {
        res.removed++;
        mutated++;
        if (rec && rec.date) delete dayCache[rec.date];
      }
      if (raw) props.deleteProperty(pkey);
      return;
    }
    if (!active && ev.skipIfNew === true) {
      if (raw) {
        if (rec && rec.id) deleteCalEvent_(getCalEvent_(cal, rec.id));
        props.deleteProperty(pkey);
      }
      return;
    }
    var title = String(ev.title || '車検期限').slice(0, 120);
    var desc = String(ev.description || '').slice(0, 1000);
    if (active && rec.date === date && rec.title === title && rec.desc === desc) {
      res.unchanged++;
      return;
    }
    if (mutated > 0 && typeof Utilities !== 'undefined' && Utilities.sleep) Utilities.sleep(250);
    var oldTarget = active || (rec ? getCalEvent_(cal, rec.id) : null);
    var deletedOld = oldTarget ? deleteCalEvent_(oldTarget) : false;
    if (rec && rec.date) delete dayCache[rec.date];
    if (raw) props.deleteProperty(pkey);
    if (deletedOld) res.updated++;
    else res.created++;
    var day = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    var created = callCalRetry_(function () {
      return cal.createAllDayEvent(title, day, { description: desc });
    });
    props.setProperty(pkey, JSON.stringify({ id: created.getId(), date: '', title: '', desc: '' }));
    callCalRetry_(function () {
      created.removeAllReminders();
      CAL_REMINDERS.forEach(function (min) { created.addPopupReminder(min); });
    });
    props.setProperty(pkey, JSON.stringify({ id: created.getId(), date: date, title: title, desc: desc }));
    delete dayCache[date];
    mutated++;
  });
  return res;
}

function jsonOut_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function saveEntries_(sheet, list) {
  return upsertById_(sheet, RECORD_HEADERS.length, list, buildRecordRow_, rowKey_, function (en) {
    return clean_(en.id);
  }, 16);
}

function saveVehicles_(vehicles) {
  return upsertById_(getVehicleSheet_(), VEHICLE_HEADERS.length, vehicles, buildVehicleRow_, function (row) {
    return clean_(row[0]);
  }, function (v) { return clean_(v.id); }, 11);
}

function saveIntervals_(intervals) {
  return upsertById_(getIntervalSheet_(), INTERVAL_HEADERS.length, intervals, buildIntervalRow_, intervalRowKey_, intervalObjKey_, 7);
}

function saveCategories_(categories) {
  return upsertById_(getCategorySheet_(), CATEGORY_HEADERS.length, categories, buildCategoryRow_, function (row) {
    return clean_(row[0]);
  }, function (v) { return clean_(v.id); }, 8);
}

function readAllPayload_() {
  var recSheet = getRecordSheet_();
  var recCols = Math.max(17, Math.min(RECORD_HEADERS.length, recSheet.getLastColumn() || 17));
  var entries = readSheet_(recSheet, recCols, rowToEntry_);
  var vehicles = [], intervals = [], categories = [];
  try {
    var vsh = getVehicleSheet_();
    var vcols = Math.max(12, Math.min(VEHICLE_HEADERS.length, vsh.getLastColumn() || 12));
    vehicles = readSheet_(vsh, vcols, rowToVehicle_);
  } catch (err) {}
  try {
    var ish = getIntervalSheet_();
    var icols = Math.max(8, Math.min(INTERVAL_HEADERS.length, ish.getLastColumn() || 8));
    intervals = readSheet_(ish, icols, rowToInterval_);
  } catch (err2) {}
  try {
    var csh = getCategorySheet_();
    var ccols = Math.max(9, Math.min(CATEGORY_HEADERS.length, csh.getLastColumn() || 9));
    categories = readSheet_(csh, ccols, rowToCategory_);
  } catch (err3) {}
  return { status: 'ok', entries: entries, vehicles: vehicles, intervals: intervals, categories: categories };
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
    var data = JSON.parse(e.postData.contents);
    var sheet = getRecordSheet_();

    if (data.action === 'sync_all') {
      if (Array.isArray(data.deleteIds) && data.deleteIds.length > 0) deleteRecords_(data.deleteIds);
      if (Array.isArray(data.entries) && data.entries.length > 0) saveEntries_(sheet, data.entries);
      if (Array.isArray(data.vehicles) && data.vehicles.length > 0) saveVehicles_(data.vehicles);
      if (Array.isArray(data.intervals) && data.intervals.length > 0) saveIntervals_(data.intervals);
      if (Array.isArray(data.categories) && data.categories.length > 0) saveCategories_(data.categories);
      return jsonOut_(readAllPayload_());
    }

    if (data.action === 'save' && data.entry) {
      var r = saveEntries_(sheet, [data.entry]);
      return jsonOut_({ status: 'ok', updated: r.updated > 0, skipped: r.skipped > 0 });
    }

    if (data.action === 'bulk_upload' && Array.isArray(data.entries)) {
      var r2 = saveEntries_(sheet, data.entries);
      return jsonOut_({ status: 'ok', updated: r2.updated, appended: r2.appended, skipped: r2.skipped });
    }

    if (data.action === 'delete' && data.id) {
      deleteRecords_([data.id]);
      return jsonOut_({ status: 'ok' });
    }

    if (data.action === 'bulk_delete' && Array.isArray(data.ids) && data.ids.length > 0) {
      deleteRecords_(data.ids);
      return jsonOut_({ status: 'ok' });
    }

    if (data.action === 'save_vehicles' && Array.isArray(data.vehicles)) {
      var r3 = saveVehicles_(data.vehicles);
      return jsonOut_({ status: 'ok', updated: r3.updated, appended: r3.appended, skipped: r3.skipped });
    }

    if (data.action === 'save_intervals' && Array.isArray(data.intervals)) {
      var r4 = saveIntervals_(data.intervals);
      return jsonOut_({ status: 'ok', updated: r4.updated, appended: r4.appended, skipped: r4.skipped });
    }

    if (data.action === 'save_categories' && Array.isArray(data.categories)) {
      var r5 = saveCategories_(data.categories);
      return jsonOut_({ status: 'ok', updated: r5.updated, appended: r5.appended, skipped: r5.skipped });
    }

    if (data.action === 'sync_calendar' && Array.isArray(data.events)) {
      var r6 = syncCalendar_(data.events, data.force === true);
      return jsonOut_({ status: 'ok', created: r6.created, updated: r6.updated, removed: r6.removed, unchanged: r6.unchanged });
    }

    return jsonOut_({ status: 'unknown_action' });
  } catch (err) {
    return jsonOut_({ status: 'error', message: err.toString() });
  } finally {
    try { lock.releaseLock(); } catch (e2) {}
  }
}

function deleteRecords_(ids) {
  var sheet = getRecordSheet_();
  var lastRow = sheet.getLastRow();
  if (lastRow <= 1) return;
  var idSet = {};
  ids.forEach(function (id) {
    var k = clean_(id);
    if (k) idSet[k] = true;
  });
  var colN = Math.max(17, Math.min(RECORD_HEADERS.length, sheet.getLastColumn() || 17));
  var display = sheet.getRange(2, 1, lastRow - 1, colN).getDisplayValues();
  var values = sheet.getRange(2, 1, lastRow - 1, colN).getValues();
  var rowsToTrash = [];
  var rowsToDelete = [];
  var nowIso = new Date().toISOString();
  for (var i = 0; i < display.length; i++) {
    if (idSet[rowKey_(display[i])]) {
      var r = values[i].map(function (v) { return typeof v === 'string' ? txt_(v) : v; });
      while (r.length < RECORD_HEADERS.length) r.push('');
      r.push(nowIso);
      rowsToTrash.push(r);
      rowsToDelete.push(i + 2);
    }
  }
  if (rowsToTrash.length > 0) {
    var trash = getTrashSheet_();
    var start = trash.getLastRow() + 1;
    trash.getRange(start, 1, rowsToTrash.length, rowsToTrash[0].length).setValues(rowsToTrash);
  }
  for (var d = rowsToDelete.length - 1; d >= 0; d--) sheet.deleteRow(rowsToDelete[d]);
  purgeOldTrash_(TRASH_RETENTION_DAYS);
}

function readSheet_(sheet, colCount, mapper) {
  var lastRow = sheet.getLastRow();
  if (lastRow <= 1) return [];
  return sheet.getRange(2, 1, lastRow - 1, colCount).getDisplayValues().map(mapper);
}

function doGet(e) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
    return jsonOut_(readAllPayload_());
  } catch (err) {
    return jsonOut_({ status: 'error', message: err.toString() });
  } finally {
    try { lock.releaseLock(); } catch (e2) {}
  }
}

function cleanupTrash() {
  purgeOldTrash_(TRASH_RETENTION_DAYS);
}
