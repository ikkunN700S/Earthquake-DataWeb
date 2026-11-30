// ==========================================
// リアルタイム地震情報 受信・ポップアップ機能
// ==========================================

let currentWs = null; 
let wsConnectionTimeoutId = null; // 接続タイムアウト用のタイマー
let lastWsReconnectTime = 0; 
let pollingIntervalId = null; 
let burstPollingIntervalId = null;
let burstTimeoutId = null;
let currentConnectionState = 'offline'; // 現在のステータスを管理
const processedEventIds = new Set(); 
let wsWatchdogTimer = null;

// バックアップ通信が動いていなければ動かす補助関数
async function ensureFallbackRunning() {
    if (!pollingIntervalId && !burstPollingIntervalId) {
        const fetchPromise = fallbackPolling();
        pollingIntervalId = setInterval(fallbackPolling, 60000);
        await fetchPromise; 
    }
}

function updateWebSocketStatus(state) {
    currentConnectionState = state; // ステータスを保持
    let statusEl = document.getElementById('websocket-status-badge');
    
    if (!statusEl) {
        statusEl = document.createElement('div');
        statusEl.id = 'websocket-status-badge';
        statusEl.style.cssText = `
            position: fixed; top: 10px; right: 10px;
            padding: 6px 12px; border-radius: 20px;
            font-size: 12px; font-weight: bold; color: white;
            z-index: 10000; cursor: pointer; user-select: none;
            box-shadow: 0 2px 6px rgba(0,0,0,0.3);
            transition: background-color 0.3s;
        `;

        statusEl.onclick = () => {
            const now = Date.now();
            if (now - lastWsReconnectTime < 10000) {
                const timeLeft = Math.ceil((10000 - (now - lastWsReconnectTime)) / 1000);
                console.log(`短時間での連続アクセスはできません。あと ${timeLeft} 秒お待ちください。`);
                statusEl.style.transform = 'translateX(-5px)';
                setTimeout(() => statusEl.style.transform = 'translateX(5px)', 50);
                setTimeout(() => statusEl.style.transform = 'translateX(0)', 100);
                return;
            }
            lastWsReconnectTime = now;
            statusEl.style.transform = 'scale(0.95)';
            setTimeout(() => statusEl.style.transform = 'scale(1)', 100);

            // 接続試行中またはリアルタイム通信中なら「中断/切断」し、バックアップ通信に切り替える
            if (currentConnectionState === 'connecting' || currentConnectionState === 'realtime') {
                console.log('リアルタイム通信を停止し、手動でバックアップ通信に切り替えます');
                if (currentWs) {
                    currentWs.onclose = null;
                    currentWs.close();
                    currentWs = null;
                }
                if (wsConnectionTimeoutId) clearTimeout(wsConnectionTimeoutId);
                if (wsWatchdogTimer) { clearInterval(wsWatchdogTimer); wsWatchdogTimer = null; }
                
                updateWebSocketStatus('fallback');
                ensureFallbackRunning();
            } else {
                console.log('WebSocketの再接続を手動実行します');
                connectRealtimeAPI();
            }
        };

        document.body.appendChild(statusEl);
    }

    if (state === 'realtime') {
        statusEl.textContent = '🟢 リアルタイム通信中';
        statusEl.style.backgroundColor = 'rgba(46, 213, 115, 0.9)';
    } else if (state === 'fallback') {
        statusEl.textContent = '🟠 バックアップ通信中';
        statusEl.style.backgroundColor = 'rgba(255, 165, 2, 0.9)';
    } else if (state === 'connecting') {
        statusEl.textContent = '🟡 接続試行中...';
        statusEl.style.backgroundColor = 'rgba(255, 211, 42, 0.9)';
    } else if (state === 'offline') {
        statusEl.textContent = '🔴 通信切断・オフライン';
        statusEl.style.backgroundColor = 'rgba(255, 71, 87, 0.9)';
    }
}

