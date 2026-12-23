// --- 震度ごとのTailwindカラー定義 ---
const SHINDO_COLORS = {
    '7': 'bg-[#600239] text-white border-[#600239]',
    '6強': 'bg-[#8a0557] text-white border-[#8a0557]',
    '6弱': 'bg-[#b40671] text-white border-[#b40671]',
    '5強': 'bg-[#a50021] text-white border-[#a50021]',
    '5弱': 'bg-[#ff3300] text-white border-[#ff3300]',
    '4': 'bg-[#ffb100] text-gray-900 border-[#ffb100]',
    '3': 'bg-[#fae600] text-gray-900 border-[#fae600]',
    '2': 'bg-[#72d278] text-gray-900 border-[#72d278]',
    '1': 'bg-[#8bafd6] text-gray-900 border-[#8bafd6]'
};

const SHINDO_COLORS_NUM = {
    70: SHINDO_COLORS['7'], 60: SHINDO_COLORS['6強'], 55: SHINDO_COLORS['6弱'],
    50: SHINDO_COLORS['5強'], 45: SHINDO_COLORS['5弱'], 40: SHINDO_COLORS['4'],
    30: SHINDO_COLORS['3'], 20: SHINDO_COLORS['2'], 10: SHINDO_COLORS['1']
};

// Service Worker の登録（PWA化）
if ('serviceWorker' in navigator) {
    // 独自ドメイン（ルート階層）用の指定に変更
    navigator.serviceWorker.register('/sw.js', { scope: '/' })
        .then(reg => console.log('SW登録成功:', reg.scope))
        .catch(err => console.error('SW登録失敗:', err));
}

const CSV_URL_RECENT = 'https://docs.google.com/spreadsheets/d/e/2PACX-1vSn6ZKPAr4mlAX68W1UVmp8wchoAn2qz2yUhCuIop_oI015bBHQPRL9iqZvUB6fAfQbKwWQ5X0QVKYZ/pub?gid=839015119&single=true&output=csv';
const CSV_URL_ALL = 'https://docs.google.com/spreadsheets/d/e/2PACX-1vSn6ZKPAr4mlAX68W1UVmp8wchoAn2qz2yUhCuIop_oI015bBHQPRL9iqZvUB6fAfQbKwWQ5X0QVKYZ/pub?gid=1745802546&single=true&output=csv';
const JSON_URL = 'centers.json';

let isAllHistoryLoaded = false;  // 全件CSVを読み込み済みかどうか
let recentOldestTimeMs = null;   // 直近CSVの最古地震の時刻(ms)
let isLoadingAllHistory = false; // 全件CSV読み込み中フラグ

// 詳細パネルのスクロール追加表示用
const DETAIL_PAGE_SIZE = 20;
let renderedDetailList = [];
let renderedDetailCount = 0;
let detailScrollObserver = null;

let map;
let markerClusterGroup; // クラスタリング用のグループ
let centerCoordinates = {};
let allEarthquakes = []; 

let currentSelectedMarker = null; // 現在選択されているマーカーを記憶
let defaultMarkerIcon = null;     // 元の青いアイコンを記憶
let currentDataList = [];         // 現在絞り込み検索されているデータのリストを記憶

let markerMap = {}; // 時刻をキーにしてマーカーを保持する

let intensityRenderTimeout = null; // タイマー管理変数

let p2pApiDataList = [];     // API取得した100件のデータを丸ごと記憶
let p2pOldestTimeMs = null;  // APIが持っている一番古い地震の時刻

// 地震レイヤーの表示/非表示ロジック
let isEarthquakesVisible = true;

// --- 共通で使う震度の変換表 ---
const INTENSITY_SCALE_MAP = { 70:'7', 60:'6強', 55:'6弱', 50:'5強', 45:'5弱', 40:'4', 30:'3', 20:'2', 10:'1' };
const INTENSITY_CLASS_MAP = { 70:'scale-7', 60:'scale-6p', 55:'scale-6m', 50:'scale-5p', 45:'scale-5m', 40:'scale-4', 30:'scale-3', 20:'scale-2', 10:'scale-1' };

let intensityClusterGroup;
let selectedIcon;

// --- 観測点JSONのデータを保持する変数 ---
let stationDataList = [];

// --- JIS都道府県コード表（インデックス番号＝コード番号） ---
// ※ 0番目は空にして、1番目を北海道にすることで番号を一致させます
const PREF_NAMES = [
    "", "北海道", "青森県", "岩手県", "宮城県", "秋田県", "山形県", "福島県",
    "茨城県", "栃木県", "群馬県", "埼玉県", "千葉県", "東京都", "神奈川県",
    "新潟県", "富山県", "石川県", "福井県", "山梨県", "長野県", "岐阜県",
    "静岡県", "愛知県", "三重県", "滋賀県", "京都府", "大阪府", "兵庫県",
    "奈良県", "和歌山県", "鳥取県", "島根県", "岡山県", "広島県", "山口県",
    "徳島県", "香川県", "愛媛県", "高知県", "福岡県", "佐賀県", "長崎県",
    "熊本県", "大分県", "宮崎県", "鹿児島県", "沖縄県"
];

function parseCSV(str) {
    const result = [];
    let row = [];
    let col = '';
    let insideQuotes = false;
    
    for (let i = 0; i < str.length; i++) {
        const char = str[i];
        const nextChar = str[i + 1];

        if (char === '"') {
            if (insideQuotes && nextChar === '"') {
                col += '"'; // エスケープされた引用符
                i++;
            } else {
                insideQuotes = !insideQuotes; // 引用符のオン・オフ
            }
        } else if (char === ',' && !insideQuotes) {
            row.push(col);
            col = '';
        } else if ((char === '\n' || char === '\r') && !insideQuotes) {
            if (char === '\r' && nextChar === '\n') i++;
            row.push(col);
            result.push(row);
            row = [];
            col = '';
        } else {
            col += char;
        }
    }
    if (col !== '' || row.length > 0) {
        row.push(col);
        result.push(row);
    }
    return result.filter(r => r.join('').trim() !== ''); // 空行を除外
}

