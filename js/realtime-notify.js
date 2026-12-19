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

// コンテナのスクロール設定とタッチ透過状態を同期する補助関数
function syncNotificationContainerState(container) {
    if (!container) return;
    const hasPopup = container.children.length > 0;
    container.style.pointerEvents = hasPopup ? 'auto' : 'none';
}

function showRealtimePopup(title, contentNode, typeClass = '', duration = 60000, popupTag = '') {
    const container = document.getElementById('realtime-notification-container');
    if (!container) return;

    // 実機スマホで確実に縦スクロールできるようコンテナ側スタイルを保証
    container.style.zIndex = '20000';
    container.style.overflowY = 'auto';
    container.style.maxHeight = 'calc(100vh - 40px)';
    container.style.maxHeight = 'calc(100dvh - 40px)'; // 対応端末ではアドレスバー考慮の高さで上書き
    container.style.overscrollBehavior = 'contain';
    container.style.touchAction = 'pan-y';
    container.style.webkitOverflowScrolling = 'touch';

    const popup = document.createElement('div');
    popup.className = `realtime-popup ${typeClass}`;
    if (popupTag) popup.dataset.popupTag = popupTag;
    popup.style.position = 'relative';
    popup.style.zIndex = '20000';
    popup.style.userSelect = 'none';
    popup.style.touchAction = 'pan-y';
    // カード自体が親コンテナの縦スクロールを奪わないよう2重スクロールを解除
    popup.style.maxHeight = 'none';
    popup.style.overflowY = 'visible';

    // 閉じるボタン
    const closeBtn = document.createElement('div');
    closeBtn.className = 'popup-close-btn';
    closeBtn.style.cssText = 'position: absolute; top: 10px; right: 15px; z-index: 20001; cursor: pointer; font-size: 16px;';
    closeBtn.textContent = '✖';

    // タイトル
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
            if (popup.parentElement) {
                popup.remove();
                syncNotificationContainerState(container);
            }
        };
    };

    closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        closePopupWithAnimation();
    });

    let startX = 0;
    let startY = 0;
    let currentX = 0;
    let isPointerDown = false;
    let swipeDirection = null; // null: 未確定, 'horizontal': 横スワイプ, 'vertical': 縦スクロール

    popup.addEventListener('pointerdown', (e) => {
        if (e.target === closeBtn) return;
        startX = e.clientX;
        startY = e.clientY;
        currentX = startX;
        isPointerDown = true;
        swipeDirection = null;
    });

    popup.addEventListener('pointermove', (e) => {
        if (!isPointerDown || swipeDirection === 'vertical') return;

        const deltaX = e.clientX - startX;
        const deltaY = e.clientY - startY;

        if (!swipeDirection) {
            // 10px未満の微動は無視
            if (Math.abs(deltaX) < 10 && Math.abs(deltaY) < 10) return;

            // 横方向が明確に大きい（18px以上かつ縦の1.5倍以上、かつ左方向）ときだけ横スワイプ開始
            if (deltaX < -18 && Math.abs(deltaX) > Math.abs(deltaY) * 1.5) {
                swipeDirection = 'horizontal';
                popup.style.transition = 'none';
                if (!popup.hasPointerCapture(e.pointerId)) {
                    popup.setPointerCapture(e.pointerId);
                }
            } else if (Math.abs(deltaY) >= 10) {
                // 縦方向の動きが出たら即座にブラウザのネイティブスクロールへ譲る
                swipeDirection = 'vertical';
                return;
            } else {
                return;
            }
        }

        currentX = e.clientX;
        if (deltaX < 0) {
            popup.style.transform = `translateX(${deltaX}px)`;
            popup.style.opacity = String(Math.max(0, 1 - (Math.abs(deltaX) / 150)));
        }
    });

    const endDrag = (e) => {
        if (!isPointerDown) return;
        isPointerDown = false;

        const wasHorizontal = swipeDirection === 'horizontal';
        swipeDirection = null;

        if (popup.hasPointerCapture(e.pointerId)) {
            popup.releasePointerCapture(e.pointerId);
        }

        if (!wasHorizontal) return;

        let deltaX = currentX - startX;

        if (deltaX < -50) {
            closePopupWithAnimation();
        } else {
            if (deltaX > 0) deltaX = 0;

            const snapBack = popup.animate([
                { transform: `translateX(${deltaX}px)`, opacity: popup.style.opacity || '1' },
                { transform: 'translateX(0px)', opacity: '1' }
            ], {
                duration: 200,
                easing: 'ease-out'
            });

            snapBack.onfinish = () => {
                popup.style.transform = 'translateX(0px)';
                popup.style.opacity = '1';
                popup.style.transition = '';
            };
        }
    };

    popup.addEventListener('pointerup', endDrag);
    popup.addEventListener('pointercancel', endDrag);

    container.prepend(popup);
    syncNotificationContainerState(container);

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
        WarningPacificWide: { text: '海外津波: 太平洋の広域で津波の可能性', color: '#ff6b81' },
        WarningPacific:     { text: '海外津波: 太平洋で津波の可能性', color: '#ff6b81' },
        WarningIndianWide:  { text: '海外津波: インド洋の広域で津波の可能性', color: '#ff6b81' },
        WarningIndian:      { text: '海外津波: インド洋で津波の可能性', color: '#ff6b81' },
        WarningNearby:      { text: '海外津波: 震源近傍で津波の可能性', color: '#ffa502' },
        Potential:          { text: '海外津波: 津波発生の可能性あり', color: '#ffa502' },
        NonEffectiveNearby: { text: '海外津波: 震源近傍で小さな津波の可能性（被害なし）', color: '#2ed573' },
        Checking:           { text: '海外津波: 調査中', color: '#ffa502' }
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
        ? `発生時刻: ${time} | 発表: ${issueTime}`
        : `発生時刻: ${time}`;
    fragment.append(timeEl);

    let displayTime = 60000;
    if (scaleNum >= 45 || eq.domesticTsunami === 'Warning' || eq.domesticTsunami === 'Watch') {
        displayTime = 0;
    }

    const popupTitle = isForeign ? '遠地地震に関する情報' : '地震情報 (速報)';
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

    checkTsunamiCsvOnLoad();
    checkSpecialAdvisoriesOnLoad();

    // テスト用
    spawnScrollTestPopups();
});

