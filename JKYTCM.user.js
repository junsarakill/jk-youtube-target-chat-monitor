// ==UserScript==
// @name         Youtube Target Chat Monitor
// @namespace    http://tampermonkey.net/
// @version      1.6
// @description  스패너/오너/지정 채널 채팅을 고정 패널 1개에 누적 표시하고, 번역하여 동시 표기.
// @author       JKAKK
// @match        https://www.youtube.com/live_chat*
// @match        https://www.youtube.com/live_chat_replay*
// @match        https://www.youtube.com/watch*
// @match        https://www.youtube.com/live/*
// @updateURL    https://raw.githubusercontent.com/junsarakill/jk-youtube-target-chat-monitor/main/JKYTCM.user.js
// @downloadURL  https://raw.githubusercontent.com/junsarakill/jk-youtube-target-chat-monitor/main/JKYTCM.user.js
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// ==/UserScript==

(function ()
{
    'use strict';

// #region 변수 영역
    // 플로팅 패널 컨테이너
    const PANEL_ID = 'tm-floating-spanner-panel';
    // 채팅 목록 영역
    const LIST_ID = 'tm-floating-spanner-list';
    // 미확인 카운트 배지
    const BADGE_ID = 'tm-floating-spanner-unread';
    // 최대 채팅 수
    const MAX_ITEMS = 200;

    // 프로토콜 식별자
    const MSG_TYPE = 'TM_YT_CHAT_PIN';
    const TS_REQ_TYPE = 'TM_YT_TS_REQ';
    const TS_RES_TYPE = 'TM_YT_TS_RES';

    const IS_DEBUG = false;


    /**
     * #### 목표 채널 목록
     * @type {string[]} 
     */
    const TARGET_CHANNELS = [
        '@suzunatsuzuri'
    ].map((s) => s.trim().toLowerCase());

    const isChatFrame = location.pathname.startsWith('/live_chat');
    const isTopWindow = window.self === window.top;

    const seenKeys = new Set();
    const processedNodes = new WeakSet();

    let unreadCount = 0;
    let autoScroll = true;
    let latestVideoTime = null;

// #endregion



    /**
     * #### 채널/참조 문자열 정규화
     * @param {string} raw - 원본 채널 핸들, URL 또는 속성값
     * @returns {string} - 앞뒤 공백을 제거하고 소문자로 변환한 문자열
     */
    function normalizeRef(raw)
    {
        return (raw || '').trim().toLowerCase();
    }

    /**
     * #### 초 단위 시간을 시:분:초 문자열로 변환
     * @param {number} sec - 영상 재생 시간(초)
     * @returns {string} - HH:MM:SS 또는 MM:SS 형식 문자열(유효하지 않으면 '--:--')
     */
    function formatDuration(sec)
    {
        if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0)
        {
            return '--:--';
        }
        const total = Math.floor(sec);
        const h = Math.floor(total / 3600);
        const m = Math.floor((total % 3600) / 60);
        const s = total % 60;
        const mm = String(m).padStart(2, '0');
        const ss = String(s).padStart(2, '0');
        if (h > 0)
        {
            return h + ':' + mm + ':' + ss;
        }
        return mm + ':' + ss;
    }

    /**
     * #### 현재 재생 위치 가져오기
     * @returns {number|null} - 재생 중인 `<video>`의 currentTime(초) 또는 null
     */
    function getLocalVideoTime()
    {
        const video = document.querySelector('video');
        if (!video || !Number.isFinite(video.currentTime))
        {
            return null;
        }
        return video.currentTime;
    }

    /**
     * #### 채팅 메시지 DOM 직렬화
     * @param {Element} messageEl - 채팅 본문 요소(`#message`)
     * @returns {Array<object>} - 텍스트 및 이모지 파츠 배열
     */
    function serializeMessage(messageEl)
    {
        const parts = [];

        function walk(node)
        {
            if (!node)
            {
                return;
            }
            if (node.nodeType === Node.TEXT_NODE)
            {
                const text = node.textContent;
                if (text)
                {
                    parts.push({ type: 'text', value: text });
                }
                return;
            }
            if (node.nodeType !== Node.ELEMENT_NODE)
            {
                return;
            }

            if (node.tagName.toLowerCase() === 'img')
            {
                const rawSrc = node.currentSrc || node.getAttribute('src') || '';
                let absSrc = rawSrc;
                try
                {
                    absSrc = new URL(rawSrc, location.origin).href;
                }
                catch (_)
                {
                    absSrc = rawSrc;
                }
                const alt = node.getAttribute('alt') || node.getAttribute('shared-tooltip-text') || ':emoji:';
                if (absSrc)
                {
                    parts.push({ type: 'emoji', src: absSrc, alt });
                }
                else
                {
                    parts.push({ type: 'text', value: alt });
                }
                return;
            }

            for (const child of node.childNodes)
            {
                walk(child);
            }
        }

        walk(messageEl);
        return parts;
    }

    /**
     * #### 직렬화 파츠를 중복 판별용 평문 키로 변환
     * @param {Array<object>} parts - {@link serializeMessage} 결과 배열
     * @returns {string} - 이모지 alt를 포함한 트림된 문자열
     */
    function partsToKeyText(parts)
    {
        if (!Array.isArray(parts))
        {
            return '';
        }
        return parts
            .map((p) => (p.type === 'emoji' ? '[' + p.alt + ']' : p.value))
            .join('')
            .trim();
    }

    /**
     * #### 직렬화 파츠를 DOM 컨테이너에 렌더링
     * @param {HTMLElement} container - 본문을 삽입할 요소
     * @param {Array<object>} parts - 텍스트/이모지 파츠 배열
     * @param {string} fallbackText - 파츠가 비었을 때 사용할 대체 텍스트
     * @returns {void} - DOM 직접 갱신
     */
    function renderMessageParts(container, parts, fallbackText)
    {
        container.textContent = '';

        if (!Array.isArray(parts) || parts.length === 0)
        {
            container.textContent = fallbackText || '';
            return;
        }

        for (const p of parts)
        {
            if (p.type === 'emoji' && p.src)
            {
                const img = document.createElement('img');
                img.src = p.src;
                img.alt = p.alt || '';
                img.title = p.alt || '';
                img.style.cssText = [
                    'display: inline-block',
                    'width: 20px',
                    'height: 20px',
                    'vertical-align: -4px',
                    'margin: 0 1px',
                    'object-fit: contain'
                ].join(';');
                img.addEventListener('error', () =>
                {
                    const span = document.createElement('span');
                    span.textContent = p.alt || '';
                    img.replaceWith(span);
                }, { once: true });
                container.appendChild(img);
            }
            else if (p.type === 'text')
            {
                container.appendChild(document.createTextNode(p.value || ''));
            }
        }
    }

    /**
     * #### 지정 채널 일치 여부 판별
     * @param {Element} node - 채팅 렌더러 요소
     * @returns {boolean} - {@link TARGET_CHANNELS}와 일치하면 true
     */
    function matchesTargetChannel(node)
    {
        if (TARGET_CHANNELS.length === 0)
        {
            return false;
        }

        const authorEl = node.querySelector('#author-name');
        const authorText = normalizeRef(authorEl ? authorEl.textContent : '');

        const linkEl = node.querySelector('a[href]');
        const href = normalizeRef(linkEl ? linkEl.getAttribute('href') : '');

        const channelIdAttr = normalizeRef(
            node.getAttribute('data-author-channel-id') || node.getAttribute('channel-id') || ''
        );

        return TARGET_CHANNELS.some((target) =>
        {
            if (!target)
            {
                return false;
            }
            if (authorText && authorText === target)
            {
                return true;
            }
            if (channelIdAttr && channelIdAttr === target)
            {
                return true;
            }
            if (href && (href.includes('/' + target) || href.includes(target)))
            {
                return true;
            }
            return false;
        });
    }

    /**
     * #### 채팅 작성자 역할 판별
     * @param {Element} node - 채팅 렌더러 요소
     * @returns {'owner'|'moderator'|'target'|null} - 판별된 역할 또는 null
     */
    function getRole(node)
    {
        const authorType = (node.getAttribute('author-type') || '').toLowerCase();
        if (authorType === 'owner' || authorType === 'moderator')
        {
            return authorType;
        }

        const badge = node.querySelector('yt-live-chat-author-badge-renderer');
        if (badge)
        {
            const badgeType = (badge.getAttribute('type') || '').toLowerCase();
            if (badgeType === 'owner' || badgeType === 'moderator')
            {
                return badgeType;
            }
        }

        if (matchesTargetChannel(node))
        {
            return 'target';
        }

        return null;
    }

    /**
     * #### 역할별 아이콘 및 카드 스타일 반환
     * @param {'owner'|'moderator'|'target'|string} role - 작성자 역할
     * @returns {{icon: string, box: string}} - 접두 아이콘과 배경/테두리 CSS
     */
    function getRoleStyle(role)
    {
        if (role === 'owner')
        {
            return {
                icon: '👑 ',
                box: 'background: rgba(255, 214, 0, 0.14); border-left: 3px solid #ffd600;'
            };
        }
        if (role === 'moderator')
        {
            return {
                icon: '🔧 ',
                box: 'background: rgba(94, 132, 241, 0.16); border-left: 3px solid #5e84f1;'
            };
        }
        return {
            icon: '⭐ ',
            box: 'background: rgba(46, 204, 113, 0.15); border-left: 3px solid #2ecc71;'
        };
    }

    /**
     * #### 고정 플로팅 모니터 패널 생성 및 반환
     * @returns {HTMLElement|null} - 채팅 카드가 쌓이는 목록 요소(`#tm-floating-spanner-list`)
     */
    function ensureFloatingPanel()
    {
        if (document.getElementById(PANEL_ID))
        {
            return document.getElementById(LIST_ID);
        }

        const panel = document.createElement('div');
        panel.id = PANEL_ID;
        panel.style.cssText = [
            'position: fixed',
            'top: 72px',
            'right: 20px',
            'width: 360px',
            'max-width: calc(100vw - 40px)',
            'max-height: 380px',
            'background: rgba(20, 20, 24, 0.96)',
            'border: 1px solid #3f4451',
            'border-radius: 8px',
            'box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45)',
            'color: #f1f1f1',
            'font-family: "YouTube Noto", Roboto, Arial, sans-serif',
            'font-size: 13px',
            'display: flex',
            'flex-direction: column',
            'z-index: 2147483647'
        ].join(';');

        const header = document.createElement('div');
        header.style.cssText = [
            'display: flex',
            'justify-content: space-between',
            'align-items: center',
            'padding: 7px 10px',
            'background: #252830',
            'border-bottom: 1px solid #3f4451',
            'border-radius: 8px 8px 0 0',
            'font-weight: 700',
            'font-size: 12px',
            'cursor: move',
            'user-select: none'
        ].join(';');

        const left = document.createElement('div');
        left.style.cssText = 'display: flex; align-items: center; gap: 6px;';

        const title = document.createElement('span');
        title.textContent = '🔧 스패너 / 지정 채널 모니터';

        const unread = document.createElement('span');
        unread.id = BADGE_ID;
        unread.textContent = '0';
        unread.style.cssText = [
            'display: none',
            'background: #ff4d4f',
            'color: #fff',
            'border-radius: 10px',
            'padding: 1px 6px',
            'font-size: 11px'
        ].join(';');

        const controls = document.createElement('div');
        controls.style.cssText = 'display: flex; gap: 5px; align-items: center;';

        const makeBtn = (label) =>
        {
            const b = document.createElement('button');
            b.textContent = label;
            b.style.cssText = [
                'background: #343844',
                'color: #eee',
                'border: 1px solid #555c6e',
                'border-radius: 4px',
                'padding: 2px 6px',
                'font-size: 11px',
                'cursor: pointer'
            ].join(';');
            return b;
        };

        const jumpBtn = makeBtn('최신으로');
        const clearBtn = makeBtn('지우기');
        const foldBtn = makeBtn('접기');

        const list = document.createElement('div');
        list.id = LIST_ID;
        list.style.cssText = [
            'overflow-y: auto',
            'padding: 8px',
            'display: flex',
            'flex-direction: column',
            'gap: 6px',
            'max-height: 330px'
        ].join(';');

        list.addEventListener('scroll', () =>
        {
            const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 28;
            autoScroll = nearBottom;
            if (autoScroll)
            {
                unreadCount = 0;
                updateUnreadBadge();
            }
        });

        jumpBtn.addEventListener('click', (e) =>
        {
            e.stopPropagation();
            autoScroll = true;
            list.scrollTop = list.scrollHeight;
            unreadCount = 0;
            updateUnreadBadge();
        });

        clearBtn.addEventListener('click', (e) =>
        {
            e.stopPropagation();
            list.innerHTML = '';
            seenKeys.clear();
            unreadCount = 0;
            updateUnreadBadge();
        });

        let folded = false;
        foldBtn.addEventListener('click', (e) =>
        {
            e.stopPropagation();
            folded = !folded;
            list.style.display = folded ? 'none' : 'flex';
            foldBtn.textContent = folded ? '펼치기' : '접기';
        });

        let dragging = false;
        let offsetX = 0;
        let offsetY = 0;

        header.addEventListener('mousedown', (e) =>
        {
            if (e.target.tagName === 'BUTTON')
            {
                return;
            }
            dragging = true;
            const rect = panel.getBoundingClientRect();
            offsetX = e.clientX - rect.left;
            offsetY = e.clientY - rect.top;
            panel.style.right = 'auto';
        });

        document.addEventListener('mousemove', (e) =>
        {
            if (!dragging)
            {
                return;
            }
            const x = Math.max(8, Math.min(window.innerWidth - panel.offsetWidth - 8, e.clientX - offsetX));
            const y = Math.max(8, Math.min(window.innerHeight - 48, e.clientY - offsetY));
            panel.style.left = x + 'px';
            panel.style.top = y + 'px';
        });

        document.addEventListener('mouseup', () =>
        {
            dragging = false;
        });

        left.appendChild(title);
        left.appendChild(unread);
        controls.appendChild(jumpBtn);
        controls.appendChild(clearBtn);
        controls.appendChild(foldBtn);
        header.appendChild(left);
        header.appendChild(controls);
        panel.appendChild(header);
        panel.appendChild(list);

        document.body.appendChild(panel);
        return list;
    }

    /**
     * #### 미확인 채팅 배지 표시 갱신
     * @returns {void} - `unreadCount`에 따라 배지 텍스트 및 노출 상태 변경
     */
    function updateUnreadBadge()
    {
        const badge = document.getElementById(BADGE_ID);
        if (!badge)
        {
            return;
        }
        if (unreadCount > 0)
        {
            badge.textContent = '+' + unreadCount;
            badge.style.display = 'inline-block';
        }
        else
        {
            badge.style.display = 'none';
        }
    }

    /**
     * #### 현재 시스템 시각 문자열 반환
     * @returns {string} - HH:MM:SS 형식 시각
     */
    function getNowTime()
    {
        return new Date().toTimeString().slice(0, 8);
    }

    /**
     * #### 채팅 페이로드 중복 검사 및 패널 렌더링
     * @param {object} payload - 역할, 작성자, 본문, 파츠, 시각, 영상 시간 정보
     * @returns {void} - 패널에 카드 추가 및 스크롤/배지 갱신
     */
    function renderPayload(payload)
    {
        const keyText = partsToKeyText(payload.parts) || (payload.text || '');
        const key = payload.role + '|' + payload.author + '|' + keyText;
        if (seenKeys.has(key))
        {
            return;
        }
        seenKeys.add(key);

        const list = ensureFloatingPanel();
        if (!list)
        {
            return;
        }

        const videoSec = typeof payload.videoSec === 'number' ? payload.videoSec : getLocalVideoTime();
        const videoLabel = videoSec !== null ? formatDuration(videoSec) : '--:--';

        const style = getRoleStyle(payload.role);
        const row = document.createElement('div');
        row.style.cssText = [
            'padding: 5px 7px',
            'border-radius: 5px',
            'line-height: 1.35',
            'word-break: break-word',
            style.box
        ].join(';');

        const meta = document.createElement('div');
        meta.style.cssText = 'font-size: 11px; opacity: 0.85; margin-bottom: 2px;';
        meta.textContent = style.icon + payload.author + ' · ' + payload.time + ' (영상 ' + videoLabel + ')';

        const body = document.createElement('div');
        renderMessageParts(body, payload.parts, payload.text);

        row.appendChild(meta);
        row.appendChild(body);
        // 텍스트 번역 요청
        attachTranslationSection(row, payload, list, 'ko');
        list.appendChild(row);

        while (list.children.length > MAX_ITEMS)
        {
            list.removeChild(list.firstChild);
        }

        if (autoScroll)
        {
            list.scrollTop = list.scrollHeight;
        }
        else
        {
            unreadCount += 1;
            updateUnreadBadge();
        }
    }

// #region 텍스트 번역 관련
    
    /**
     * #### 카드 하단에 구글 번역 영역 부착 및 비동기 반영 (디버그 로그 포함)
     * @param {HTMLElement} row - 채팅 카드 컨테이너 요소
     * @param {object} payload - 역할, 작성자, 본문, 파츠, 시각, 영상 시간 정보
     * @param {HTMLElement} list - 스크롤 보정용 패널 목록 요소
     * @param {string} targetLang - 번역 대상 언어 코드
     * @returns {void} - 구분선과 번역 텍스트 요소를 추가하고 비동기 갱신
     */
    function attachTranslationSection(row, payload, list, targetLang = 'ko')
    {
        log('[JKYTCM] attachTranslationSection 진입', {
            author: payload?.author,
            targetLang,
            hasTranslateFn: typeof translateText === 'function',
            hasGmXhr: typeof GM_xmlhttpRequest === 'function'
        });

        if (typeof translateText !== 'function')
        {
            console.error('[JKYTCM] translateText 함수가 정의되지 않았습니다.');
            return;
        }

        const SOURCE_TEXT = (partsToKeyText(payload.parts) || payload.text || '').trim();
        log('[JKYTCM] attachTranslationSection 원문 추출', { SOURCE_TEXT });

        if (!SOURCE_TEXT)
        {
            log('[JKYTCM] 원문이 비어 있어 번역 영역 생략');
            return;
        }

        const divider = document.createElement('div');
        divider.style.cssText = 'border-top: 1px dashed rgba(255, 255, 255, 0.22); margin: 5px 0 4px;';

        const translationEl = document.createElement('div');
        translationEl.style.cssText = 'font-size: 12px; color: #cfd6e4; opacity: 0.9;';
        translationEl.textContent = '번역 중...';

        row.appendChild(divider);
        row.appendChild(translationEl);
        log('[JKYTCM] 번역 DOM 부착 완료');

        translateText(SOURCE_TEXT, targetLang)
            .then((translated) =>
            {
                log('[JKYTCM] translateText 응답 수신', {
                    isConnected: row.isConnected,
                    translated
                });

                if (!row.isConnected)
                {
                    log('[JKYTCM] 카드가 이미 DOM에서 제거됨');
                    return;
                }

                if (!translated || translated.trim() === SOURCE_TEXT)
                {
                    log('[JKYTCM] 번역 결과 없음 또는 원문과 동일 -> 영역 제거');
                    divider.remove();
                    translationEl.remove();
                    return;
                }

                translationEl.textContent = translated;
                log('[JKYTCM] 번역 텍스트 반영 완료');

                if (autoScroll && list)
                {
                    list.scrollTop = list.scrollHeight;
                }
            })
            .catch((err) =>
            {
                console.error('[JKYTCM] attachTranslationSection 프로미스 오류', err);
            });
    }

    const translationCache = new Map();

    /**
     * #### 구글 번역 엔드포인트로 채팅 텍스트 번역
     * @param {string} text - 번역할 원문 텍스트
     * @param {string} targetLang - 목표 언어 코드 (예: 'ko')
     * @returns {Promise<string>} - 번역된 문자열(실패 시 빈 문자열)
     */
    function translateText(text, targetLang = 'ko')
    {
        const CLEAN = (text || '').trim();
        if (!CLEAN)
        {
            return Promise.resolve('');
        }

        const CACHE_KEY = `${targetLang}|${CLEAN}`;
        if (translationCache.has(CACHE_KEY))
        {
            return Promise.resolve(translationCache.get(CACHE_KEY));
        }

        const URL = 'https://translate.googleapis.com/translate_a/single'
            + `?client=gtx&sl=auto&tl=${encodeURIComponent(targetLang)}&dt=t&q=${encodeURIComponent(CLEAN)}`;

        return new Promise((resolve) =>
        {
            GM_xmlhttpRequest({
                method: 'GET',
                url: URL,
                onload: (res) =>
                {
                    try
                    {
                        const DATA = JSON.parse(res.responseText);
                        const TRANSLATED = Array.isArray(DATA?.[0])
                            ? DATA[0].map((chunk) => chunk?.[0] || '').join('')
                            : '';
                        translationCache.set(CACHE_KEY, TRANSLATED);
                        resolve(TRANSLATED);
                    }
                    catch (_)
                    {
                        resolve('');
                    }
                },
                onerror: () => resolve('')
            });
        });
    }

// #endregion



    /**
     * #### 전용 디버그 로거
     * @description [JKYTCM] [타임스탬프] [호출함수명] \n 메시지 구성
     * @param {string} msg - 메시지
     * @returns {void} - 
     */
    function log(msg) 
    {
        if(IS_DEBUG === false)
            return
    
        const now = new Date();
        // `HH:MM:SS` 형식 추출
        const timeStr = now.toTimeString().split(' ')[0]; 
    
         // log()를 직접 호출한 함수명 추출
        const caller = new Error().stack
            ?.split('\n')[2]
            ?.trim()
            ?.match(/at (.+?) \(/)?.[1] ?? `unknown`;
    
        console.log(`[JKYTCM] [${timeStr}] [${caller}]\n${msg}`);
    }




    /**
     * #### 개별 채팅 렌더러 노드 처리
     * @param {Element} node - 감시 대상 DOM 노드
     * @returns {void} - 상위 창 직접 렌더 또는 `postMessage`로 전달
     */
    function handleNode(node)
    {
        if (!node || node.nodeType !== 1)
        {
            return;
        }
        if (node.tagName.toLowerCase() !== 'yt-live-chat-text-message-renderer')
        {
            return;
        }
        if (processedNodes.has(node))
        {
            return;
        }

        const role = getRole(node);
        if (!role)
        {
            return;
        }

        const authorEl = node.querySelector('#author-name');
        const messageEl = node.querySelector('#message');
        if (!authorEl || !messageEl)
        {
            return;
        }

        processedNodes.add(node);

        const localSec = getLocalVideoTime();
        const parts = serializeMessage(messageEl);
        const payload = {
            role,
            author: authorEl.textContent.trim(),
            text: messageEl.textContent.trim(),
            parts,
            time: getNowTime(),
            videoSec: localSec !== null ? localSec : latestVideoTime
        };

        if (isTopWindow)
        {
            renderPayload(payload);
        }
        else if (window.parent && window.parent !== window)
        {
            window.parent.postMessage({ type: MSG_TYPE, payload }, 'https://www.youtube.com');
        }
    }

    /**
     * #### 현재 DOM의 채팅 노드 일괄 스캔
     * @returns {void} - 모든 `yt-live-chat-text-message-renderer`에 `handleNode` 실행
     */
    function scanChat()
    {
        document.querySelectorAll('yt-live-chat-text-message-renderer').forEach(handleNode);
    }

    /**
     * #### 최상위 창(watch/live) iframe 브리지 및 패널 초기화
     * @returns {void} - 타임스탬프 송신, 메시지 수신 리스너, 비채팅 페이지 패널 생성
     */
    function setupTopWindowBridge()
    {
        setInterval(() =>
        {
            const sec = getLocalVideoTime();
            if (sec === null)
            {
                return;
            }
            document.querySelectorAll('iframe').forEach((frame) =>
            {
                try
                {
                    frame.contentWindow?.postMessage({ type: TS_RES_TYPE, videoSec: sec }, 'https://www.youtube.com');
                }
                catch (_)
                {
                    // 무시
                }
            });
        }, 1000);

        window.addEventListener('message', (event) =>
        {
            if (event.origin !== 'https://www.youtube.com')
            {
                return;
            }
            const data = event.data;
            if (!data)
            {
                return;
            }
            if (data.type === MSG_TYPE && data.payload)
            {
                if (typeof data.payload.videoSec !== 'number')
                {
                    data.payload.videoSec = getLocalVideoTime();
                }
                renderPayload(data.payload);
            }
            else if (data.type === TS_REQ_TYPE && event.source)
            {
                event.source.postMessage({ type: TS_RES_TYPE, videoSec: getLocalVideoTime() }, 'https://www.youtube.com');
            }
        });
    }

    /**
     * #### 채팅 프레임(live_chat) 타임스탬프 동기화 초기화
     * @returns {void} - 상위 창 시간 수신 리스너 등록 및 초기 타임스탬프 요청
     */
    function setupChatFrameBridge()
    {
        window.addEventListener('message', (event) =>
        {
            if (event.origin !== 'https://www.youtube.com')
            {
                return;
            }
            const data = event.data;
            if (data && data.type === TS_RES_TYPE && typeof data.videoSec === 'number')
            {
                latestVideoTime = data.videoSec;
            }
        });

        try
        {
            window.parent?.postMessage({ type: TS_REQ_TYPE }, 'https://www.youtube.com');
        }
        catch (_)
        {
            // 무시
        }
    }

    
    /**
     * #### 신규 채팅 노드 감시용 MutationObserver 생성
     * @returns {MutationObserver} - 채팅 메시지 추가 시 handleNode를 호출하는 옵저버
     */
    function createChatObserver()
    {
        return new MutationObserver((mutations) =>
        {
            for (const m of mutations)
            {
                for (const added of m.addedNodes)
                {
                    if (!added || added.nodeType !== 1)
                    {
                        continue;
                    }
                    if (added.tagName.toLowerCase() === 'yt-live-chat-text-message-renderer')
                    {
                        handleNode(added);
                    }
                    else if (added.querySelectorAll)
                    {
                        added.querySelectorAll('yt-live-chat-text-message-renderer').forEach(handleNode);
                    }
                }
            }
        });
    }

    /**
     * #### 감시자 및 폴링 루프 시작
     * @returns {void} - 브리지 초기화, 패널 초기화, 초기 스캔, MutationObserver, 주기적 스캔 등록
     */
    function start()
    {
        if (isTopWindow)
        {
            setupTopWindowBridge();
            if (!isChatFrame)
            {
                ensureFloatingPanel();
                return;
            }
        }
        else
        {
            setupChatFrameBridge();
        }

        if (isChatFrame && isTopWindow)
        {
            ensureFloatingPanel();
        }

        scanChat();

        const observer = createChatObserver();
        observer.observe(document.documentElement, { childList: true, subtree: true });

        setInterval(scanChat, 1500);
    }

    // MARK: 실행 영역
    start();
})();
// ==/UserScript==