// 地図初期化
function initMap() {
    selectedIcon = new L.Icon({
        iconUrl: 'https://raw.githubusercontent.com/pointhi/leaflet-color-markers/master/img/marker-icon-2x-red.png',
        shadowUrl: 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/0.7.7/images/marker-shadow.png',
        iconSize: [25, 41],
        iconAnchor: [12, 41],
        popupAnchor: [1, -34],
        shadowSize: [41, 41]
    });

    intensityClusterGroup = L.markerClusterGroup({
        maxClusterRadius: 40,
        iconCreateFunction: function (cluster) {
            const markers = cluster.getAllChildMarkers();
            let maxScale = 0;
            markers.forEach(marker => {
                if (marker.options.customScale > maxScale) {
                    maxScale = marker.options.customScale;
                }
            });
            const scaleStr = INTENSITY_SCALE_MAP[maxScale];
            const colorClass = SHINDO_COLORS_NUM[maxScale] || 'bg-gray-500 text-white border-gray-500';

            return L.divIcon({
                className: 'custom-div-icon',
                html: `<div class="flex justify-center items-center w-8 h-8 rounded-full border-2 font-bold text-base shadow-[0_2px_5px_rgba(0,0,0,0.5)] ${colorClass}">${scaleStr.replace('強','+').replace('弱','-')}</div>`,
                iconSize: [32, 32],
                iconAnchor: [16, 16]
            });
        }
    });

    map = L.map('map').setView([36.2048, 138.2529], 5);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png').addTo(map);

    if (typeof addUsgsEarthquakeLayer === 'function') {
        addUsgsEarthquakeLayer(map);
    }

    // クラスタリンググループの初期化
    markerClusterGroup = L.markerClusterGroup({
        chunkedLoading: true, // 大量データ読み込み時のフリーズを防ぐ

        // まとまる範囲（半径ピクセル数）デフォルトは 80
        // この数値減らすと、まとまらなくなる
        maxClusterRadius: 30, 

        // 指定したズームレベル（地図の拡大率）以上で強制的にクラスターを解除して個別のピンを表示
        // 目安: 10〜12くらい
        disableClusteringAtZoom: 10
    });
    map.addLayer(markerClusterGroup);

    // 何もない地図上をクリックされた場合
    map.on('click', (e) => {
        // もしクリックされたターゲットが地図であればリセット
        if (e.originalEvent.target.id === 'map' || e.originalEvent.target.classList.contains('leaflet-container')) {
            resetSelection();
        }
    });
}

// 地図とパネルの状態を「完全リセット」する関数
// （検索時や、全体表示に戻す時）
function forceResetMapState() {
    if (typeof intensityRenderTimeout !== 'undefined' && intensityRenderTimeout) {
        clearTimeout(intensityRenderTimeout);
    }
    if (typeof intensityClusterGroup !== 'undefined') {
        intensityClusterGroup.clearLayers();
    }
    
    // トグルがON（isEarthquakesVisibleがtrue）の時だけ青ピンを復活させる
    if (typeof markerClusterGroup !== 'undefined' && !map.hasLayer(markerClusterGroup) && isEarthquakesVisible) {
        map.addLayer(markerClusterGroup);
    }

    // 「描画パニック」を回避する順序でピンを戻す
    if (typeof currentSelectedMarker !== 'undefined' && currentSelectedMarker) {
        if (map.hasLayer(currentSelectedMarker)) {
            map.removeLayer(currentSelectedMarker); 
        }
        if (currentSelectedMarker.originalIcon) {
            currentSelectedMarker.setIcon(currentSelectedMarker.originalIcon); 
        } else if (typeof defaultMarkerIcon !== 'undefined' && defaultMarkerIcon) {
            currentSelectedMarker.setIcon(defaultMarkerIcon);
        }
        currentSelectedMarker.setZIndexOffset(0);
        markerClusterGroup.addLayer(currentSelectedMarker); 
        currentSelectedMarker = null;
    }

    document.querySelectorAll('.intensity-details-container').forEach(box => box.style.display = 'none');
    document.querySelectorAll('.intensity-btn').forEach(btn => {
        if (btn.textContent === '▲ 閉じる') btn.textContent = '▼ 各地の震度詳細を表示';
    });
}

function resetSelection() {
    if (typeof forceResetMapState === 'function') {
        forceResetMapState();
    }

    if (currentDataList.length > 0) {
        showDetail(currentDataList);
    } else {
        renderedDetailList = [];
        renderedDetailCount = 0;
        if (detailScrollObserver) {
            detailScrollObserver.disconnect();
            detailScrollObserver = null;
        }
        document.getElementById('details').innerHTML = '';
    }
}

// 震度文字列の数値化
function getIntensityLevel(intensityStr) {
    const scale = { '1': 1, '2': 2, '3': 3, '4': 4, '5-': 4.5, '5+': 5.0, '6-': 5.5, '6+': 6.0, '7': 7 };
    return scale[intensityStr] || parseFloat(intensityStr) || 0;
}

// デフォルトの日付をセットする関数（今日と30日前）
function setDefaultDates() {
    const today = new Date();
    const past = new Date();
    past.setDate(today.getDate() - 30); // 30日前

    // YYYY-MM-DD形式に変換
    const formatYMD = (date) => {
        const y = date.getFullYear();
        const m = ("0" + (date.getMonth() + 1)).slice(-2);
        const d = ("0" + date.getDate()).slice(-2);
        return `${y}-${m}-${d}`;
    };

    document.getElementById('search-date-start').value = formatYMD(past);
    document.getElementById('search-date-end').value = formatYMD(today);
}