// テスト関数
function spawnScrollTestPopups() {
    const pad = n => String(n).padStart(2, '0');
    const now = new Date();
    const nowStr = `${now.getFullYear()}/${pad(now.getMonth() + 1)}/${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;

    // 1. 地震ポップアップ 6件（自動消去されない震度5弱・6弱）
    const sampleAreas = ['静岡県中部', '愛知県東部', '紀伊水道', '日向灘', '能登半島沖', '千葉県東方沖'];
    sampleAreas.forEach((area, i) => {
        handleEarthquakeEvent({
            time: nowStr,
            maxScale: i % 2 === 0 ? 45 : 55,
            domesticTsunami: i === 0 ? 'Warning' : 'None',
            hypocenter: { name: `[テスト${i + 1}] ${area}`, magnitude: 5.2 + i * 0.3, depth: 10 + i * 10 }
        });
    });

    // 2. 緊急地震速報 1件
    handleEEWEvent({
        earthquake: { hypocenter: { name: '[テスト7] 東海道南方沖' } }
    });

    // 3. 地域リスト・解説付きの津波情報 1件
    if (typeof renderTsunamiCsvPopup === 'function') {
        const manyAreas = Array.from({ length: 15 }, (_, i) => ({
            name: `テスト沿岸地域 ${i + 1}`,
            grade: i < 2 ? 'MajorWarning' : i < 6 ? 'Warning' : 'Watch',
            maxHeight: i < 2 ? '５ｍ' : i < 6 ? '３ｍ' : '１ｍ',
            arrivalTime: now.toISOString(),
            condition: i === 0 ? 'ただちに津波来襲と予測' : ''
        }));
        renderTsunamiCsvPopup({
            reportTimeStr: now.toISOString(),
            reportDateObj: now,
            overallStatus: '大津波警報',
            validDateObj: null,
            headline: '[テスト8] 大津波警報・津波警報を発表しました。',
            areasJson: JSON.stringify(manyAreas),
            eqOriginTime: now.toISOString(),
            eqAreaName: '南海トラフ付近',
            eqMagnitude: '8.2',
            eqDepth: '10',
            comment: '直ちに高台へ避難してください。\n［予想される津波の高さの解説］\n予想される津波が高いほど、より甚大な被害が生じます。\n10m超：巨大な津波が襲い壊滅的な被害が生じる。'
        });
    }

    // 4. ダミーポップアップ 2件（合計10件）
    for (let i = 9; i <= 10; i++) {
        showRealtimePopup(
            `スクロール検証用ポップアップ #${i}`,
            `スマホ実機での縦スクロールと左スワイプ消去を確認するためのダミー通知（${i}件目）です。`,
            i === 10 ? 'nankai-alert' : 'intensity-mid',
            0
        );
    }
}
// テスト関数ここまで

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