// P2PQuakeの時刻文字列（YYYY/MM/DD HH:mm:ss(.SSS)）をミリ秒に変換
function parseP2pTimeMs(timeStr) {
    if (!timeStr) return NaN;
    const jstIso = String(timeStr).trim().replace(/\//g, '-').replace(' ', 'T') + '+09:00';
    return new Date(jstIso).getTime();
}

function processIncomingData(data, source = 'Unknown') {
    // 1. 地震(551)・津波(552)・緊急地震速報(556)以外は即座に無視する（555などを弾く）
    if (data.code !== 551 && data.code !== 552 && data.code !== 556) return;

    // 2. WebSocket(idなし)とREST API(idあり)で一致し、かつ続報・更新報は別キーになるIDを生成
    let eventKey = '';
    if (data.code === 551 && data.earthquake) {
        const issueTime = data.issue?.time || '';
        const issueType = data.issue?.type || '';
        const eqTime = data.earthquake.time || '';
        const hypoName = data.earthquake.hypocenter?.name || '';
        const maxScale = data.earthquake.maxScale ?? '';
        const mag = data.earthquake.hypocenter?.magnitude ?? '';
        const domTsunami = data.earthquake.domesticTsunami || '';
        const forTsunami = data.earthquake.foreignTsunami || '';
        eventKey = `551_${issueTime}_${issueType}_${eqTime}_${hypoName}_${maxScale}_${mag}_${domTsunami}_${forTsunami}`;
    } else if (data.code === 552) {
        const issueTime = data.issue?.time || data.time || '';
        const cancelled = data.cancelled ? '1' : '0';
        const areaSig = Array.isArray(data.areas)
            ? data.areas.map(a => `${a.grade}:${a.name}:${a.immediate ? 1 : 0}`).join('|')
            : '';
        eventKey = `552_${issueTime}_${cancelled}_${areaSig}`;
    } else if (data.code === 556) {
        const issueTime = data.issue?.time || data.time || '';
        const serial = data.issue?.serial || '';
        const cancelled = data.cancelled ? '1' : '0';
        eventKey = `556_${issueTime}_${serial}_${cancelled}`;
    }

    // 3. すでにポップアップ済みのイベントならスキップ
    if (processedEventIds.has(eventKey)) return;

    // 4. REST API経由の過去履歴のみ、発表時刻(issue.time)または配信時刻(data.time)が15分以上前なら弾く
    //    ※WebSocketで今リアルタイムに受信した更新情報や遠地地震は弾かない
    if (source !== 'WebSocket') {
        const refTimeStr = data.issue?.time || data.time;
        const dataTimeMs = parseP2pTimeMs(refTimeStr);
        if (!isNaN(dataTimeMs) && Date.now() - dataTimeMs > 900000) {
            processedEventIds.add(eventKey);
            return;
        }
    }

    // 5. 処理確定ログを出力
    const icon = source === 'WebSocket' ? '⚡' : '🔄';
    console.log(`${icon} [${source}受信] code:${data.code} (${eventKey})`);

    processedEventIds.add(eventKey);
    if (processedEventIds.size > 1000) {
        const firstItem = processedEventIds.values().next().value;
        processedEventIds.delete(firstItem);
    }

    // 6. 種別ごとのポップアップ表示処理
    if (data.code === 551 && data.earthquake) {
        // 第2引数で data.issue も渡し、遠地地震判定や発表時刻表示に対応
        handleEarthquakeEvent(data.earthquake, data.issue);

        // サイドバー用のリスト(p2pApiDataList)の更新（同一地震の続報なら最新データで上書き）
        if (typeof p2pApiDataList !== 'undefined') {
            const existingIdx = p2pApiDataList.findIndex(item =>
                (data.id && item.id === data.id) ||
                (item.earthquake?.time === data.earthquake.time &&
                 item.earthquake?.hypocenter?.name === data.earthquake.hypocenter?.name)
            );
            if (existingIdx !== -1) {
                p2pApiDataList[existingIdx] = data;
            } else {
                p2pApiDataList.unshift(data);
                if (p2pApiDataList.length > 100) p2pApiDataList.pop();
                const oldestApi = p2pApiDataList[p2pApiDataList.length - 1];
                if (oldestApi && oldestApi.earthquake && oldestApi.earthquake.time && typeof p2pOldestTimeMs !== 'undefined') {
                    const oldestMs = parseP2pTimeMs(oldestApi.earthquake.time);
                    if (!isNaN(oldestMs)) {
                        p2pOldestTimeMs = oldestMs - 300000;
                    }
                }
            }
        }
    } else if (data.code === 556 && !data.cancelled) {
        handleEEWEvent(data);
    } else if (data.code === 552) {
        handleTsunamiEvent(data);
    }
}

function showRealtimePopup(title, contentNode, typeClass = '', duration = 60000) {
    const container = document.getElementById('realtime-notification-container');
    if (!container) return;

    container.style.zIndex = '20000';
    if (window.getComputedStyle(container).position === 'static') {
        container.style.position = 'relative';
    }

    const popup = document.createElement('div');
    popup.className = `realtime-popup ${typeClass}`;
    popup.style.position = 'relative';
    popup.style.zIndex = '20000';
    popup.style.userSelect = 'none';
    popup.style.touchAction = 'pan-y';

    // 閉じるボタン
    const closeBtn = document.createElement('div');
    closeBtn.className = 'popup-close-btn';
    closeBtn.style.cssText = 'position: absolute; top: 10px; right: 15px; z-index: 20001; cursor: pointer; font-size: 16px;';
    closeBtn.textContent = '✖';

    // タイトル（textContentで安全に挿入）
    const titleEl = document.createElement('div');
    titleEl.className = 'realtime-popup-title';
    titleEl.style.paddingRight = '20px';
    titleEl.textContent = title;

    // 本文
    const contentEl = document.createElement('div');
    contentEl.className = 'realtime-popup-content';
    if (contentNode instanceof Node) {
        contentEl.appendChild(contentNode);
    } else {
        contentEl.textContent = String(contentNode);
    }

    popup.append(closeBtn, titleEl, contentEl);

    const closePopupWithAnimation = () => {
        const currentTransform = popup.style.transform || 'translateX(0px)';
        const currentOpacity = popup.style.opacity || '1';

        const animation = popup.animate([
            { transform: currentTransform, opacity: currentOpacity },
            { transform: 'translateX(-100%)', opacity: 0 }
        ], {
            duration: 300,
            easing: 'ease-in-out',
            fill: 'forwards'
        });

        animation.onfinish = () => {
            if (popup.parentElement) popup.remove();
        };
    };

    closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        closePopupWithAnimation();
    });

    let startX = 0;
    let currentX = 0;
    let isDragging = false;

    popup.addEventListener('pointerdown', (e) => {
        if (e.target === closeBtn) return;
        startX = e.clientX;
        currentX = startX;
        isDragging = true;
        
        popup.style.transition = 'none'; 
        
        popup.setPointerCapture(e.pointerId); 
    });

    popup.addEventListener('pointermove', (e) => {
        if (!isDragging) return;
        currentX = e.clientX;
        const deltaX = currentX - startX;

        if (deltaX < 0) {
            popup.style.transform = `translateX(${deltaX}px)`;
            popup.style.opacity = 1 - (Math.abs(deltaX) / 150); 
        }
    });

    const endDrag = (e) => {
        if (!isDragging) return;
        isDragging = false;
        let deltaX = currentX - startX;

        if (deltaX < -50) {
            closePopupWithAnimation();
        } else {
            if (deltaX > 0) deltaX = 0;

            const snapBack = popup.animate([
                { transform: `translateX(${deltaX}px)`, opacity: popup.style.opacity || 1 },
                { transform: 'translateX(0px)', opacity: 1 }
            ], {
                duration: 200,
                easing: 'ease-out',
                fill: 'forwards'
            });
            
            snapBack.onfinish = () => {
                popup.style.transform = 'translateX(0px)';
                popup.style.opacity = '1';
                popup.style.transition = ''; 
            };
        }
        popup.releasePointerCapture(e.pointerId);
    };

    popup.addEventListener('pointerup', endDrag);
    popup.addEventListener('pointercancel', endDrag);

    container.prepend(popup);

    if (duration > 0) {
        setTimeout(() => {
            if (popup.parentElement) {
                closePopupWithAnimation();
            }
        }, duration);
    }
}