// CSVテキストを地震データ配列に変換する共通関数
function parseEarthquakeCsvText(csvText) {
    return parseCSV(csvText).map(row => {
        const [time, mag, location, intensity, lat, lon, depth, comment] = row;
        return {
            time,
            mag: parseFloat(mag) || 0,
            location: location ? location.trim() : "",
            intensityLevel: getIntensityLevel(intensity),
            rawIntensity: intensity ? intensity.trim() : "",
            csvLat: lat,
            csvLon: lon,
            depth: (depth && depth.trim() !== "") ? depth.trim() : "データなし",
            comment: (comment && comment.trim() !== "") ? comment.trim() : "データなし",
            timeMs: time ? new Date(time).getTime() : 0
        };
    })
    .filter(eq => eq.time)
    .sort((a, b) => b.timeMs - a.timeMs);
}

// キャッシュを回避してCSVを取得する補助関数
async function fetchEarthquakeCsv(url) {
    const separator = url.includes('?') ? '&' : '?';
    const res = await fetch(`${url}${separator}_=${Date.now()}`);
    if (!res.ok) throw new Error(`CSV取得失敗: HTTP ${res.status}`);
    const csvText = await res.text();
    return parseEarthquakeCsvText(csvText);
}

// 必要に応じて全件CSVを追加読み込みする関数
async function loadAllHistoryIfNeeded(startMs) {
    if (isAllHistoryLoaded || isLoadingAllHistory) return;

    // 開始日が未指定(0)、または直近CSVのカバー範囲より古い日付が要求された場合のみ全件取得
    const needsAll = (startMs === 0) || (recentOldestTimeMs !== null && startMs < recentOldestTimeMs);
    if (!needsAll) return;

    isLoadingAllHistory = true;
    const searchBtn = document.getElementById('btn-search');
    const resultCountEl = document.getElementById('result-count');
    if (searchBtn) searchBtn.disabled = true;
    if (resultCountEl) resultCountEl.textContent = '過去の全データを読み込み中...';

    try {
        console.log('検索範囲が直近データを超えているため、全件CSVを読み込みます');
        allEarthquakes = await fetchEarthquakeCsv(CSV_URL_ALL);
        isAllHistoryLoaded = true;
    } catch (error) {
        console.error('全件CSVの読み込みに失敗しました:', error);
        alert('過去データの読み込みに失敗しました。通信状況を確認してください。');
    } finally {
        isLoadingAllHistory = false;
        if (searchBtn) searchBtn.disabled = false;
    }
}

// データの読み込み（初回は直近シートのみ取得）
async function loadData() {
    setDefaultDates();
    initMap();
    try {
        const targetCsvUrl = (CSV_URL_RECENT && !CSV_URL_RECENT.includes('ここに'))
            ? CSV_URL_RECENT
            : CSV_URL_ALL;

        const [jsonRes, recentList] = await Promise.all([
            fetch(JSON_URL),
            fetchEarthquakeCsv(targetCsvUrl)
        ]);
        centerCoordinates = await jsonRes.json();
        allEarthquakes = recentList;

        if (targetCsvUrl === CSV_URL_ALL) {
            isAllHistoryLoaded = true;
        } else if (allEarthquakes.length > 0) {
            recentOldestTimeMs = allEarthquakes[allEarthquakes.length - 1].timeMs;
        }

        await executeSearch();
    } catch (e) {
        console.error("読み込みエラー:", e);
    }
}

// 検索実行ロジック（必要に応じて全件CSVを自動取得）
async function executeSearch() {
    const locQuery = document.getElementById('search-location').value;
    const minIntensity = parseFloat(document.getElementById('search-intensity').value);
    const minMag = parseFloat(document.getElementById('search-mag').value) || 0;

    const startDateStr = document.getElementById('search-date-start').value;
    const endDateStr = document.getElementById('search-date-end').value;
    const startMs = startDateStr ? new Date(startDateStr + "T00:00:00").getTime() : 0;
    const endMs = endDateStr ? new Date(endDateStr + "T23:59:59").getTime() : Infinity;

    // 検索範囲が直近シートより前なら全件CSVを遅延ロード
    await loadAllHistoryIfNeeded(startMs);

    currentDataList = allEarthquakes.filter(eq => {
        const matchLoc = eq.location.includes(locQuery);
        const matchInt = eq.intensityLevel >= minIntensity;
        const matchMag = eq.mag >= minMag;
        const matchDate = eq.timeMs >= startMs && eq.timeMs <= endMs;

        return matchLoc && matchInt && matchMag && matchDate;
    });

    currentDataList.forEach((eq, index) => {
        eq.listIndex = index;
    });

    updateDisplay(currentDataList, "検索結果");
    resetSelection();
}

// 検索ボタンのイベント
document.getElementById('btn-search').addEventListener('click', () => {
    if (typeof forceUsgsState === 'function') forceUsgsState(false);
    executeSearch();
});

// 検索条件のリセット機能
document.getElementById('btn-reset').addEventListener('click', () => {
    if (typeof forceUsgsState === 'function') forceUsgsState(true);

    document.getElementById('search-location').value = '';
    document.getElementById('search-intensity').selectedIndex = 0;
    document.getElementById('search-mag').value = '';

    setDefaultDates();
    executeSearch();
});