// 定例などの「南海トラフ地震関連解説情報」を表示する期間（48時間）
const ADVISORY_KAISETSU_VALID_MS = 48 * 60 * 60 * 1000;
// 気象庁 南海トラフ地震情報 公式ページ
const JMA_NANKAI_PAGE_URL = 'https://www.jma.go.jp/bosai/nteq/';

async function checkSpecialAdvisoriesOnLoad() {
    if (!ADVISORY_CSV_URL || ADVISORY_CSV_URL.includes('ここに公開した')) return;

    try {
        const separator = ADVISORY_CSV_URL.includes('?') ? '&' : '?';
        const res = await fetch(`${ADVISORY_CSV_URL}${separator}_=${Date.now()}`);
        if (!res.ok) return;

        const csvText = await res.text();
        const rows = parseAdvisoryCsv(csvText);
        // 再取得時に既存の臨時情報ポップアップをクリア
        document.querySelectorAll('#realtime-notification-container .realtime-popup[data-popup-tag="csv-advisory"]')
            .forEach(el => el.remove());

        if (rows.length === 0) return;

        // 種別ID（nankai / nankai_kaisetsu / hokkaido）ごとに最も新しい1件だけを抽出
        const latestById = new Map();

        for (const cols of rows) {
            if (cols.length < 6) continue;

            const timeStr = cols[0].trim();
            const rawId = cols[1].trim();
            const status = cols[3].trim();
            const title = cols[4].trim();
            const content = cols[5].trim();

            if (!rawId || !timeStr) continue;

            // 改修前に id='nankai' で保存された関連解説情報も自動で別枠扱いする
            const id = title.includes('関連解説情報') ? 'nankai_kaisetsu' : rawId;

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

            const isKaisetsu = data.id === 'nankai_kaisetsu';
            const validLimitMs = isKaisetsu ? ADVISORY_KAISETSU_VALID_MS : ADVISORY_VALID_MS;

            // 有効期限を過ぎた情報は表示終了とする
            if (data.timestamp > 0 && nowMs - data.timestamp > validLimitMs) return;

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

            // 見出し（関連解説情報は緑系、臨時情報は赤系）
            const warnEl = document.createElement('strong');
            warnEl.style.cssText = isKaisetsu
                ? 'color: #2ed573; font-size: 14px;'
                : 'color: #ff4757; font-size: 15px;';
            warnEl.textContent = isKaisetsu
                ? '南海トラフ地震に関する定例・解説情報が発表されました'
                : '⚠️ 地震に関する重大な情報が発表されています';
            fragment.append(warnEl, document.createElement('br'));

            const titleEl = document.createElement('span');
            titleEl.style.cssText = 'font-size: 14px; font-weight: bold; margin-top: 5px; display: block;';
            titleEl.textContent = data.title;
            fragment.append(titleEl);

            const bodyBorderColor = isKaisetsu
                ? 'rgba(46, 213, 115, 0.35)'
                : 'rgba(255, 71, 87, 0.3)';
            const bodyEl = document.createElement('div');
            bodyEl.style.cssText = `font-size: 12px; color: #f1f2f6; margin-top: 6px; padding: 8px; background: rgba(0,0,0,0.3); border-radius: 4px; line-height: 1.5; max-height: min(260px, 40dvh); overflow-y: auto; border: 1px solid ${bodyBorderColor}; white-space: pre-wrap;`;
            bodyEl.textContent = data.content;
            bodyEl.addEventListener('pointerdown', (e) => e.stopPropagation());
            fragment.append(bodyEl);

            // 下部フッター行（左: 発表日時 / 右下: 気象庁ページリンク）
            const footerEl = document.createElement('div');
            footerEl.style.cssText = 'display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 8px; font-size: 11px;';

            const metaEl = document.createElement('span');
            metaEl.style.color = '#ced6e0';
            metaEl.textContent = `発表: 気象庁 (${formattedTime})`;
            footerEl.append(metaEl);

            // 南海トラフ関連（定例解説・臨時情報）の場合は右下に気象庁公式リンクを配置
            if (data.id === 'nankai_kaisetsu' || data.id === 'nankai') {
                const linkEl = document.createElement('a');
                linkEl.href = JMA_NANKAI_PAGE_URL;
                linkEl.target = '_blank';
                linkEl.rel = 'noopener noreferrer';
                linkEl.style.cssText = `color: ${isKaisetsu ? '#2ed573' : '#70a1ff'}; text-decoration: underline; font-weight: bold; white-space: nowrap; cursor: pointer;`;
                linkEl.textContent = '気象庁ページで詳細を見る ↗';
                linkEl.addEventListener('pointerdown', (e) => e.stopPropagation());
                footerEl.append(linkEl);
            }

            fragment.append(footerEl);

            const popupTitle = isKaisetsu
                ? '南海トラフ地震関連解説情報'
                : '地震に関する臨時情報';
            const typeClass = isKaisetsu ? '' : 'nankai-alert';

            showRealtimePopup(popupTitle, fragment, typeClass, 0, 'csv-advisory');
        });
    } catch (error) {
        console.warn("臨時情報の確認に失敗しました", error);
    }
}