async function fallbackPolling() {
    try {
        const res = await fetch('https://api.p2pquake.net/v2/history?codes=551&codes=552&codes=556&limit=100');

        if (!res.ok) {
            // WS通信中(🟢)や試行中(🟡)の時は、バッジをエラー(🔴)で上書きしない
            if (currentConnectionState !== 'connecting' && currentConnectionState !== 'realtime') {
                updateWebSocketStatus('offline');
            }
            return;
        }

        // WS通信中(🟢)や試行中(🟡)の時は、バッジをバックアップ(🟠)で上書きしない
        if (currentConnectionState !== 'connecting' && currentConnectionState !== 'realtime') {
            updateWebSocketStatus('fallback');
        }

        const dataList = await res.json();
        for (let i = dataList.length - 1; i >= 0; i--) {
            processIncomingData(dataList[i], 'REST API');
        }
    } catch (error) {
        console.warn("バックアップAPIの取得に失敗しました", error);
        if (currentConnectionState !== 'connecting' && currentConnectionState !== 'realtime') {
            updateWebSocketStatus('offline');
        }
    }
}

async function connectRealtimeAPI() {
    if (currentWs) {
        currentWs.onclose = null; 
        currentWs.close();
        currentWs = null;
    }
    if (wsConnectionTimeoutId) {
        clearTimeout(wsConnectionTimeoutId);
        wsConnectionTimeoutId = null;
    }
    // 既存のウォッチドッグタイマーをリセット
    if (typeof wsWatchdogTimer !== 'undefined' && wsWatchdogTimer) {
        clearInterval(wsWatchdogTimer);
        wsWatchdogTimer = null;
    }

    updateWebSocketStatus('connecting');
    
    // 接続試行中もバックアップ通信（60秒ごとの履歴取得）を裏で回しておく
    await ensureFallbackRunning();

    if (currentConnectionState === 'fallback') return;

    currentWs = new WebSocket('wss://api.p2pquake.net/v2/ws');

    wsConnectionTimeoutId = setTimeout(() => {
        if (currentWs && currentWs.readyState !== WebSocket.OPEN) {
            console.warn('WebSocket接続タイムアウト。バックアップ通信へ切り替えます');
            currentWs.onclose = null; 
            currentWs.close();
            currentWs = null;
            
            updateWebSocketStatus('fallback');
            ensureFallbackRunning();
        }
    }, 5000);

    currentWs.onopen = () => {
        console.log('リアルタイム地震速報サーバーに接続しました');
        updateWebSocketStatus('realtime'); 
        
        if (wsConnectionTimeoutId) clearTimeout(wsConnectionTimeoutId);

        wsWatchdogTimer = setInterval(() => {
            console.log('通信経路維持のためWebSocketをリフレッシュします');
            connectRealtimeAPI();
        }, 300000);
    };

    currentWs.onmessage = (event) => {
        try {
            const data = JSON.parse(event.data);
            processIncomingData(data, 'WebSocket'); 
        } catch (e) {
            console.error('WebSocketデータの解析エラー:', e, event.data);
        }
    };

    currentWs.onclose = () => {
        updateWebSocketStatus('fallback');
        if (wsConnectionTimeoutId) clearTimeout(wsConnectionTimeoutId);
        if (typeof wsWatchdogTimer !== 'undefined' && wsWatchdogTimer) clearInterval(wsWatchdogTimer);

        if (pollingIntervalId) { clearInterval(pollingIntervalId); pollingIntervalId = null; }
        if (burstPollingIntervalId) { clearInterval(burstPollingIntervalId); burstPollingIntervalId = null; }
        if (burstTimeoutId) { clearTimeout(burstTimeoutId); burstTimeoutId = null; }

        console.log('バックアップ通信を行います(3分間は10秒間隔)');

        fallbackPolling();
        burstPollingIntervalId = setInterval(fallbackPolling, 10000);

        burstTimeoutId = setTimeout(() => {
            console.log('通常バックアップ通信に切り替えます');
            clearInterval(burstPollingIntervalId);
            burstPollingIntervalId = null;
            pollingIntervalId = setInterval(fallbackPolling, 60000);
        }, 180000);
    };

    currentWs.onerror = (error) => {
        console.error('WebSocket エラー:', error);
    };
}