// データ手動更新機能（全件未取得なら直近シートだけ軽量更新）
document.getElementById('btn-update').addEventListener('click', async (e) => {
    if (typeof refreshCsvNotifications === 'function') {
        refreshCsvNotifications();
    }
    const btn = e.target;
    const originalText = btn.textContent;

    btn.textContent = '更新中...';
    btn.disabled = true;

        try {
        const hasRecentUrl = CSV_URL_RECENT && !CSV_URL_RECENT.includes('ここに');

        if (hasRecentUrl) {
            // 常に軽量な直近CSVのみを再取得する
            const latestRecent = await fetchEarthquakeCsv(CSV_URL_RECENT);

            if (isAllHistoryLoaded) {
                // 全件読み込み済みの場合は、手元の全件データと最新500件をマージ（重複は時刻＋震央で除外）
                const mergedMap = new Map();
                for (const eq of allEarthquakes) {
                    mergedMap.set(`${eq.time}_${eq.location}`, eq);
                }
                for (const eq of latestRecent) {
                    mergedMap.set(`${eq.time}_${eq.location}`, eq);
                }
                allEarthquakes = Array.from(mergedMap.values()).sort((a, b) => b.timeMs - a.timeMs);
            } else {
                // 全件未読み込みの場合は、そのまま直近データで上書き
                allEarthquakes = latestRecent;
                if (allEarthquakes.length > 0) {
                    recentOldestTimeMs = allEarthquakes[allEarthquakes.length - 1].timeMs;
                }
            }
        } else {
            allEarthquakes = await fetchEarthquakeCsv(CSV_URL_ALL);
            isAllHistoryLoaded = true;
        }

        // GASデータとAPI地震データが一致しているか判定し不一致ならばAPIデータ更新
        if (allEarthquakes.length > 0) {
            const latestGasEq = allEarthquakes[0];
            if (!findMatchedP2pQuake(latestGasEq)) {
                console.log("🔄 最新の地震データがP2Pリストにありません。APIを再取得します。");
                await prefetchApiData(true);
            }
        }

        await executeSearch();
    } catch (error) {
        console.error("更新エラー:", error);
        alert("データの更新に失敗しました。通信状況を確認してください。");
    } finally {
        btn.textContent = originalText;
        btn.disabled = false;
    }
});

// ズームリセットボタン処理
document.getElementById('btn-zoom-reset').addEventListener('click', () => {
    // 地図の初期位置（日本全体）とズームレベル（5）に、滑らかに戻す
    map.setView([36.2048, 138.2529], 5, { animate: true });
});

// 表示の更新処理（クラスタリング対応）
function updateDisplay(dataList, message) {
    // 検索やデータ更新を実行したときは確実に地震レイヤーをON
    if (typeof ensureEarthquakesVisible === 'function') {
        ensureEarthquakesVisible();
    }

    // リセット処理
    forceResetMapState();
    
    intensityClusterGroup.clearLayers(); // 震度ピンを消す

    // 背景の青ピンが非表示なら再度表示 ▼
    if (!map.hasLayer(markerClusterGroup)) {
        map.addLayer(markerClusterGroup);
    }

    // 単独表示されている赤いピンがあれば消す
    if (currentSelectedMarker) {
        map.removeLayer(currentSelectedMarker);
    }
    // 既存のマーカーをすべてクリア
    markerClusterGroup.clearLayers();
    markerMap = {};
    currentSelectedMarker = null; // 画面更新時は選択をリセット
    // まとめて追加するための配列
    const markersToAdd = [];

    dataList.forEach((data, index) => {
        let lat, lon;
        if (data.csvLat && data.csvLon && !isNaN(data.csvLat)) {
            lat = data.csvLat; lon = data.csvLon;
        } else if (centerCoordinates[data.location]) {
            lat = centerCoordinates[data.location].lat;
            lon = centerCoordinates[data.location].lon;
        }

        if (lat && lon) {
            const marker = L.marker([lat, lon]);

            // マーカーを管理用オブジェクトに保存
            markerMap[index] = marker;
            
            // クリックした時の処理
            marker.on('click', (e) => {
                L.DomEvent.stopPropagation(e); 

                selectMarker(index, data, false);
            });
            
            markersToAdd.push(marker);
        }
    });

    markerClusterGroup.addLayers(markersToAdd);
    document.getElementById('result-count').textContent = `${message} (${dataList.length}件)`;
}

// マーカーを選択状態にする共通関数
function selectMarker(index, data, fromPanel = false) {
    const marker = markerMap[index];
    if (!marker || currentSelectedMarker === marker) return;

    // リストから地震を選んだ時は地震レイヤーをON
    if (typeof ensureEarthquakesVisible === 'function') {
        ensureEarthquakesVisible();
    }

    if (!marker.originalIcon) {
        marker.originalIcon = marker.getIcon(); // 元の青アイコンを自分に記憶させる
    }

    // 地図のピン、震度マーカー、パネルの状態などをすべて確実な初期状態に戻す
    if (typeof forceResetMapState === 'function') {
        forceResetMapState();
    }

    // デフォルトの青ピンアイコンを記憶（安全のため window にも保存）
    if (typeof defaultMarkerIcon === 'undefined' || !defaultMarkerIcon) {
        window.defaultMarkerIcon = marker.getIcon();
    }

    // 選択したピンを赤くし、最前面へ
    marker.setIcon(selectedIcon);
    marker.setZIndexOffset(1000);

    // クラスター群から引き抜いて地図に直接刺す
    if (markerClusterGroup.hasLayer(marker)) {
        markerClusterGroup.removeLayer(marker);
    }
    if (!map.hasLayer(marker)) {
        map.addLayer(marker);
    }
    
    // 現在の選択マーカーとして更新
    currentSelectedMarker = marker;

    // 地図をズーム
    const targetZoom = Math.max(map.getZoom(), 8);
    map.setView(marker.getLatLng(), targetZoom, { animate: true });

    // パネルからのクリックではない時のみ、詳細表示に切り替える
    if (!fromPanel && data) {
        showDetail([data]);
    }
}