// ==========================================
// 津波情報CSV（GAS収集データ）の読み込み・ポップアップ表示
// ==========================================
// ウェブに公開した「津波情報」シートのCSV URLを設定
const TSUNAMI_CSV_URL = 'https://docs.google.com/spreadsheets/d/e/2PACX-1vSn6ZKPAr4mlAX68W1UVmp8wchoAn2qz2yUhCuIop_oI015bBHQPRL9iqZvUB6fAfQbKwWQ5X0QVKYZ/pub?gid=1897342367&single=true&output=csv';
// 有効期限(ValidDateTime)が空欄の警報・注意報に対する安全用フォールバック期限（24時間）
const TSUNAMI_FALLBACK_VALID_MS = 24 * 60 * 60 * 1000;

function formatTsunamiDateTime(dateObj, fallbackStr = '') {
    if (dateObj && !isNaN(dateObj.getTime())) {
        return dateObj.toLocaleString('ja-JP', {
            timeZone: 'Asia/Tokyo',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit'
        });
    }
    return fallbackStr ? fallbackStr.substring(0, 16).replace('T', ' ') : '不明';
}

function formatTsunamiTimeOnly(timeStr) {
    const dateObj = parseAdvisoryDate(timeStr);
    if (dateObj && !isNaN(dateObj.getTime())) {
        return dateObj.toLocaleTimeString('ja-JP', {
            timeZone: 'Asia/Tokyo',
            hour: '2-digit',
            minute: '2-digit'
        });
    }
    return '';
}