function handleEarthquakeEvent(eq, issue = null) {
    if (!eq) return;

    const isForeign = issue?.type === 'Foreign';
    const time = eq.time ? eq.time.replace(/:\d{2}$/, '') : '不明';
    const issueTime = issue?.time ? issue.time.replace(/:\d{2}$/, '') : '';
    const name = (eq.hypocenter && eq.hypocenter.name) ? eq.hypocenter.name : '震源調査中';
    const scaleNum = eq.maxScale;

    const scaleMap = { 70:'7', 60:'6強', 55:'6弱', 50:'5強', 45:'5弱', 40:'4', 30:'3', 20:'2', 10:'1' };
    const scaleStr = scaleMap[scaleNum] || (scaleNum === -1 ? (isForeign ? '国内震度なし' : '調査中') : '不明');

    let magnitude = "不明";
    if (eq.hypocenter && typeof eq.hypocenter.magnitude === 'number' && eq.hypocenter.magnitude !== -1) {
        magnitude = `M${eq.hypocenter.magnitude.toFixed(1)}`;
    } else if (eq.hypocenter && eq.hypocenter.magnitude === -1) {
        magnitude = "調査中";
    }

    let depthStr = "不明";
    if (eq.hypocenter) {
        if (eq.hypocenter.depth === 0) {
            depthStr = "ごく浅い";
        } else if (eq.hypocenter.depth > 0) {
            depthStr = `約${eq.hypocenter.depth}km`;
        } else if (eq.hypocenter.depth === -1) {
            depthStr = isForeign ? "不明" : "調査中";
        }
    }

    let typeClass = '';
    if (scaleNum >= 45 || eq.domesticTsunami === 'Warning') {
        typeClass = 'intensity-high';
    } else if (scaleNum >= 30 || eq.domesticTsunami === 'Watch' || eq.domesticTsunami === 'NonEffective') {
        typeClass = 'intensity-mid';
    }

    const fragment = document.createDocumentFragment();

    const nameEl = document.createElement('strong');
    nameEl.textContent = name;
    fragment.append(
        nameEl,
        isForeign ? ' を震源とする遠地地震がありました。' : ' を震源とする地震がありました。',
        document.createElement('br')
    );

    if (isForeign && scaleNum === -1) {
        const magEl = document.createElement('strong');
        magEl.style.fontSize = '18px';
        magEl.textContent = magnitude;
        fragment.append('規模: ', magEl, ` (深さ: ${depthStr})`, document.createElement('br'));
    } else {
        const scaleEl = document.createElement('strong');
        scaleEl.style.fontSize = '18px';
        scaleEl.textContent = scaleStr;
        fragment.append('最大震度: ', scaleEl, ` (規模: ${magnitude}， 深さ: ${depthStr})`, document.createElement('br'));
    }

    // 日本国内への津波情報（P2PQuake v2 API正式値に対応）
    const domesticTsunamiConfig = {
        Warning:        { text: '⚠️ 津波警報等発表中', className: 'tsunami-warning-text' },
        Watch:          { text: '⚠️ 津波注意報発表中', color: '#ffa502', bold: true },
        Checking:       { text: '⚠️ 津波の有無を調査中', color: '#ffa502' },
        NonEffective:   { text: '🌊 津波予報（若干の海面変動あり・被害の心配なし）', color: '#2ed573', bold: true },
        NonDestructive: { text: '🌊 津波予報（若干の海面変動あり・被害の心配なし）', color: '#2ed573', bold: true },
        None:           { text: isForeign ? '日本への津波の心配なし' : '津波の心配なし', color: '#a4b0be' },
        Unknown:        { text: '津波の影響は不明', color: '#a4b0be' }
    }[eq.domesticTsunami];

    if (domesticTsunamiConfig) {
        const tsunamiEl = document.createElement('div');
        if (domesticTsunamiConfig.className) {
            tsunamiEl.className = domesticTsunamiConfig.className;
        } else {
            tsunamiEl.style.color = domesticTsunamiConfig.color;
            tsunamiEl.style.marginTop = '5px';
            if (domesticTsunamiConfig.bold) tsunamiEl.style.fontWeight = 'bold';
        }
        tsunamiEl.textContent = domesticTsunamiConfig.text;
        fragment.append(tsunamiEl);
    }

    // 海外での津波の可能性（遠地地震向け）
    const foreignTsunamiConfig = {
        WarningPacificWide: { text: '🌍 海外津波: 太平洋の広域で津波の可能性', color: '#ff6b81' },
        WarningPacific:     { text: '🌍 海外津波: 太平洋で津波の可能性', color: '#ff6b81' },
        WarningIndianWide:  { text: '🌍 海外津波: インド洋の広域で津波の可能性', color: '#ff6b81' },
        WarningIndian:      { text: '🌍 海外津波: インド洋で津波の可能性', color: '#ff6b81' },
        WarningNearby:      { text: '🌍 海外津波: 震源近傍で津波の可能性', color: '#ffa502' },
        Potential:          { text: '🌍 海外津波: 津波発生の可能性あり', color: '#ffa502' },
        NonEffectiveNearby: { text: '🌍 海外津波: 震源近傍で小さな津波の可能性（被害なし）', color: '#2ed573' },
        Checking:           { text: '🌍 海外津波: 調査中', color: '#ffa502' }
    }[eq.foreignTsunami];

    if (foreignTsunamiConfig) {
        const foreignEl = document.createElement('div');
        foreignEl.style.cssText = `color: ${foreignTsunamiConfig.color}; margin-top: 3px; font-size: 12px;`;
        foreignEl.textContent = foreignTsunamiConfig.text;
        fragment.append(foreignEl);
    }

    const timeEl = document.createElement('span');
    timeEl.style.cssText = 'font-size: 11px; color: #a4b0be; margin-top: 4px; display: block;';
    timeEl.textContent = issueTime
        ? `発生時刻: ${time} / 発表: ${issueTime}`
        : `発生時刻: ${time}`;
    fragment.append(timeEl);

    let displayTime = 60000;
    if (scaleNum >= 45 || eq.domesticTsunami === 'Warning' || eq.domesticTsunami === 'Watch') {
        displayTime = 0;
    }

    const popupTitle = isForeign ? '🌏 遠地地震に関する情報' : '地震情報 (速報)';
    showRealtimePopup(popupTitle, fragment, typeClass, displayTime);
}