// パネルのカードクリック時に呼ばれる関数
function handleCardClick(index) {
    const box = document.getElementById(`intensity-box-${index}`);
    const isThisPanelOpen = box && !box.classList.contains('hidden');

    // すでに選択中の地震、またはこのカードの震度詳細が開いている場合は閉じずに終了
    if ((markerMap[index] && currentSelectedMarker === markerMap[index]) || isThisPanelOpen) {
        return;
    }
    
    closeAllIntensityPanels();

    const data = currentDataList[index];
    if (data) {
        selectMarker(index, data, true);
    }
}

// 震度に応じたCSSクラスを返すヘルパー関数
function getIntensityClass(rawIntensity) {
    const classMap = {
        '1': 'bg-shindo-1',
        '2': 'bg-shindo-2',
        '3': 'bg-shindo-3',
        '4': 'bg-shindo-4',
        '5-': 'bg-shindo-5-low',
        '5+': 'bg-shindo-5-high',
        '6-': 'bg-shindo-6-low',
        '6+': 'bg-shindo-6-high',
        '7': 'bg-shindo-7'
    };
    return classMap[rawIntensity] || '';
}

// 地震カード1件分のHTMLを生成する補助関数
function createEarthquakeCardHtml(data) {
    const index = data.listIndex;

    const displayIntensity = data.rawIntensity
        .replace('5-', '5弱').replace('5+', '5強')
        .replace('6-', '6弱').replace('6+', '6強');

    const d = new Date(data.time);
    const searchDateStr = `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${d.getHours()}時${d.getMinutes()}分`;
    const searchUrl = `https://www.google.com/search?q=${encodeURIComponent(searchDateStr + ' ' + data.location + ' 地震')}`;

    const isOutOfRange = p2pOldestTimeMs !== null && data.timeMs < p2pOldestTimeMs;

    const buttonHtml = isOutOfRange
        ? `<button class="w-full mt-3 bg-navy-700 text-slate-400 text-xs py-2 px-3 rounded cursor-not-allowed opacity-70" disabled>⚠️ API提供期間外（古いデータ）</button>`
        : `<button class="w-full mt-3 bg-navy-700 hover:bg-navy-600 text-slate-200 text-xs py-2 px-3 rounded transition-colors" onclick="showIntensityData(event, ${index})">▼ 各地の震度詳細を表示</button>`;

    let badgesHtml = '';
    if (data.comment === 'データなし') {
        badgesHtml += `<span class="bg-slate-500 text-white px-2 py-0.5 rounded text-xs font-bold mr-1 inline-block mb-1">情報なし</span>`;
    } else {
        if (data.comment.includes('緊急地震速報')) {
            badgesHtml += `<span class="bg-rose-500 text-white px-2 py-0.5 rounded text-xs font-bold mr-1 inline-block mb-1">🚨 緊急地震速報</span>`;
        }
        if (data.comment.includes('津波の心配はありません')) {
            badgesHtml += `<span class="bg-emerald-500 text-white px-2 py-0.5 rounded text-xs font-bold mr-1 inline-block mb-1">🌊 津波心配なし</span>`;
        } else if (data.comment.includes('若干の海面変動')) {
            badgesHtml += `<span class="bg-amber-500 text-white px-2 py-0.5 rounded text-xs font-bold mr-1 inline-block mb-1">🌊 海面変動あり</span>`;
        } else if (data.comment.includes('津波警報') || data.comment.includes('津波注意報')) {
            badgesHtml += `<span class="bg-rose-500 text-white px-2 py-0.5 rounded text-xs font-bold mr-1 inline-block mb-1">⚠️ 津波情報発表中</span>`;
        }
    }

    const displayDepth = data.depth === 'データなし' ? '-' : (data.depth === 'ごく浅い' || data.depth === '不明') ? data.depth : `${data.depth}km`;
    const colorClass = SHINDO_COLORS[displayIntensity] || 'bg-navy-700 text-white';

    return `
        <div class="bg-navy-800 border border-navy-700 rounded-lg mb-4 shadow-md overflow-hidden cursor-pointer hover:border-accent transition-colors" onclick="handleCardClick(${index})">
            <div class="px-4 py-2 flex items-center gap-3 ${colorClass} border-none">
                <span class="text-sm font-bold bg-white/20 px-2 py-0.5 rounded backdrop-blur-sm whitespace-nowrap">震度 ${displayIntensity}</span>
                <span class="text-[1.05rem] font-bold">${data.location}</span>
            </div>
            
            <div class="p-3 bg-navy-800">
                ${badgesHtml ? `<div class="mb-2">${badgesHtml}</div>` : ''}
                
                <div class="space-y-1.5 text-sm">
                    <div class="flex justify-between items-center border-b border-navy-700 pb-1.5">
                        <span class="text-slate-400">発生時刻</span>
                        <strong class="text-slate-200">${new Date(data.time).toLocaleString('ja-JP', { year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' })}</strong>
                    </div>
                    <div class="flex justify-between items-center border-b border-navy-700 pb-1.5">
                        <span class="text-slate-400">震央</span>
                        <strong class="text-slate-200">${data.location}</strong>
                    </div>
                    <div class="flex justify-between items-center border-b border-navy-700 pb-1.5">
                        <span class="text-slate-400">規模</span>
                        <strong class="text-slate-200">M ${data.mag.toFixed(1)}</strong>
                    </div>
                    <div class="flex justify-between items-center pb-1">
                        <span class="text-slate-400">深さ</span>
                        <strong class="text-slate-200">${displayDepth}</strong>
                    </div>
                </div>

                ${buttonHtml}
                
                <div class="mt-2 text-right">
                    <a href="${searchUrl}" target="_blank" rel="noopener noreferrer" class="text-xs text-accent hover:text-sky-300 underline" onclick="event.stopPropagation();">情報を検索</a>
                </div>

                <div id="intensity-box-${index}" class="hidden mt-3 pt-3 border-t border-navy-700 text-sm"></div>
            </div>
        </div>
    `;
}