async function checkTsunamiCsvOnLoad() {
    if (!TSUNAMI_CSV_URL || TSUNAMI_CSV_URL.includes('ここに公開した')) return;

    try {
        const separator = TSUNAMI_CSV_URL.includes('?') ? '&' : '?';
        const res = await fetch(`${TSUNAMI_CSV_URL}${separator}_=${Date.now()}`);
        if (!res.ok) return;

        const csvText = await res.text();
        const rows = parseAdvisoryCsv(csvText);
        // 再取得に既存の津波ポップアップをクリア
        document.querySelectorAll('#realtime-notification-container .realtime-popup[data-popup-tag="csv-tsunami"]')
            .forEach(el => el.remove());

        if (rows.length === 0) return;

        // EventID（B列）ごとに最も発表日時（A列）が新しい1件だけを抽出
        const latestByEventId = new Map();

        for (const cols of rows) {
            // 列構成: [0]発表日時, [1]EventID, [2]全体ステータス, [3]有効期限, [4]見出し,
            //        [5]対象地域JSON, [6]地震発生時刻, [7]震源地, [8]M, [9]深さ, [10]コメント, [11]詳細XML
            if (cols.length < 6) continue;

            const reportTimeStr = (cols[0] || '').trim();
            const eventId = (cols[1] || '').trim() || reportTimeStr;
            const overallStatus = (cols[2] || '').trim();
            const validTimeStr = (cols[3] || '').trim();
            const headline = (cols[4] || '').trim();
            const areasJson = (cols[5] || '').trim();
            const eqOriginTime = (cols[6] || '').trim();
            const eqAreaName = (cols[7] || '').trim();
            const eqMagnitude = (cols[8] || '').trim();
            const eqDepth = (cols[9] || '').trim();
            const comment = (cols[10] || '').trim();

            if (!reportTimeStr || !overallStatus) continue;

            const reportDateObj = parseAdvisoryDate(reportTimeStr);
            const reportMs = reportDateObj ? reportDateObj.getTime() : 0;

            const existing = latestByEventId.get(eventId);
            if (!existing || reportMs > existing.reportMs) {
                latestByEventId.set(eventId, {
                    reportTimeStr,
                    reportDateObj,
                    reportMs,
                    eventId,
                    overallStatus,
                    validTimeStr,
                    validDateObj: parseAdvisoryDate(validTimeStr),
                    headline,
                    areasJson,
                    eqOriginTime,
                    eqAreaName,
                    eqMagnitude,
                    eqDepth,
                    comment
                });
            }
        }

        const nowMs = Date.now();
        const activeEvents = [];

        latestByEventId.forEach(data => {
            // 最新ステータスが「解除」「取消」なら非表示
            if (data.overallStatus === '解除' || data.overallStatus === '取消') return;

            // 有効期限（ValidDateTime）が設定されている場合は期限切れを除外（津波予報の自動終了）
            if (data.validDateObj && !isNaN(data.validDateObj.getTime())) {
                if (nowMs > data.validDateObj.getTime()) return;
            } else if (data.reportMs > 0) {
                // 有効期限が空欄の警報・注意報でも24時間以上前の古い記録は除外
                if (nowMs - data.reportMs > TSUNAMI_FALLBACK_VALID_MS) return;
            }

            activeEvents.push(data);
        });

        // 古い順に渡すことで、container.prepend 後に最新のイベントが最上部に表示される
        activeEvents.sort((a, b) => a.reportMs - b.reportMs);

        activeEvents.forEach(renderTsunamiCsvPopup);
    } catch (error) {
        console.warn('津波情報CSVの確認に失敗しました', error);
    }
}