function handleEEWEvent(eew) {
    const areaName = eew.earthquake?.hypocenter?.name || '不明な地域';

    const fragment = document.createDocumentFragment();
    const areaEl = document.createElement('strong');
    areaEl.textContent = areaName;
    fragment.append(areaEl, ' 付近で地震発生。', document.createElement('br'), '強い揺れに警戒してください！');

    showRealtimePopup('⚠️ 緊急地震速報 (警報)', fragment, 'eew-alert', 0);
}

function handleTsunamiEvent(data) {
    if (data.cancelled) {
        showRealtimePopup('🌊 津波情報', '津波警報・注意報はすべて解除されました。', '', 0);
        return;
    }

    if (!data.areas || data.areas.length === 0) {
        const fragment = document.createDocumentFragment();
        const leadEl = document.createElement('strong');
        leadEl.style.cssText = 'color: #ffda79; font-size: 16px;';
        leadEl.textContent = '津波警報・注意報が発表されました。';
        fragment.append(leadEl, document.createElement('br'), '海岸や川の河口付近から直ちに離れてください！');

        showRealtimePopup('🌊 津波情報', fragment, 'tsunami-alert', 0);
        return;
    }

    // P2PQuake v2 APIでは Watch が「津波注意報」
    const gradeMap = {
        'MajorWarning': { label: '大津波警報', color: '#da0eb5', bg: 'rgba(255, 71, 87, 0.2)' },
        'Warning':      { label: '津波警報',   color: '#ff556f', bg: 'rgba(255, 107, 129, 0.2)' },
        'Watch':        { label: '津波注意報', color: '#ffa502', bg: 'rgba(255, 165, 2, 0.2)' },
        'Advisory':     { label: '津波注意報', color: '#ffa502', bg: 'rgba(255, 165, 2, 0.2)' },
        'Unknown':      { label: '津波情報',   color: '#2ed573', bg: 'rgba(46, 213, 115, 0.2)' }
    };

    const fragment = document.createDocumentFragment();
    fragment.append('海岸や川の河口付近から直ちに離れてください！', document.createElement('br'));

    const areaListEl = document.createElement('div');
    areaListEl.style.cssText = 'margin-top: 10px; font-size: 13px;';

    data.areas.forEach(area => {
        const gradeInfo = gradeMap[area.grade] || { label: '不明', color: '#fff', bg: 'transparent' };

        const rowEl = document.createElement('div');
        rowEl.style.cssText = `margin-bottom: 4px; padding: 4px; background: ${gradeInfo.bg}; border-left: 3px solid ${gradeInfo.color};`;

        const labelEl = document.createElement('strong');
        labelEl.style.cssText = `color: ${gradeInfo.color}; display: inline-block; width: 80px;`;
        labelEl.textContent = gradeInfo.label;
        rowEl.append(labelEl, ' ');

        if (area.immediate) {
            const immEl = document.createElement('span');
            immEl.style.cssText = 'color: #ff4757; font-weight: bold;';
            immEl.textContent = '[到達中]';
            rowEl.append(immEl, ' ');
        }

        rowEl.append(document.createTextNode(area.name || ''));
        areaListEl.append(rowEl);
    });

    fragment.append(areaListEl);

    const issueEl = document.createElement('span');
    issueEl.style.cssText = 'font-size: 11px; color: #ced6e0; display: block; margin-top: 8px;';
    const sourceText = data.issue?.source || '気象庁';
    const rawTime = data.issue?.time || data.time;
    const timeText = rawTime ? rawTime.replace(/:\d{2}$/, '') : '不明';
    issueEl.textContent = `発表: ${sourceText} (${timeText})`;
    fragment.append(issueEl);

    showRealtimePopup('🌊 津波警報・注意報', fragment, 'tsunami-alert', 0);
}