// 次の20件を詳細パネルへ追記する関数
function appendNextDetailBatch() {
    const detailsDiv = document.getElementById('details');
    if (!detailsDiv || renderedDetailCount >= renderedDetailList.length) return;

    const existingSentinel = document.getElementById('details-load-more-sentinel');
    if (existingSentinel) existingSentinel.remove();

    const nextSlice = renderedDetailList.slice(renderedDetailCount, renderedDetailCount + DETAIL_PAGE_SIZE);
    const html = nextSlice.map(createEarthquakeCardHtml).join('');
    detailsDiv.insertAdjacentHTML('beforeend', html);
    renderedDetailCount += nextSlice.length;

    // まだ残りがあれば最下部に監視用センチネルを再配置
    if (renderedDetailCount < renderedDetailList.length) {
        const remaining = renderedDetailList.length - renderedDetailCount;
        const sentinel = document.createElement('div');
        sentinel.id = 'details-load-more-sentinel';
        sentinel.className = 'text-center py-3 text-xs text-slate-400 cursor-pointer hover:text-slate-200 select-none';
        sentinel.textContent = `さらに表示（残り ${remaining} 件）`;
        sentinel.addEventListener('click', appendNextDetailBatch);
        detailsDiv.appendChild(sentinel);

        if (detailScrollObserver) {
            detailScrollObserver.disconnect();
        }
        // root: null にすることで #info-panel 内スクロールとページ全体スクロールの両方で発火する
        detailScrollObserver = new IntersectionObserver((entries) => {
            if (entries.some(entry => entry.isIntersecting)) {
                appendNextDetailBatch();
            }
        }, {
            root: null,
            rootMargin: '200px'
        });
        detailScrollObserver.observe(sentinel);
    } else if (detailScrollObserver) {
        detailScrollObserver.disconnect();
        detailScrollObserver = null;
    }
}

// 詳細表示（初回20件のみ描画し、スクロールで続きを追記）
function showDetail(data) {
    const detailsDiv = document.getElementById('details');
    const placeholder = document.querySelector('.placeholder');
    if (placeholder) placeholder.style.display = 'none';

    if (detailScrollObserver) {
        detailScrollObserver.disconnect();
        detailScrollObserver = null;
    }

    renderedDetailList = Array.isArray(data) ? data : [];
    renderedDetailCount = 0;
    detailsDiv.innerHTML = '';

    appendNextDetailBatch();

    const infoPanel = document.getElementById('info-panel');
    if (infoPanel) {
        infoPanel.scrollTop = 0;
    }
}

// 観測点の震度を表示（事前取得済みのデータのみから検索）
function showIntensityData(event, index) {
    event.stopPropagation();
    const targetEq = currentDataList[index];
    if (!targetEq) return;

    if (!currentSelectedMarker || currentSelectedMarker !== markerMap[index]) {
        selectMarker(index, targetEq, true);
    }

    const box = document.getElementById(`intensity-box-${index}`);
    const btn = event.currentTarget || event.target;

    if (intensityRenderTimeout) clearTimeout(intensityRenderTimeout);

    if (box.style.display === 'block' || !box.classList.contains('hidden')) {
        box.classList.add('hidden');
        box.style.display = '';
        btn.textContent = '▼ 各地の震度詳細を表示';

        intensityClusterGroup.clearLayers();
        if (!map.hasLayer(markerClusterGroup)) map.addLayer(markerClusterGroup);
        return;
    }

    closeAllIntensityPanels();

    box.classList.remove('hidden');
    box.style.display = 'block';
    btn.textContent = '▲ 閉じる';

    const matchedData = findMatchedP2pQuake(targetEq);

    if (!matchedData || !matchedData.points || matchedData.points.length === 0) {
        box.innerHTML = '<div class="text-rose-500 font-bold">⚠️ 詳細情報が見つかりませんでした</div>';
        return;
    }

    const scaleMap = { 70:'7', 60:'6強', 55:'6弱', 50:'5強', 45:'5弱', 40:'4', 30:'3', 20:'2', 10:'1' };
    const intensityGroups = {};

    matchedData.points.forEach(point => {
        const scaleStr = scaleMap[point.scale];
        if (!scaleStr) return;
        if (!intensityGroups[scaleStr]) intensityGroups[scaleStr] = {};
        if (!intensityGroups[scaleStr][point.pref]) intensityGroups[scaleStr][point.pref] = [];
        intensityGroups[scaleStr][point.pref].push(point.addr);
    });

    const scaleOrder = ['7', '6強', '6弱', '5強', '5弱', '4', '3', '2', '1'];
    let html = '';

    scaleOrder.forEach(scale => {
        if (intensityGroups[scale]) {
            let prefHtml = '';
            for (const [pref, addrs] of Object.entries(intensityGroups[scale])) {
                const areasStr = addrs.join(', ');
                prefHtml += `
                    <div class="flex items-start mb-2 leading-relaxed">
                        <span class="bg-sky-700 text-white text-[11px] py-0.5 rounded-full mr-3 w-[4.5rem] shrink-0 text-center font-bold">
                            ${pref}
                        </span>
                        <span class="text-[13px] text-slate-300">${areasStr}</span>
                    </div>
                `;
            }

            html += `
                <div class="mb-3 border-b border-navy-700 pb-2 last:border-b-0 last:mb-0 last:pb-0">
                    <div class="text-[1.05rem] font-bold mb-2 text-amber-400 border-l-4 border-rose-500 pl-2">
                        震度 ${scale}
                    </div>
                    <div class="pl-2">${prefHtml}</div>
                </div>
            `;
        }
    });

    box.innerHTML = html;

    intensityRenderTimeout = setTimeout(() => {
        if (box.classList.contains('hidden')) return;
        if (map.hasLayer(markerClusterGroup)) {
            map.removeLayer(markerClusterGroup);
        }
        drawIntensityMarkersOnMap(matchedData.points);
    }, 400);
}