function renderTsunamiCsvPopup(data) {
    let areas = [];
    if (data.areasJson) {
        try {
            const parsed = JSON.parse(data.areasJson);
            if (Array.isArray(parsed)) areas = parsed;
        } catch (e) {
            console.warn('津波対象地域JSONの解析に失敗しました:', e);
        }
    }

    const gradeMap = {
        MajorWarning: { label: '大津波警報', color: '#da0eb5', bg: 'rgba(218, 14, 181, 0.2)' },
        Warning:      { label: '津波警報',   color: '#ff556f', bg: 'rgba(255, 85, 111, 0.2)' },
        Watch:        { label: '津波注意報', color: '#ffa502', bg: 'rgba(255, 165, 2, 0.2)' },
        Forecast:     { label: '津波予報',   color: '#2ed573', bg: 'rgba(46, 213, 115, 0.18)' }
    };

    const isForecastOnly = data.overallStatus === '津波予報';
    const fragment = document.createDocumentFragment();

    // 見出し
    const headlineEl = document.createElement('strong');
    headlineEl.style.cssText = `color: ${isForecastOnly ? '#2ed573' : '#ffda79'}; font-size: 14px; display: block;`;
    headlineEl.textContent = data.headline || `${data.overallStatus}が発表されています。`;
    fragment.append(headlineEl);

    // 対象地域一覧（地域が多い場合はこの枠内だけスクロール）
    if (areas.length > 0) {
        const areaListEl = document.createElement('div');
        areaListEl.style.cssText = 'margin-top: 8px; font-size: 12px; max-height: min(150px, 28vh); overflow-y: auto; padding-right: 4px;';
        areaListEl.addEventListener('pointerdown', (e) => e.stopPropagation());

        areas.forEach(area => {
            const gradeInfo = gradeMap[area.grade] || { label: area.kindName || '津波情報', color: '#fff', bg: 'transparent' };

            const rowEl = document.createElement('div');
            rowEl.style.cssText = `margin-bottom: 4px; padding: 4px 6px; background: ${gradeInfo.bg}; border-left: 3px solid ${gradeInfo.color};`;

            const labelEl = document.createElement('strong');
            labelEl.style.cssText = `color: ${gradeInfo.color}; display: inline-block; min-width: 72px;`;
            labelEl.textContent = gradeInfo.label;
            rowEl.append(labelEl, ' ');

            const nameEl = document.createElement('span');
            nameEl.style.fontWeight = 'bold';
            nameEl.textContent = area.name || '';
            rowEl.append(nameEl);

            const subDetails = [];
            if (area.maxHeight) subDetails.push(`予想: ${area.maxHeight}`);
            if (area.condition) {
                subDetails.push(area.condition);
            } else if (area.arrivalTime) {
                const hhmm = formatTsunamiTimeOnly(area.arrivalTime);
                if (hhmm) subDetails.push(`到達予想: ${hhmm}頃`);
            }

            if (subDetails.length > 0) {
                const detailEl = document.createElement('div');
                detailEl.style.cssText = 'font-size: 11px; color: #dfe4ea; margin-top: 2px; padding-left: 4px;';
                detailEl.textContent = subDetails.join(' / ');
                rowEl.append(detailEl);
            }

            areaListEl.append(rowEl);
        });

        fragment.append(areaListEl);
    }

    // 付随する地震情報（震源・M・深さ・発生時刻）
    if (data.eqAreaName || data.eqMagnitude || data.eqOriginTime) {
        const eqBox = document.createElement('div');
        eqBox.style.cssText = 'margin-top: 8px; padding: 6px 8px; background: rgba(0, 0, 0, 0.25); border-radius: 4px; font-size: 12px; color: #f1f2f6;';

        const eqParts = [];
        if (data.eqAreaName) eqParts.push(`震源: ${data.eqAreaName}`);
        if (data.eqMagnitude) {
            const magText = /^[0-9.]/.test(data.eqMagnitude) ? `M${data.eqMagnitude}` : data.eqMagnitude;
            eqParts.push(`規模: ${magText}`);
        }
        if (data.eqDepth) {
            const depthText = /^[0-9.]/.test(data.eqDepth) ? `約${data.eqDepth}km` : data.eqDepth;
            eqParts.push(`深さ: ${depthText}`);
        }

        const eqLine1 = document.createElement('div');
        eqLine1.textContent = eqParts.join(' / ');
        eqBox.append(eqLine1);

        if (data.eqOriginTime) {
            const eqDateObj = parseAdvisoryDate(data.eqOriginTime);
            const eqLine2 = document.createElement('div');
            eqLine2.style.cssText = 'font-size: 11px; color: #a4b0be; margin-top: 2px;';
            eqLine2.textContent = `地震発生: ${formatTsunamiDateTime(eqDateObj, data.eqOriginTime)}`;
            eqBox.append(eqLine2);
        }

        fragment.append(eqBox);
    }

    // コメント（要点のみ常時表示し、「予想される津波の高さの解説」以降を折りたたみ）
    if (data.comment) {
        const splitMarker = /(?=[\[［]予想される津波の高さの解説[\]］])/;
        const parts = data.comment.split(splitMarker);
        const mainComment = (parts[0] || '').trim();
        const guideComment = parts.slice(1).join('\n').trim();

        if (mainComment) {
            const commentEl = document.createElement('div');
            commentEl.style.cssText = 'font-size: 11px; color: #dfe4ea; margin-top: 6px; line-height: 1.4; white-space: pre-wrap; max-height: 90px; overflow-y: auto;';
            commentEl.textContent = mainComment;
            commentEl.addEventListener('pointerdown', (e) => e.stopPropagation());
            fragment.append(commentEl);
        }

        if (guideComment) {
            const detailsEl = document.createElement('details');
            detailsEl.style.cssText = 'margin-top: 6px; font-size: 11px; color: #ced6e0;';
            detailsEl.addEventListener('pointerdown', (e) => e.stopPropagation());

            const summaryEl = document.createElement('summary');
            summaryEl.style.cssText = 'cursor: pointer; color: #70a1ff; user-select: none;';
            summaryEl.textContent = '予想される津波の高さの解説を表示';
            detailsEl.append(summaryEl);

            const guideBody = document.createElement('div');
            guideBody.style.cssText = 'margin-top: 4px; padding: 6px; background: rgba(0, 0, 0, 0.25); border-radius: 4px; line-height: 1.4; white-space: pre-wrap; max-height: 110px; overflow-y: auto;';
            guideBody.textContent = guideComment;
            detailsEl.append(guideBody);

            fragment.append(detailsEl);
        }
    }

    // 発表時刻・有効期限
    const metaEl = document.createElement('span');
    metaEl.style.cssText = 'font-size: 11px; color: #ced6e0; display: block; margin-top: 8px;';
    const reportFormatted = formatTsunamiDateTime(data.reportDateObj, data.reportTimeStr);
    const validPart = data.validDateObj
        ? ` | 有効期限: ${formatTsunamiDateTime(data.validDateObj, data.validTimeStr)}まで`
        : '';
    metaEl.textContent = `発表: 気象庁 (${reportFormatted})${validPart}`;
    fragment.append(metaEl);

    const popupTitle = isForecastOnly
        ? '🌊 津波予報（若干の海面変動）'
        : `🌊 ${data.overallStatus}`;
    const typeClass = isForecastOnly ? 'intensity-mid' : 'tsunami-alert';

    showRealtimePopup(popupTitle, fragment, typeClass, 0, 'csv-tsunami');
}

let isRefreshingCsvNotifications = false;

async function refreshCsvNotifications() {
    if (isRefreshingCsvNotifications) return;
    isRefreshingCsvNotifications = true;
    try {
        await Promise.all([
            checkSpecialAdvisoriesOnLoad(),
            checkTsunamiCsvOnLoad()
        ]);
        console.log('臨時情報・津波情報CSVを再取得しました');
    } finally {
        isRefreshingCsvNotifications = false;
    }
}