document.addEventListener('DOMContentLoaded', () => {
    if (!document.getElementById('realtime-notification-container')) {
        const container = document.createElement('div');
        container.id = 'realtime-notification-container';
        container.className = 'realtime-notification-container';
        document.body.appendChild(container);
    }

    connectRealtimeAPI();

    checkSpecialAdvisoriesOnLoad();
});

// CSV URLを設定
const ADVISORY_CSV_URL = 'https://docs.google.com/spreadsheets/d/e/2PACX-1vSn6ZKPAr4mlAX68W1UVmp8wchoAn2qz2yUhCuIop_oI015bBHQPRL9iqZvUB6fAfQbKwWQ5X0QVKYZ/pub?gid=2032210933&single=true&output=csv';
// 「発表中」の情報を有効とみなす期間（7日間）
const ADVISORY_VALID_MS = 7 * 24 * 60 * 60 * 1000;

// セル内改行・カンマ・ダブルクォートに対応したCSVパーサー
function parseAdvisoryCsv(text) {
    const cleanText = text.replace(/^\uFEFF/, ''); // BOM除去
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;

    for (let i = 0; i < cleanText.length; i++) {
        const char = cleanText[i];
        const nextChar = cleanText[i + 1];

        if (inQuotes) {
            if (char === '"' && nextChar === '"') {
                field += '"';
                i++;
            } else if (char === '"') {
                inQuotes = false;
            } else {
                field += char;
            }
        } else {
            if (char === '"') {
                inQuotes = true;
            } else if (char === ',') {
                row.push(field);
                field = '';
            } else if (char === '\r' && nextChar === '\n') {
                row.push(field);
                rows.push(row);
                row = [];
                field = '';
                i++;
            } else if (char === '\n' || char === '\r') {
                row.push(field);
                rows.push(row);
                row = [];
                field = '';
            } else {
                field += char;
            }
        }
    }

    if (field.length > 0 || row.length > 0) {
        row.push(field);
        rows.push(row);
    }

    return rows.filter(r => r.some(cell => cell.trim() !== ''));
}