// P2P APIの時刻文字列をJSTミリ秒に変換
function parseJstTimeMs(timeStr) {
    if (!timeStr) return NaN;
    const str = String(timeStr).trim();
    if (/[+-]\d{2}:\d{2}|Z$/.test(str)) return new Date(str).getTime();
    return new Date(str.replace(/\//g, '-').replace(' ', 'T') + '+09:00').getTime();
}

// 配列の中から対象地震に一致する DetailScaleを探す
function findMatchedP2pQuake(targetEq, sourceList = p2pApiDataList) {
    if (!targetEq || !Array.isArray(sourceList) || sourceList.length === 0) return null;

    const targetTime = targetEq.timeMs;
    const targetLocation = (targetEq.location || '').trim();
    const targetIntensity = String(targetEq.rawIntensity || '').trim();
    const scaleToRawMap = { 70: '7', 60: '6+', 55: '6-', 50: '5+', 45: '5-', 40: '4', 30: '3', 20: '2', 10: '1' };

    return sourceList.find(apiData => {
        if (!apiData?.earthquake?.hypocenter || !Array.isArray(apiData.points) || apiData.points.length === 0) {
            return false;
        }
        const apiLocation = (apiData.earthquake.hypocenter.name || '').trim();
        if (!apiLocation || !targetLocation) return false;

        const apiTime = parseJstTimeMs(apiData.earthquake.time);
        if (isNaN(apiTime)) return false;

        const timeDiff = Math.abs(apiTime - targetTime);
        const isLocationMatch = apiLocation.includes(targetLocation) || targetLocation.includes(apiLocation);
        const isTimeMatch = (timeDiff <= 120000) || (isLocationMatch && timeDiff <= 600000);
        const apiIntensity = scaleToRawMap[apiData.earthquake.maxScale] || '不明';

        return isTimeMatch && isLocationMatch && (apiIntensity === targetIntensity);
    }) || null;
}

// 事前取得：DetailScale のみ100件取得（余分な速報電文で枠を消費しない）
async function prefetchApiData(skipRedraw = false) {
    try {
        const res = await fetch('https://api.p2pquake.net/v2/jma/quake?quake_type=DetailScale&limit=100', {
            cache: 'no-store'
        });
        if (!res.ok) return false;

        const json = await res.json();
        if (!Array.isArray(json)) return false;

        p2pApiDataList = json;

        if (p2pApiDataList.length > 0) {
            const oldestApi = p2pApiDataList[p2pApiDataList.length - 1];
            const oldestMs = parseJstTimeMs(oldestApi?.earthquake?.time);
            if (!isNaN(oldestMs)) {
                p2pOldestTimeMs = oldestMs - 300000;
            }
        }

        if (!skipRedraw && typeof currentDataList !== 'undefined' && currentDataList.length > 0) {
            showDetail(currentDataList);
        }
        return true;
    } catch (error) {
        console.error("APIの事前取得に失敗しました:", error);
        return false;
    }
}

// 地図上に観測点ごとの震度マーカーを描画する
function drawIntensityMarkersOnMap(points) {
    // 古いマーカーを消す
    intensityClusterGroup.clearLayers();
    
    // クラスターを地図に追加
    if (!map.hasLayer(intensityClusterGroup)) {
        intensityClusterGroup.addTo(map);
    }

    const bounds = L.latLngBounds();

    // 現在選択されている震源地の座標も領域に含める
    if (currentSelectedMarker) {
        bounds.extend(currentSelectedMarker.getLatLng());
    }

    points.forEach(point => {
        const coords = getCoordinates(point.pref, point.addr);

        if (coords) {
            const scaleStr = INTENSITY_SCALE_MAP[point.scale];
            const colorClass = SHINDO_COLORS_NUM[point.scale] || 'bg-gray-500 text-white border-gray-500';
            if (!scaleStr) return;
            
            const intensityIcon = L.divIcon({
                className: 'custom-div-icon',
                html: `<div class="flex justify-center items-center w-6 h-6 rounded-full border border-white font-bold text-sm shadow-[0_2px_4px_rgba(0,0,0,0.5)] ${colorClass}">${scaleStr.replace('強','+').replace('弱','-')}</div>`,
                iconSize: [24, 24],
                iconAnchor: [12, 12]
            });

            const marker = L.marker(coords, { 
                icon: intensityIcon, 
                zIndexOffset: 500,
                customScale: point.scale 
            });

            const locationName = `${point.pref} ${point.addr}`;
            const lat = coords[0];
            const lon = coords[1];

            // stations-viewer.js と同じデザインをベースに、震度の文字色を少し目立たせて追加
            marker.bindPopup(`
                <div style="text-align: center; min-width: 150px;">
                    <strong style="display: block; font-size: 14px; color: #2f3542; margin-bottom: 8px; border-bottom: 2px solid #ced6e0; padding-bottom: 4px;">
                        ${locationName}
                    </strong>
                    <div style="font-size: 14px; font-weight: bold; color: #400b0f; margin-bottom: 6px;">
                        震度 ${scaleStr}
                    </div>
                    <div style="font-size: 12px; color: #57606f; line-height: 1.5;">
                        <div>緯度: <strong>${lat.toFixed(2)}</strong></div>
                        <div>経度: <strong>${lon.toFixed(2)}</strong></div>
                    </div>
                </div>
            `);
            
            // クラスターに追加
            intensityClusterGroup.addLayer(marker);

            // 描画した震度マーカーの座標を領域の箱に含める
            bounds.extend(coords);
        }
    });

    // すべてのマーカーが領域の箱に含まれていれば、地図のズームと位置を自動調整する
    if (bounds.isValid()) {
        map.fitBounds(bounds, {
            padding: [40, 40], // 画面の端ギリギリにならないよう余白(ピクセル)を持たせる
            maxZoom: 9         // 広範囲に震度がない場合に極端にズームしすぎるのを防ぐ
        });
    }
}

// 観測点JSONデータの読み込み
async function loadStationData() {
    try {
        // 保存したJSONファイルを読み込む（ファイル名は適宜合わせてください）
        const res = await fetch('stations.json');
        stationDataList = await res.json();
        console.log("📍 観測点データを読み込みました（計 " + stationDataList.length + " 件）");
    } catch (error) {
        console.error("観測点JSONの読み込みに失敗しました:", error);
    }
}

// APIの地名から、JSONの座標を探し出す魔法の関数
function getCoordinates(apiPref, apiAddr) {
    // 1. APIの「沖縄県」から、コード「47」を逆引きする
    const prefCodeNum = PREF_NAMES.indexOf(apiPref);
    if (prefCodeNum === -1) return null; // 見つからなければ中止
    
    // JSONの pref は文字列（"47"）の場合があるため、文字列に変換しておく
    const prefCodeStr = prefCodeNum.toString();

    // 2. 観測点リストからマッチするものを探す
    const matchedStation = stationDataList.find(station => {
        // 条件A: 都道府県コードが一致しているか（例: "47" === "47" または 47 === 47）
        const isPrefMatch = (station.pref == prefCodeStr);
        
        // 条件B: JSONの名前(石垣市真栄里)に、APIの地名(石垣市)が含まれているか（部分一致）
        const isNameMatch = station.name.includes(apiAddr);

        return isPrefMatch && isNameMatch;
    });

    // 3. 見つかったら、緯度経度を数値にして返す
    if (matchedStation) {
        return [parseFloat(matchedStation.lat), parseFloat(matchedStation.lon)];
    }
    
    return null; // 見つからなかった場合
}

async function initializeApp() {
    await loadStationData(); // 先にJSONを読み込む
    await prefetchApiData(); // 次にP2P地震履歴を読み込む
}

document.addEventListener('DOMContentLoaded', () => {
    // 既存の有感地震用トグル
    const eqToggleBtn = document.getElementById('toggle-earthquake-btn');
    if (eqToggleBtn) {
        eqToggleBtn.addEventListener('change', (e) => {
            isEarthquakesVisible = e.target.checked;
            updateEarthquakeVisibility();
        });
    }
    
    // USGS無感地震用のトグル
    const usgsToggleBtn = document.getElementById('toggle-usgs-btn');
    if (usgsToggleBtn) {
        usgsToggleBtn.addEventListener('change', (e) => {
            if (typeof toggleUsgsSwitch === 'function') {
                toggleUsgsSwitch(e.target.checked);
            }
        });
    }
});

function updateEarthquakeVisibility() {
    if (!isEarthquakesVisible) {
        // OFFになったら、地震に関するすべてのレイヤーを一時的に隠す
        if (map.hasLayer(markerClusterGroup)) map.removeLayer(markerClusterGroup);
        if (typeof currentSelectedMarker !== 'undefined' && currentSelectedMarker && map.hasLayer(currentSelectedMarker)) map.removeLayer(currentSelectedMarker);
        if (typeof intensityClusterGroup !== 'undefined' && map.hasLayer(intensityClusterGroup)) map.removeLayer(intensityClusterGroup);
    } else {
        // ONになったら、現在の操作状況（ステータス）に応じて正しく復元する
        const isIntensityOpen = Array.from(document.querySelectorAll('.intensity-details-container')).some(box => box.style.display === 'block');
        
        if (isIntensityOpen) {
            // 震度詳細パネルが開いている状態なら、赤ピンと震度マーカーだけ復活
            if (typeof currentSelectedMarker !== 'undefined' && currentSelectedMarker && !map.hasLayer(currentSelectedMarker)) map.addLayer(currentSelectedMarker);
            if (typeof intensityClusterGroup !== 'undefined' && !map.hasLayer(intensityClusterGroup)) map.addLayer(intensityClusterGroup);
        } else if (typeof currentSelectedMarker !== 'undefined' && currentSelectedMarker) {
            // 赤ピン（単独選択）状態なら、青ピン群と赤ピンを復活
            if (!map.hasLayer(markerClusterGroup)) map.addLayer(markerClusterGroup);
            if (!map.hasLayer(currentSelectedMarker)) map.addLayer(currentSelectedMarker);
        } else {
            // 何も選択されていなければ、青ピン群のみ復活
            if (!map.hasLayer(markerClusterGroup)) map.addLayer(markerClusterGroup);
        }
    }
}

// ユーザーがサイドパネルで地震をクリックした時に、自動でトグルをONに戻す安全装置
function ensureEarthquakesVisible() {
    const eqToggleBtn = document.getElementById('toggle-earthquake-btn');
    if (eqToggleBtn && !eqToggleBtn.checked) {
        eqToggleBtn.checked = true;
        isEarthquakesVisible = true;
        updateEarthquakeVisibility();
    }
}

// すべての震度詳細パネルを閉じる補助関数
function closeAllIntensityPanels() {
    document.querySelectorAll('[id^="intensity-box-"]').forEach(box => {
        if (!box.classList.contains('hidden')) {
            box.classList.add('hidden');
            box.style.display = '';
            
            const btn = box.parentElement.querySelector('button');
            if (btn && !btn.disabled) { // disabled（期間外ボタン）でない場合のみ書き換え
                btn.textContent = '▼ 各地の震度詳細を表示';
            }
        }
    });
}

window.addEventListener('load', () => {
    initializeApp();
    loadData();
});