// ISO形式・スプレッドシート変換後形式の両方を安全にDate化する補助関数
function parseAdvisoryDate(timeStr) {
    if (!timeStr) return null;
    const trimmed = timeStr.trim();
    let date = new Date(trimmed);
    if (!isNaN(date.getTime())) return date;

    const normalized = trimmed.replace(/\//g, '-').replace(' ', 'T') + '+09:00';
    date = new Date(normalized);
    return isNaN(date.getTime()) ? null : date;
}

async function checkSpecialAdvisoriesOnLoad() {
    if (!ADVISORY_CSV_URL || ADVISORY_CSV_URL.includes('ここに公開した')) return;

    try {
        const separator = ADVISORY_CSV_URL.includes('?') ? '&' : '?';
        const res = await fetch(`${ADVISORY_CSV_URL}${separator}_=${Date.now()}`);
        if (!res.ok) return;

        const csvText = await res.text();
        const rows = parseAdvisoryCsv(csvText);
        if (rows.length === 0) return;

        // 種別ID（nankai / hokkaido）ごとに「最も新しい1件」だけを抽出
        const latestById = new Map();

        for (const cols of rows) {
            if (cols.length < 6) continue;

            const timeStr = cols[0].trim();
            const id = cols[1].trim();
            const status = cols[3].trim();
            const title = cols[4].trim();
            const content = cols[5].trim();

            if (!id || !timeStr) continue;

            const dateObj = parseAdvisoryDate(timeStr);
            const timestamp = dateObj ? dateObj.getTime() : 0;

            const existing = latestById.get(id);
            if (!existing || timestamp > existing.timestamp) {
                latestById.set(id, { timeStr, dateObj, timestamp, id, status, title, content });
            }
        }

        const nowMs = Date.now();

        latestById.forEach(data => {
            if (data.status !== '発表中') return;
            if (data.timestamp > 0 && nowMs - data.timestamp > ADVISORY_VALID_MS) return;

            const formattedTime = data.dateObj
                ? data.dateObj.toLocaleString('ja-JP', {
                    timeZone: 'Asia/Tokyo',
                    year: 'numeric',
                    month: '2-digit',
                    day: '2-digit',
                    hour: '2-digit',
                    minute: '2-digit'
                })
                : data.timeStr.substring(0, 16).replace('T', ' ');

            const fragment = document.createDocumentFragment();

            const warnEl = document.createElement('strong');
            warnEl.style.cssText = 'color: #ff4757; font-size: 15px;';
            warnEl.textContent = '⚠️ 地震に関する重大な情報が発表されています';
            fragment.append(warnEl, document.createElement('br'));

            const titleEl = document.createElement('span');
            titleEl.style.cssText = 'font-size: 14px; font-weight: bold; margin-top: 5px; display: block;';
            titleEl.textContent = data.title;
            fragment.append(titleEl);

            const bodyEl = document.createElement('div');
            bodyEl.style.cssText = 'font-size: 12px; color: #f1f2f6; margin-top: 6px; padding: 8px; background: rgba(0,0,0,0.3); border-radius: 4px; line-height: 1.5; max-height: 150px; overflow-y: auto; border: 1px solid rgba(255, 71, 87, 0.3); white-space: pre-wrap;';
            bodyEl.textContent = data.content;
            fragment.append(bodyEl);

            const metaEl = document.createElement('span');
            metaEl.style.cssText = 'font-size: 11px; color: #ced6e0; display: block; margin-top: 8px;';
            metaEl.textContent = `発表: 気象庁 (${formattedTime})`;
            fragment.append(metaEl);

            showRealtimePopup('地震に関する臨時情報', fragment, 'nankai-alert', 0);
        });
    } catch (error) {
        console.warn("臨時情報の確認に失敗しました", error);
    }
}