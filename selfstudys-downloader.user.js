// ==UserScript==
// @name         SelfStudys PDF Downloader
// @namespace    http://tampermonkey.net/
// @version      2.0
// @description  Bypasses PDF restrictions, auto-names files, and batch-downloads many papers at once (ZIP or separate files, HD or Normal version).
// @author       Samihan (github.com/sam15x7)
// @homepageURL  https://github.com/sam15x7/selfstudys-downloader
// @updateURL    https://raw.githubusercontent.com/sam15x7/selfstudys-downloader/main/selfstudys-downloader.user.js
// @downloadURL  https://raw.githubusercontent.com/sam15x7/selfstudys-downloader/main/selfstudys-downloader.user.js
// @match        *://*.selfstudys.com/*
// @match        *://selfstudys.com/*
// @require      https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js
// @grant        GM_xmlhttpRequest
// @grant        GM.xmlHttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      *
// ==/UserScript==

(function() {
    'use strict';

    /* =====================================================================
     *  SETTINGS (remembered between visits)
     * ===================================================================== */
    const DEFAULT_NAME = 'SelfStudys_Document';

    const store = {
        get(key, fallback) {
            try { if (typeof GM_getValue === 'function') return GM_getValue(key, fallback); } catch (e) { /* ignore */ }
            try {
                const raw = localStorage.getItem('ssdl:' + key);
                return raw === null ? fallback : JSON.parse(raw);
            } catch (e) { return fallback; }
        },
        set(key, value) {
            try { if (typeof GM_setValue === 'function') { GM_setValue(key, value); return; } } catch (e) { /* ignore */ }
            try { localStorage.setItem('ssdl:' + key, JSON.stringify(value)); } catch (e) { /* ignore */ }
        }
    };

    const settings = {
        quality: store.get('quality', 'hd') === 'normal' ? 'normal' : 'hd',   // which of the site's two versions to save
        saveAs: store.get('saveAs', 'zip') === 'files' ? 'files' : 'zip'      // 'zip' = one archive, 'files' = separate PDFs
    };

    /* =====================================================================
     *  SMALL HELPERS
     * ===================================================================== */
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));

    function cleanFileName(name) {
        let n = String(name || DEFAULT_NAME)
            .replace(/[\/\\?%*:|"<>\u0000-\u001f]/g, '-')
            .replace(/\s+/g, ' ')
            .trim();
        if (!n) n = DEFAULT_NAME;
        n = n.replace(/\.pdf$/i, '');
        if (n.length > 150) n = n.slice(0, 150).trim();
        return n + '.pdf';
    }

    function uniqueName(name, used) {
        let candidate = name;
        let i = 2;
        while (used.has(candidate.toLowerCase())) {
            candidate = name.replace(/\.pdf$/i, '') + ' (' + (i++) + ').pdf';
        }
        used.add(candidate.toLowerCase());
        return candidate;
    }

    function formatBytes(n) {
        if (!n && n !== 0) return '';
        if (n < 1024) return n + ' B';
        if (n < 1024 * 1024) return (n / 1024).toFixed(0) + ' KB';
        return (n / 1024 / 1024).toFixed(1) + ' MB';
    }

    function escapeHtml(s) {
        return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    function isPdfUrl(url) {
        return /\.pdf$/i.test(url.pathname) || /\/sitepdfs\//i.test(url.pathname);
    }

    function pageBaseName(doc) {
        const t = ((doc || document).title || '').split('|')[0].trim();
        return t || 'SelfStudys';
    }

    /* =====================================================================
     *  FIND THE HIDDEN PDF IN A PAGE (works for this page or a fetched one)
     * ===================================================================== */
    function extractPdfInfo(doc, baseUrl) {
        let pdfUrl = '';
        let pdfName = '';

        const scripts = doc.getElementsByTagName('script');
        for (let i = 0; i < scripts.length; i++) {
            const scriptContent = scripts[i].textContent || '';

            // 1. The URL
            if (!pdfUrl) {
                const match = scriptContent.match(/var\s+pdfPath\s*=\s*["']([^"']+)["']/i);
                if (match && match[1]) {
                    pdfUrl = match[1];
                } else {
                    const fallbackMatch = scriptContent.match(/(https?:\/\/[^\s"']+sitepdfs\/[a-zA-Z0-9]+)/i);
                    if (fallbackMatch && fallbackMatch[1]) pdfUrl = fallbackMatch[1];
                }
            }

            // 2. The name (Adobe viewer first, then the normal embed's apiData object)
            if (!pdfName) {
                const adobeNameMatch = scriptContent.match(/fileName:\s*["']([^"']+)["']/i);
                if (adobeNameMatch && adobeNameMatch[1]) {
                    pdfName = adobeNameMatch[1];
                } else {
                    const apiDataMatch = scriptContent.match(/apiData\s*=\s*\{[\s\S]*?title\s*:\s*["']([^"']+)["']/i);
                    if (apiDataMatch && apiDataMatch[1]) pdfName = apiDataMatch[1];
                }
            }
        }

        // 3. Viewer iframes / embeds (e.g. viewer.html?file=...)
        if (!pdfUrl) {
            const frames = doc.querySelectorAll('iframe[src], embed[src], object[data]');
            for (const el of frames) {
                const src = el.getAttribute('src') || el.getAttribute('data') || '';
                const fileParam = src.match(/[?&]file=([^&#]+)/i);
                if (fileParam) { pdfUrl = decodeURIComponent(fileParam[1]); break; }
                if (/\.pdf(\?|#|$)/i.test(src) || /sitepdfs\//i.test(src)) { pdfUrl = src; break; }
            }
        }

        // Ultimate fallback for the name: the tab title
        const named = !!pdfName;
        if (!pdfName) pdfName = pageBaseName(doc);
        if (!pdfUrl) return null;

        try { pdfUrl = new URL(pdfUrl, baseUrl).href; } catch (e) { return null; }
        return { url: pdfUrl, name: cleanFileName(pdfName), named };
    }

    /* =====================================================================
     *  NETWORK (cancellable)
     * ===================================================================== */
    class CancelledError extends Error {
        constructor() { super('Cancelled'); this.name = 'CancelledError'; }
    }

    function createJob() {
        const aborts = new Set();
        return {
            cancelled: false,
            aborts,
            cancel() {
                this.cancelled = true;
                aborts.forEach(fn => { try { fn(); } catch (e) { /* ignore */ } });
                aborts.clear();
            },
            check() { if (this.cancelled) throw new CancelledError(); }
        };
    }

    const gmRequest = (typeof GM_xmlhttpRequest === 'function')
        ? GM_xmlhttpRequest
        : (typeof GM !== 'undefined' && GM && typeof GM.xmlHttpRequest === 'function')
            ? GM.xmlHttpRequest.bind(GM)
            : null;

    function fetchBinary(url, job, onProgress) {
        job.check();
        // GM_xmlhttpRequest can read PDFs from other domains (CDNs); plain fetch can't.
        if (gmRequest) {
            return new Promise((resolve, reject) => {
                let req;
                const abort = () => { try { req && req.abort && req.abort(); } catch (e) { /* ignore */ } reject(new CancelledError()); };
                req = gmRequest({
                    method: 'GET',
                    url,
                    responseType: 'arraybuffer',
                    timeout: 120000,
                    onprogress: e => onProgress && onProgress(e.loaded, e.lengthComputable ? e.total : 0),
                    onload: r => {
                        job.aborts.delete(abort);
                        if (r.status >= 200 && r.status < 300 && r.response) resolve(r.response);
                        else reject(new Error('Server answered ' + r.status));
                    },
                    onerror: () => { job.aborts.delete(abort); reject(new Error('Network error')); },
                    ontimeout: () => { job.aborts.delete(abort); reject(new Error('Timed out')); }
                });
                job.aborts.add(abort);
            });
        }
        const ctrl = new AbortController();
        const abort = () => ctrl.abort();
        job.aborts.add(abort);
        return fetch(url, { credentials: 'include', signal: ctrl.signal })
            .then(r => {
                if (!r.ok) throw new Error('Server answered ' + r.status);
                return r.arrayBuffer();
            })
            .catch(e => { if (job.cancelled) throw new CancelledError(); throw e; })
            .finally(() => job.aborts.delete(abort));
    }

    function fetchPageText(url, job) {
        job.check();
        const ctrl = new AbortController();
        const abort = () => ctrl.abort();
        job.aborts.add(abort);
        return fetch(url, { credentials: 'include', signal: ctrl.signal })
            .then(r => {
                if (!r.ok) throw new Error('Page answered ' + r.status);
                return r.text();
            })
            .catch(e => { if (job.cancelled) throw new CancelledError(); throw e; })
            .finally(() => job.aborts.delete(abort));
    }

    function looksLikePdf(buffer) {
        const head = new Uint8Array(buffer, 0, Math.min(1024, buffer.byteLength));
        for (let i = 0; i < head.length - 4; i++) {
            if (head[i] === 0x25 && head[i + 1] === 0x50 && head[i + 2] === 0x44 && head[i + 3] === 0x46) return true; // %PDF
        }
        return false;
    }

    /* =====================================================================
     *  HD / NORMAL: selfstudys.com serves every paper in two versions.
     *    Normal: /books/<path>/<id>
     *    HD:     /advance-pdf-viewer/<path>/<id>
     * ===================================================================== */
    const NORMAL_PREFIX = /^\/books\//;
    const HD_PREFIX = /^\/advance-pdf-viewer\//;

    function versionUrls(href) {
        try {
            const u = new URL(href, location.href);
            u.hash = '';
            if (HD_PREFIX.test(u.pathname)) {
                const n = new URL(u.href);
                n.pathname = u.pathname.replace(HD_PREFIX, '/books/');
                return { normal: n.href, hd: u.href };
            }
            if (NORMAL_PREFIX.test(u.pathname)) {
                const h = new URL(u.href);
                h.pathname = u.pathname.replace(NORMAL_PREFIX, '/advance-pdf-viewer/');
                return { normal: u.href, hd: h.href };
            }
        } catch (e) { /* ignore */ }
        return { normal: null, hd: null };
    }

    // url of a paper page -> Promise<pdf info | null>, shared by every download
    const pageInfoCache = new Map();

    function getPageInfo(url, job) {
        if (!pageInfoCache.has(url)) {
            const p = fetchPageText(url, job).then(html => {
                const doc = new DOMParser().parseFromString(html, 'text/html');
                return extractPdfInfo(doc, url);
            });
            p.catch(() => pageInfoCache.delete(url));   // let a retry fetch again
            pageInfoCache.set(url, p);
        }
        return pageInfoCache.get(url);
    }

    /* =====================================================================
     *  ONE FILE: pick HD or Normal page -> find its PDF -> download it.
     *  If the chosen version is missing, the other one is used instead.
     * ===================================================================== */
    async function fetchItemPdf(item, job, report) {
        let order;
        if (item.direct) {
            order = [item.href];
        } else {
            order = settings.quality === 'hd' ? [item.hdHref, item.href] : [item.href, item.hdHref];
            order = order.filter((u, i) => u && order.indexOf(u) === i);
        }

        let lastError = new Error('No PDF on that page');
        for (let i = 0; i < order.length; i++) {
            const pageUrl = order[i];
            const isHd = !!item.hdHref && pageUrl === item.hdHref;
            try {
                report(i === 0 ? 'Finding the PDF…' : 'Trying the ' + (isHd ? 'HD' : 'Normal') + ' version…');
                let info;
                if (item.direct) {
                    info = { url: pageUrl, name: cleanFileName(item.title), named: false };
                } else {
                    info = await getPageInfo(pageUrl, job);
                    if (!info) throw new Error('No PDF on that page');
                }
                const bytes = await fetchBinary(info.url, job, (loaded, total) => {
                    report(total ? 'Downloading ' + Math.round(loaded / total * 100) + '%' : 'Downloading ' + formatBytes(loaded));
                });
                job.check();
                if (!looksLikePdf(bytes)) throw new Error('That link did not return a PDF');

                const name = info.named ? info.name : cleanFileName(item.title || info.name);
                let note = formatBytes(bytes.byteLength);
                if (!item.direct && item.hdHref) {
                    note += ', ' + (isHd ? 'HD' : 'Normal');
                    if (i > 0) note += ' (' + (isHd ? 'Normal' : 'HD') + ' not available)';
                }
                return { bytes, name, note };
            } catch (e) {
                if (e instanceof CancelledError || job.cancelled) throw new CancelledError();
                lastError = e;
            }
        }
        throw lastError;
    }

    function saveBlob(blob, filename) {
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = filename;
        link.style.display = 'none';
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        setTimeout(() => URL.revokeObjectURL(url), 60000);
    }

    async function runPool(items, limit, worker) {
        let next = 0;
        const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
            while (next < items.length) {
                const item = items[next++];
                await worker(item);
            }
        });
        await Promise.all(runners);
    }

    function injectStyles() {
        if (document.getElementById('selfstudys-mod-styles')) return;

        const style = document.createElement('style');
        style.id = 'selfstudys-mod-styles';
        style.innerHTML = `
            /* --- WIDGET CONTAINER --- */
            #ss-widget-container {
              position: fixed;
              bottom: 30px;
              right: 30px;
              display: flex;
              flex-direction: column;
              align-items: flex-end;
              gap: 15px;
              z-index: 999999;
              font-family: "Galano Grotesque", Poppins, Montserrat, sans-serif;
            }

            /* --- FROSTED SOCIAL DOCK --- */
            .social-dock {
              position: relative;
              background: rgba(0, 0, 0, 0.2);
              backdrop-filter: blur(24px);
              -webkit-backdrop-filter: blur(24px);
              border-radius: 1rem;
              border: 1px solid rgba(255, 255, 255, 0.1);
              box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.5);
              padding: 8px;
              display: flex;
              align-items: flex-end;
              gap: 8px;
            }

            .social-icon {
              width: 56px;
              height: 56px;
              border-radius: 12px;
              display: flex;
              align-items: center;
              justify-content: center;
              box-shadow: 0 10px 15px -3px rgba(0, 0, 0, 0.3);
              cursor: pointer;
              transition: all 0.3s cubic-bezier(0.4, 0, 0.2, 1);
              clip-path: url(#squircleClip);
              border: 1px solid rgba(255, 255, 255, 0.1);
            }

            .social-icon:hover {
              transform: scale(1.1) translateY(-8px);
              box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.5);
            }

            .social-icon svg {
              width: 32px;
              height: 32px;
              color: white;
            }

            /* Specific Icon Gradients */
            .icon-github { background: linear-gradient(to bottom right, #374151, #111827); border-color: rgba(75,85,99,0.5); }
            .icon-linkedin { background: linear-gradient(to bottom right, #2563eb, #1e40af); border-color: rgba(59,130,246,0.5); }
            .icon-youtube { background: linear-gradient(to bottom right, #dc2626, #991b1b); border-color: rgba(239,68,68,0.5); }

            /* --- AIRPLANE DOWNLOAD BUTTON --- */
            .mod-button {
              --primary: #ff5569;
              --neutral-1: #f7f8f7;
              --neutral-2: #e7e7e7;
              --radius: 14px;
              cursor: pointer;
              border-radius: var(--radius);
              text-shadow: 0 1px 1px rgba(0, 0, 0, 0.3);
              border: none;
              box-shadow: 0 0.5px 0.5px 1px rgba(255, 255, 255, 0.2), 0 10px 20px rgba(0, 0, 0, 0.2), 0 4px 5px 0px rgba(0, 0, 0, 0.05);
              display: flex;
              align-items: center;
              justify-content: center;
              position: relative;
              transition: all 0.3s ease;
              min-width: 200px;
              padding: 20px;
              height: 68px;
              font-family: inherit;
              font-size: 18px;
              font-weight: 600;
              color: #333;
              outline: none;
            }
            .mod-button:hover {
              transform: scale(1.02);
              box-shadow: 0 0 1px 2px rgba(255, 255, 255, 0.3), 0 15px 30px rgba(0, 0, 0, 0.3), 0 10px 3px -3px rgba(0, 0, 0, 0.04);
            }
            .mod-button:active { transform: scale(1); box-shadow: 0 0 1px 2px rgba(255, 255, 255, 0.3), 0 10px 3px -3px rgba(0, 0, 0, 0.2); }
            .mod-button:after {
              content: ""; position: absolute; inset: 0; border-radius: var(--radius); border: 2.5px solid transparent;
              background: linear-gradient(var(--neutral-1), var(--neutral-2)) padding-box, linear-gradient(to bottom, rgba(0, 0, 0, 0.1), rgba(0, 0, 0, 0.45)) border-box;
              z-index: 0; transition: all 0.4s ease;
            }
            .mod-button:hover::after { transform: scale(1.05, 1.1); box-shadow: inset 0 -1px 3px 0 rgba(255, 255, 255, 1); }
            .mod-button::before {
              content: ""; inset: 7px 6px 6px 6px; position: absolute; background: linear-gradient(to top, var(--neutral-1), var(--neutral-2));
              border-radius: 30px; filter: blur(0.5px); z-index: 2;
            }
            .state { padding-left: 29px; z-index: 2; display: flex; position: relative; }
            .state p { display: flex; align-items: center; justify-content: center; margin: 0; }
            .state .icon {
              position: absolute; left: 0; top: 0; bottom: 0; margin: auto; transform: scale(1.25); transition: all 0.3s ease;
              display: flex; align-items: center; justify-content: center;
            }
            .state .icon svg { overflow: visible; stroke: #333; }

            .outline {
              position: absolute; border-radius: inherit; overflow: hidden; z-index: 1; opacity: 0; transition: opacity 0.4s ease; inset: -2px -3.5px;
            }
            .outline::before {
              content: ""; position: absolute; inset: -100%; background: conic-gradient(from 180deg, transparent 60%, white 80%, transparent 100%);
              animation: spin 2s linear infinite; animation-play-state: paused;
            }
            @keyframes spin { 0% { transform: rotate(0deg); } 100% { transform: rotate(360deg); } }
            .mod-button:hover .outline { opacity: 1; }
            .mod-button:hover .outline::before { animation-play-state: running; }

            .state p span { display: block; opacity: 0; animation: slideDown 0.8s ease forwards calc(var(--i) * 0.03s); }
            .mod-button:hover p span { opacity: 1; animation: wave 0.5s ease forwards calc(var(--i) * 0.02s); }
            .mod-button:focus p span { opacity: 1; animation: disapear 0.6s ease forwards calc(var(--i) * 0.03s); }

            @keyframes wave {
              30% { opacity: 1; transform: translateY(4px) translateX(0) rotate(0); }
              50% { opacity: 1; transform: translateY(-3px) translateX(0) rotate(0); color: var(--primary); }
              100% { opacity: 1; transform: translateY(0) translateX(0) rotate(0); }
            }
            @keyframes slideDown {
              0% { opacity: 0; transform: translateY(-20px) translateX(5px) rotate(-90deg); color: var(--primary); filter: blur(5px); }
              30% { opacity: 1; transform: translateY(4px) translateX(0) rotate(0); filter: blur(0); }
              50% { opacity: 1; transform: translateY(-3px) translateX(0) rotate(0); }
              100% { opacity: 1; transform: translateY(0) translateX(0) rotate(0); }
            }
            @keyframes disapear { from { opacity: 1; } to { opacity: 0; transform: translateX(5px) translateY(20px); color: var(--primary); filter: blur(5px); } }

            .state--default .icon svg { animation: land 0.6s ease forwards; }
            .mod-button:hover .state--default .icon { transform: rotate(45deg) scale(1.25); }
            .mod-button:focus .state--default svg { animation: takeOff 0.8s linear forwards; }
            .mod-button:focus .state--default .icon { transform: rotate(0) scale(1.25); }

            @keyframes takeOff {
              0% { opacity: 1; }
              60% { opacity: 1; transform: translateX(70px) rotate(45deg) scale(2); }
              100% { opacity: 0; transform: translateX(160px) rotate(45deg) scale(0); }
            }
            @keyframes land {
              0% { transform: translateX(-60px) translateY(30px) rotate(-50deg) scale(2); opacity: 0; filter: blur(3px); }
              100% { transform: translateX(0) translateY(0) rotate(0); opacity: 1; filter: blur(0); }
            }

            .state--default .icon:before {
              content: ""; position: absolute; top: 50%; height: 2px; width: 0; left: -5px; background: linear-gradient(to right, transparent, rgba(0, 0, 0, 0.5));
            }
            .mod-button:focus .state--default .icon:before { animation: contrail 0.8s linear forwards; }
            @keyframes contrail { 0% { width: 0; opacity: 1; } 8% { width: 15px; } 60% { opacity: 0.7; width: 80px; } 100% { opacity: 0; width: 160px; } }

            .state--default span:nth-child(4) { margin-right: 5px; }
            .state--sent { display: none; }
            .state--sent svg { transform: scale(1.25); margin-right: 8px; stroke: var(--primary); }

            .mod-button:focus .state--default { position: absolute; }
            .mod-button:focus .state--sent { display: flex; }
            .mod-button:focus .state--sent span { opacity: 0; animation: slideDown 0.8s ease forwards calc(var(--i) * 0.2s); }
            .mod-button:focus .state--sent .icon svg { opacity: 0; animation: appear 1.2s ease forwards 0.8s; }
            @keyframes appear {
              0% { opacity: 0; transform: scale(4) rotate(-40deg); color: var(--primary); filter: blur(4px); }
              30% { opacity: 1; transform: scale(0.6); filter: blur(1px); }
              50% { opacity: 1; transform: scale(1.2); filter: blur(0); }
              100% { opacity: 1; transform: scale(1); }
            }

            /* --- SELECT-MULTIPLE TOGGLE --- */
            .ss-batch-toggle {
              display: inline-flex; align-items: center; gap: 10px;
              min-width: 200px; justify-content: center;
              padding: 12px 18px; border-radius: 14px; cursor: pointer;
              font-family: inherit; font-size: 15px; font-weight: 600; line-height: 1; color: #f7f8f7;
              background: rgba(17, 24, 39, 0.78);
              backdrop-filter: blur(18px); -webkit-backdrop-filter: blur(18px);
              border: 1px solid rgba(255, 255, 255, 0.14);
              box-shadow: 0 10px 25px rgba(0, 0, 0, 0.25);
              transition: transform 0.2s ease, background 0.2s ease;
            }
            .ss-batch-toggle:hover { transform: translateY(-2px); background: rgba(17, 24, 39, 0.9); }
            .ss-batch-toggle[aria-expanded="true"] { background: #ff5569; border-color: #ff5569; }
            .ss-batch-toggle svg { width: 18px; height: 18px; }
            .ss-batch-count {
              min-width: 22px; height: 22px; padding: 0 6px; border-radius: 11px;
              background: #fff; color: #111827; font-size: 12px; font-weight: 700;
              display: none; align-items: center; justify-content: center;
            }
            .ss-batch-count.show { display: inline-flex; }

            /* --- BATCH PANEL --- */
            #ss-batch-panel {
              width: min(400px, calc(100vw - 32px));
              max-height: calc(100vh - 300px);
              min-height: 280px;
              display: none; flex-direction: column;
              background: rgba(17, 20, 28, 0.92);
              backdrop-filter: blur(24px); -webkit-backdrop-filter: blur(24px);
              border: 1px solid rgba(255, 255, 255, 0.12);
              border-radius: 18px;
              box-shadow: 0 30px 60px -15px rgba(0, 0, 0, 0.6);
              color: #e8eaf0; font-size: 13px; line-height: 1.35;
              overflow: hidden;
              transform-origin: bottom right;
            }
            #ss-batch-panel.open { display: flex; animation: ssb-pop 0.22s cubic-bezier(0.2, 0.9, 0.3, 1.2); }
            @keyframes ssb-pop { from { opacity: 0; transform: translateY(10px) scale(0.97); } to { opacity: 1; transform: none; } }
            #ss-batch-panel * { box-sizing: border-box; font-family: inherit; }
            #ss-batch-panel button { font-family: inherit; }
            #ss-batch-panel :focus-visible, .ss-batch-toggle:focus-visible, .ss-inline-pick:focus-visible {
              outline: 2px solid #ffb3bd; outline-offset: 2px;
            }

            .ssb-head { display: flex; align-items: center; gap: 8px; padding: 16px 16px 12px; }
            .ssb-head-text { flex: 1; min-width: 0; }
            .ssb-title { font-size: 16px; font-weight: 700; color: #fff; }
            .ssb-sub { font-size: 12px; color: #9aa3b5; margin-top: 2px; }
            .ssb-icon-btn {
              width: 32px; height: 32px; border-radius: 10px; border: 1px solid rgba(255,255,255,0.1);
              background: rgba(255,255,255,0.05); color: #cfd5e2; cursor: pointer;
              display: inline-flex; align-items: center; justify-content: center; padding: 0;
            }
            .ssb-icon-btn:hover { background: rgba(255,255,255,0.12); color: #fff; }
            .ssb-icon-btn svg { width: 16px; height: 16px; }

            .ssb-options { display: grid; gap: 10px; padding: 0 16px 12px; }
            .ssb-field { display: grid; grid-template-columns: 62px 1fr; align-items: center; gap: 10px; }
            .ssb-label { font-size: 12px; color: #9aa3b5; }
            .ssb-seg {
              display: grid; grid-template-columns: 1fr 1fr; gap: 4px; padding: 4px;
              background: rgba(255,255,255,0.06); border-radius: 12px;
            }
            .ssb-seg button {
              border: 0; border-radius: 9px; padding: 7px 8px; cursor: pointer; text-align: left;
              background: transparent; color: #cfd5e2; display: grid; gap: 2px;
              transition: background 0.15s ease, color 0.15s ease;
            }
            .ssb-seg button b { font-size: 13px; font-weight: 700; }
            .ssb-seg button small { font-size: 11px; color: #8d95a7; }
            .ssb-seg button:hover { background: rgba(255,255,255,0.07); }
            .ssb-seg button[aria-pressed="true"] { background: #f7f8f7; color: #111827; box-shadow: 0 2px 6px rgba(0,0,0,0.25); }
            .ssb-seg button[aria-pressed="true"] small { color: #5b6375; }

            .ssb-tools {
              display: flex; align-items: center; gap: 10px; padding: 10px 16px;
              border-top: 1px solid rgba(255,255,255,0.08); border-bottom: 1px solid rgba(255,255,255,0.08);
            }
            .ssb-search {
              flex: 1; min-width: 0; height: 32px; padding: 0 10px; border-radius: 9px;
              border: 1px solid rgba(255,255,255,0.12); background: rgba(0,0,0,0.25); color: #fff; font-size: 13px;
            }
            .ssb-search::placeholder { color: #7d8597; }

            .ssb-check { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; user-select: none; white-space: nowrap; }
            .ssb-check input { position: absolute; opacity: 0; width: 1px; height: 1px; pointer-events: none; }
            .ssb-box {
              width: 18px; height: 18px; flex: none; border-radius: 5px;
              border: 1.5px solid rgba(255,255,255,0.35); background: rgba(0,0,0,0.2);
              display: inline-flex; align-items: center; justify-content: center;
              transition: background 0.15s ease, border-color 0.15s ease;
            }
            .ssb-box::after {
              content: ""; width: 9px; height: 5px; border-left: 2px solid #fff; border-bottom: 2px solid #fff;
              transform: rotate(-45deg) translate(1px, -1px) scale(0); transition: transform 0.15s ease;
            }
            .ssb-check input:checked + .ssb-box { background: #ff5569; border-color: #ff5569; }
            .ssb-check input:checked + .ssb-box::after { transform: rotate(-45deg) translate(1px, -1px) scale(1); }
            .ssb-check input:indeterminate + .ssb-box { background: #ff5569; border-color: #ff5569; }
            .ssb-check input:indeterminate + .ssb-box::after { border-left: 0; width: 8px; height: 0; transform: none; }
            .ssb-check input:focus-visible + .ssb-box { outline: 2px solid #ffb3bd; outline-offset: 2px; }

            #ss-batch-panel ul, #ss-batch-panel li { list-style: none; margin: 0; padding: 0; }
            #ss-batch-panel label { margin: 0; font-weight: inherit; }
            .ssb-more {
              margin: 8px 16px 0; height: 34px; border-radius: 9px; cursor: pointer;
              border: 1px dashed rgba(255,255,255,0.3); background: transparent; color: #ffb3bd;
              font-size: 13px; font-weight: 600;
            }
            .ssb-more:hover { background: rgba(255,85,105,0.12); }
            .ssb-more[hidden] { display: none; }
            .ssb-more:disabled { opacity: 0.5; cursor: not-allowed; }
            #ss-batch-panel .ssb-list { list-style: none; margin: 0; padding: 6px 8px; overflow-y: auto; flex: 1; min-height: 80px; }
            .ssb-list::-webkit-scrollbar { width: 8px; }
            .ssb-list::-webkit-scrollbar-thumb { background: rgba(255,255,255,0.15); border-radius: 4px; }
            #ss-batch-panel .ssb-item { border-radius: 10px; }
            .ssb-item:hover { background: rgba(255,255,255,0.05); }
            .ssb-item > label { display: flex; align-items: flex-start; gap: 10px; padding: 8px; white-space: normal; width: 100%; }
            .ssb-item .ssb-box { margin-top: 1px; }
            .ssb-item-text { flex: 1; min-width: 0; }
            .ssb-item-title { color: #f1f3f8; font-weight: 500; overflow-wrap: anywhere; }
            .ssb-item-meta { color: #7d8597; font-size: 11px; margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
            .ssb-tag { display: inline-block; padding: 1px 6px; margin-right: 6px; border-radius: 5px; background: rgba(255,85,105,0.18); color: #ff9aa6; font-size: 10px; font-weight: 600; }
            .ssb-item-title, .ssb-item-meta, .ssb-state { display: block; }
            .ssb-state:empty { display: none; }
            .ssb-state { font-size: 11px; margin-top: 3px; color: #9aa3b5; }
            .ssb-item[data-state="working"] .ssb-state { color: #ffd479; }
            .ssb-item[data-state="done"] .ssb-state { color: #6ee7a8; }
            .ssb-item[data-state="error"] .ssb-state { color: #ff8a98; }
            #ss-batch-panel .ssb-empty { padding: 22px 16px; color: #9aa3b5; text-align: center; }

            .ssb-foot { padding: 12px 16px 16px; border-top: 1px solid rgba(255,255,255,0.08); }
            .ssb-progress { height: 4px; border-radius: 2px; background: rgba(255,255,255,0.08); overflow: hidden; margin-bottom: 8px; }
            .ssb-bar { height: 100%; width: 0; background: linear-gradient(90deg, #ff5569, #ff9a6b); transition: width 0.25s ease; }
            .ssb-status { font-size: 12px; color: #9aa3b5; margin-bottom: 10px; min-height: 16px; }
            .ssb-actions { display: flex; gap: 8px; }
            .ssb-btn { flex: 1; height: 40px; border-radius: 11px; font-size: 14px; font-weight: 700; cursor: pointer; border: 0; }
            .ssb-btn[hidden] { display: none; }
            .ssb-primary { background: #ff5569; color: #fff; }
            .ssb-primary:hover { background: #ff3d55; }
            .ssb-primary:disabled { background: rgba(255,255,255,0.1); color: #7d8597; cursor: not-allowed; }
            .ssb-ghost { background: rgba(255,255,255,0.08); color: #e8eaf0; flex: 0 0 96px; }
            .ssb-ghost:hover { background: rgba(255,255,255,0.14); }

            /* --- CHECKBOXES ADDED NEXT TO LINKS ON THE PAGE --- */
            .ss-inline-pick {
              display: inline-flex !important; align-items: center; justify-content: center;
              width: 20px; height: 20px; margin: 0 8px 0 0; vertical-align: middle; flex: none;
              border-radius: 5px; border: 2px solid #ff5569; background: #fff; cursor: pointer;
              box-shadow: 0 1px 3px rgba(0,0,0,0.2); position: relative; z-index: 2;
            }
            .ss-inline-pick::after {
              content: ""; width: 9px; height: 5px; border-left: 2px solid #fff; border-bottom: 2px solid #fff;
              transform: rotate(-45deg) translate(1px, -1px) scale(0); transition: transform 0.15s ease;
            }
            .ss-inline-pick[aria-checked="true"] { background: #ff5569; }
            .ss-inline-pick[aria-checked="true"]::after { transform: rotate(-45deg) translate(1px, -1px) scale(1); }
            li.chapterLi > .ss-inline-pick { margin-left: 12px; }
            .ss-picked { outline: 2px dashed rgba(255, 85, 105, 0.7) !important; outline-offset: 2px; border-radius: 4px; }

            /* --- TOAST --- */
            #ss-toast {
              max-width: min(360px, calc(100vw - 32px)); padding: 10px 14px; border-radius: 12px;
              background: rgba(17, 20, 28, 0.92); color: #f1f3f8; font-size: 13px;
              box-shadow: 0 10px 25px rgba(0,0,0,0.3); display: none;
            }
            #ss-toast.show { display: block; }

            @media (max-width: 520px) {
              #ss-widget-container { right: 16px; bottom: 16px; }
              #ss-batch-panel { max-height: calc(100vh - 200px); min-height: 240px; }
              #ss-widget-container.ssb-open .social-dock { display: none; }
            }
            @media (prefers-reduced-motion: reduce) {
              #ss-batch-panel.open { animation: none; }
              .ss-batch-toggle, .ssb-bar { transition: none; }
            }
        `;
        document.head.appendChild(style);
    }

    /* =====================================================================
     *  BATCH PANEL: pick many papers with checkboxes, then download
     * ===================================================================== */
    const ICONS = {
        list: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 8 8 4"></polyline><polyline points="3 16 5 18 8 14"></polyline><line x1="12" y1="6" x2="21" y2="6"></line><line x1="12" y1="16" x2="21" y2="16"></line></svg>',
        close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><line x1="6" y1="6" x2="18" y2="18"></line><line x1="18" y1="6" x2="6" y2="18"></line></svg>',
        rescan: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"></path><polyline points="21 3 21 9 15 9"></polyline></svg>'
    };

    const EXCLUDED_PATHS = /\/(login|logout|register|signup|sign-up|signin|sign-in|contact|contact-us|about|about-us|privacy|privacy-policy|terms|terms-and-conditions|disclaimer|advertise|advertise-with-us|careers|sitemap|search|cart|account|profile|faq|faqs)(\/|\.html?|$)/i;
    const SKIP_CONTAINERS = '#ss-widget-container, header, nav, footer, [role="navigation"], [role="banner"], [role="contentinfo"], ' +
        '.navbar, .breadcrumb, .footer, .nav-left, .mobile-short-area, .sidebar, .pagination, #lPagination, .modal, .sharing-caring-bar';

    const batch = {
        items: [],
        byHref: new Map(),
        nextId: 1,
        filter: '',
        open: false,
        busy: false,
        usesRows: false,
        loadedPages: new Set(),
        job: null,
        els: {}
    };

    function linkLabel(a) {
        let text = (a.innerText || a.textContent || '').replace(/\s+/g, ' ').trim();
        if (!text) text = (a.getAttribute('title') || '').trim();
        if (!text) {
            const img = a.querySelector('img[alt]');
            if (img) text = img.getAttribute('alt').trim();
        }
        return text.length > 140 ? text.slice(0, 137) + '…' : text;
    }

    // selfstudys.com list pages: <ul class="colored-links"><li class="chapterLi">
    //   <a class="gotopdfpage" href="/books/…/ID"><em class="chapterName">Title</em></a>
    //   <div class="download-pdf"> normal link + HD link (/advance-pdf-viewer/…) </div>
    function parseChapterRows(root, baseUrl, pageNo, onPage) {
        const rows = [];
        root.querySelectorAll('li.chapterLi').forEach(li => {
            let normal = null, hd = null;
            li.querySelectorAll('a[href]').forEach(a => {
                if (a.classList.contains('ss-inline-pick')) return;
                let u;
                try { u = new URL(a.getAttribute('href'), baseUrl); } catch (e) { return; }
                u.hash = '';
                if (HD_PREFIX.test(u.pathname)) hd = hd || u.href;
                else if (u.hostname === location.hostname) normal = normal || u.href;
            });
            const v = versionUrls(normal || hd);
            normal = normal || v.normal;
            hd = hd || v.hd;
            if (!normal) return;
            const nameEl = li.querySelector('.chapterName');
            let title = (nameEl ? nameEl.textContent : '').replace(/\s+/g, ' ').trim();
            if (!title) {
                const first = li.querySelector('a[href]');
                title = first ? linkLabel(first) : '';
            }
            rows.push({ href: normal, hdHref: hd, title: title || prettyPath(normal), direct: false, page: pageNo, hosts: onPage ? [li] : [] });
        });
        return rows;
    }

    // Any other layout: collect content links, skipping menus, header, footer and sidebars
    function scanPageLinks() {
        const here = location.href.split('#')[0];
        const found = [];
        const seen = new Map();
        const consider = (strict) => {
            document.querySelectorAll('a[href]').forEach(a => {
                if (a.closest('#ss-widget-container')) return;
                if (strict && a.closest(SKIP_CONTAINERS)) return;
                const raw = a.getAttribute('href');
                if (!raw || raw.charAt(0) === '#' || /^(javascript|mailto|tel|whatsapp):/i.test(raw)) return;
                let url;
                try { url = new URL(raw, location.href); } catch (e) { return; }
                if (!/^https?:$/.test(url.protocol)) return;
                url.hash = '';
                if (url.href === here) return;
                const direct = isPdfUrl(url);
                if (!direct) {
                    if (url.hostname !== location.hostname) return;
                    if (url.pathname === '/' || EXCLUDED_PATHS.test(url.pathname)) return;
                    if (/\.(jpe?g|png|gif|webp|svg|css|js|zip|rar|mp4|mp3|xml|json)$/i.test(url.pathname)) return;
                }
                const v = direct ? { normal: null, hd: null } : versionUrls(url.href);
                const key = v.normal || url.href;            // normal + HD links of one paper = one entry
                if (key === here || v.hd === here) return;
                const title = linkLabel(a);
                if (!title) return;
                if (seen.has(key)) { seen.get(key).hosts.push(a); return; }
                const entry = { href: key, hdHref: v.hd, title, direct, page: 0, hosts: [a] };
                seen.set(key, entry);
                found.push(entry);
            });
        };
        consider(true);
        if (!found.length) consider(false);   // page has no recognisable content area? look everywhere
        return found;
    }

    function makeItem(found, old) {
        const it = old.get(found.href) || { id: batch.nextId++, href: found.href, checked: false, state: 'idle', note: '' };
        it.hdHref = found.hdHref || null;
        it.direct = !!found.direct;
        it.title = found.title;
        it.page = found.page || 0;
        it.hosts = found.hosts || [];
        return it;
    }

    function refreshItems() {
        const old = batch.byHref;
        const items = [];
        const map = new Map();
        const add = (found) => {
            if (map.has(found.href)) return;
            const it = makeItem(found, old);
            items.push(it);
            map.set(found.href, it);
        };

        // The paper open on this page (if any) comes first
        const here = location.href.split('#')[0];
        const current = extractPdfInfo(document, here);
        if (current) {
            const v = versionUrls(here);
            pageInfoCache.set(here, Promise.resolve(current));   // no need to fetch this page again
            add({ href: v.normal || here, hdHref: v.hd, title: current.name.replace(/\.pdf$/i, ''), direct: false, page: 0, hosts: [] });
            map.get(v.normal || here).current = true;
        }

        const rows = parseChapterRows(document, here, currentPageNumber(), true);
        (rows.length ? rows : scanPageLinks()).forEach(add);

        // keep papers already added from other list pages
        old.forEach(it => { if (it.page && it.page !== currentPageNumber() && !map.has(it.href)) { items.push(it); map.set(it.href, it); } });

        batch.items = items;
        batch.byHref = map;
        batch.usesRows = rows.length > 0;
    }

    /* ---- lists split over several pages (?page=2, ?page=3, …) ---- */
    function currentPageNumber() {
        try { return parseInt(new URL(location.href).searchParams.get('page'), 10) || 1; } catch (e) { return 1; }
    }

    function otherListPages() {
        if (!batch.usesRows) return [];
        let last = 1;
        document.querySelectorAll('#lPagination a[href], ul.pagination a[href]').forEach(a => {
            try {
                const n = parseInt(new URL(a.getAttribute('href'), location.href).searchParams.get('page'), 10);
                if (n > last) last = n;
            } catch (e) { /* ignore */ }
        });
        const here = currentPageNumber();
        const pages = [];
        for (let n = 1; n <= last; n++) {
            if (n === here || batch.loadedPages.has(n)) continue;
            const u = new URL(location.href);
            u.hash = '';
            if (n === 1) u.searchParams.delete('page'); else u.searchParams.set('page', String(n));
            pages.push({ n, url: u.href });
        }
        return pages;
    }

    async function loadOtherPages() {
        const pages = otherListPages();
        if (!pages.length || batch.busy) return;
        const job = createJob();
        batch.job = job;
        batch.busy = true;
        renderList();
        let added = 0, failed = 0;
        try {
            for (let i = 0; i < pages.length; i++) {
                setStatus('Reading list page ' + pages[i].n + ' (' + (i + 1) + ' of ' + pages.length + ')…');
                setProgress((i + 1) / pages.length);
                try {
                    const html = await fetchPageText(pages[i].url, job);
                    const doc = new DOMParser().parseFromString(html, 'text/html');
                    parseChapterRows(doc, pages[i].url, pages[i].n, false).forEach(found => {
                        if (batch.byHref.has(found.href)) return;
                        const it = makeItem(found, batch.byHref);
                        batch.items.push(it);
                        batch.byHref.set(it.href, it);
                        added++;
                    });
                    batch.loadedPages.add(pages[i].n);
                } catch (e) {
                    if (e instanceof CancelledError || job.cancelled) break;
                    failed++;
                }
            }
        } finally {
            batch.busy = false;
            batch.job = null;
        }
        setProgress(0);
        setStatus(job.cancelled ? 'Stopped. ' + added + ' papers were added.'
            : 'Added ' + added + ' paper' + (added === 1 ? '' : 's') + ' from ' + (pages.length - failed) + ' more page' + (pages.length - failed === 1 ? '' : 's') + '.' +
              (failed ? ' ' + failed + ' page' + (failed === 1 ? '' : 's') + ' could not be read.' : ''));
        renderList();
    }

    /* ---- checkboxes placed next to links on the page itself ---- */
    function removeInlinePicks() {
        document.querySelectorAll('.ss-inline-pick').forEach(el => el.remove());
        document.querySelectorAll('.ss-picked').forEach(el => el.classList.remove('ss-picked'));
    }

    function addInlinePicks() {
        removeInlinePicks();
        batch.items.forEach(it => (it.hosts || []).forEach(host => {
            const pick = document.createElement('span');
            pick.className = 'ss-inline-pick';
            pick.setAttribute('role', 'checkbox');
            pick.setAttribute('aria-label', 'Add "' + it.title + '" to batch download');
            pick.title = 'Add to batch download';
            pick.tabIndex = 0;
            pick.dataset.ssId = String(it.id);
            host.insertBefore(pick, host.firstChild);
        }));
        syncInlinePicks();
    }

    function syncInlinePicks() {
        document.querySelectorAll('.ss-inline-pick').forEach(pick => {
            const it = batch.items.find(i => String(i.id) === pick.dataset.ssId);
            const on = !!(it && it.checked);
            pick.setAttribute('aria-checked', on ? 'true' : 'false');
            if (pick.parentElement) pick.parentElement.classList.toggle('ss-picked', on);
        });
    }

    function onInlinePick(e) {
        const pick = e.target && e.target.closest && e.target.closest('.ss-inline-pick');
        if (!pick) return;
        if (e.type === 'keydown' && e.key !== ' ' && e.key !== 'Enter') return;
        e.preventDefault();            // don't follow the link
        e.stopImmediatePropagation();  // don't trigger the site's own click handlers
        if (batch.busy) return;
        const it = batch.items.find(i => String(i.id) === pick.dataset.ssId);
        if (!it) return;
        it.checked = !it.checked;
        renderList();
    }
    document.addEventListener('click', onInlinePick, true);
    document.addEventListener('keydown', onInlinePick, true);

    /* ---- panel rendering ---- */
    function visibleItems() {
        const f = batch.filter.trim().toLowerCase();
        if (!f) return batch.items;
        return batch.items.filter(it => (it.title + ' ' + it.href).toLowerCase().indexOf(f) !== -1);
    }

    function prettyPath(href) {
        try {
            const u = new URL(href);
            return decodeURIComponent(u.pathname);
        } catch (e) { return href; }
    }

    function renderList() {
        const els = batch.els;
        if (!els.list) return;
        const items = visibleItems();
        if (!batch.items.length) {
            els.list.innerHTML = '<li class="ssb-empty">No paper links found here. Open a page that lists papers or chapters, then press Rescan.</li>';
        } else if (!items.length) {
            els.list.innerHTML = '<li class="ssb-empty">Nothing matches that filter.</li>';
        } else {
            els.list.innerHTML = items.map(it => {
                const tag = it.current ? '<span class="ssb-tag">This page</span>'
                    : it.direct ? '<span class="ssb-tag">PDF</span>'
                    : it.page && it.page !== currentPageNumber() ? '<span class="ssb-tag">Page ' + it.page + '</span>' : '';
                return '<li class="ssb-item" data-id="' + it.id + '" data-state="' + it.state + '">' +
                    '<label class="ssb-check">' +
                    '<input type="checkbox"' + (it.checked ? ' checked' : '') + (batch.busy ? ' disabled' : '') + '>' +
                    '<span class="ssb-box"></span>' +
                    '<span class="ssb-item-text">' +
                    '<span class="ssb-item-title">' + escapeHtml(it.title) + '</span>' +
                    '<span class="ssb-item-meta">' + tag + escapeHtml(prettyPath(it.href)) + '</span>' +
                    '<span class="ssb-state">' + escapeHtml(it.note || '') + '</span>' +
                    '</span></label></li>';
            }).join('');
        }
        updateSummary();
    }

    function updateItemRow(it) {
        const li = batch.els.list && batch.els.list.querySelector('.ssb-item[data-id="' + it.id + '"]');
        if (!li) return;
        li.dataset.state = it.state;
        const state = li.querySelector('.ssb-state');
        if (state) state.textContent = it.note || '';
        const box = li.querySelector('input');
        if (box) box.checked = !!it.checked;
    }

    function updateSummary() {
        const els = batch.els;
        if (!els.panel) return;
        const selected = batch.items.filter(i => i.checked).length;
        els.sub.textContent = selected + ' of ' + batch.items.length + ' selected';
        els.count.textContent = String(selected);
        els.count.classList.toggle('show', selected > 0);

        const noun = selected === 1 ? 'file' : 'files';
        els.start.textContent = batch.busy ? 'Working…'
            : !selected ? 'Tick files to download'
            : settings.saveAs === 'zip' ? 'Download ' + selected + ' ' + noun + ' as ZIP'
            : 'Download ' + selected + ' ' + noun;
        els.start.disabled = batch.busy || !selected;
        els.cancel.hidden = !batch.busy;

        const vis = visibleItems();
        const visChecked = vis.filter(i => i.checked).length;
        els.all.checked = vis.length > 0 && visChecked === vis.length;
        els.all.indeterminate = visChecked > 0 && visChecked < vis.length;
        els.all.disabled = batch.busy || !vis.length;

        els.panel.querySelectorAll('.ssb-seg button').forEach(b => {
            const key = b.parentElement.dataset.setting;
            b.setAttribute('aria-pressed', settings[key] === b.dataset.value ? 'true' : 'false');
            b.disabled = batch.busy;
        });
        els.rescan.disabled = batch.busy;
        const more = otherListPages();
        els.pages.hidden = !more.length;
        els.pages.disabled = batch.busy;
        if (more.length) {
            els.pages.textContent = more.length === 1
                ? 'Add papers from page ' + more[0].n
                : 'Add papers from ' + more.length + ' more pages';
        }
        syncInlinePicks();
    }

    function setProgress(fraction) {
        if (batch.els.bar) batch.els.bar.style.width = Math.max(0, Math.min(1, fraction)) * 100 + '%';
    }

    function setStatus(text) {
        if (batch.els.status) batch.els.status.textContent = text;
    }

    function setPanelOpen(open) {
        const els = batch.els;
        batch.open = open;
        els.panel.classList.toggle('open', open);
        els.toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
        if (els.panel.parentElement) els.panel.parentElement.classList.toggle('ssb-open', open);
        if (open) {
            if (!batch.busy) {
                removeInlinePicks();
                refreshItems();
            }
            addInlinePicks();
            renderList();
        } else {
            removeInlinePicks();
        }
    }

    function zipFileName(count) {
        const base = cleanFileName(pageBaseName(document)).replace(/\.pdf$/i, '');
        return base + ' (' + count + ' PDF' + (count === 1 ? '' : 's') + ').zip';
    }

    async function startBatch() {
        const items = batch.items.filter(i => i.checked);
        if (!items.length || batch.busy) return;

        const job = createJob();
        batch.job = job;
        batch.busy = true;

        const useZip = settings.saveAs === 'zip' && typeof JSZip !== 'undefined';
        const zip = useZip ? new JSZip() : null;
        const used = new Set();
        let done = 0, ok = 0, failed = 0;

        batch.items.forEach(it => { if (!it.checked) { it.state = 'idle'; it.note = ''; } });
        items.forEach(it => { it.state = 'queued'; it.note = 'Waiting…'; });
        renderList();
        setProgress(0);
        setStatus(settings.saveAs === 'zip' && !useZip
            ? 'ZIP support did not load, so files will be saved one by one.'
            : 'Starting ' + items.length + ' download' + (items.length === 1 ? '' : 's') + '…');

        await runPool(items, 2, async (it) => {
            if (job.cancelled) { it.state = 'idle'; it.note = 'Cancelled'; updateItemRow(it); return; }
            const report = (text) => { it.state = 'working'; it.note = text; updateItemRow(it); };
            try {
                const result = await fetchItemPdf(it, job, report);
                job.check();
                const name = uniqueName(result.name, used);
                if (zip) {
                    zip.file(name, result.bytes, { binary: true });
                    it.note = 'Added to ZIP: ' + result.note;
                } else {
                    saveBlob(new Blob([result.bytes], { type: 'application/pdf' }), name);
                    it.note = 'Saved: ' + result.note;
                    await sleep(600);   // browsers block bursts of downloads
                }
                ok++;
                it.state = 'done';
            } catch (e) {
                if (e instanceof CancelledError || job.cancelled) {
                    it.state = 'idle';
                    it.note = 'Cancelled';
                } else {
                    failed++;
                    it.state = 'error';
                    it.note = (e && e.message) || 'Download failed';
                }
            } finally {
                done++;
                setProgress(done / items.length * (zip ? 0.9 : 1));
                if (!job.cancelled) setStatus(done + ' of ' + items.length + ' processed');
                updateItemRow(it);
            }
        });

        let zipError = '';
        if (zip && ok && !job.cancelled) {
            setStatus('Building the ZIP…');
            try {
                const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' },
                    meta => setProgress(0.9 + meta.percent / 1000));
                if (!job.cancelled) saveBlob(blob, zipFileName(ok));
            } catch (e) {
                zipError = (e && e.message) || 'unknown error';
            }
        }

        batch.busy = false;
        batch.job = null;
        // Finished files are un-ticked so a retry only re-runs the failures
        items.forEach(it => { if (it.state === 'done') it.checked = false; });

        if (job.cancelled) {
            setProgress(0);
            setStatus(zip ? 'Cancelled. No ZIP was saved.' : 'Cancelled. ' + ok + ' file' + (ok === 1 ? ' was' : 's were') + ' already saved.');
        } else if (zipError) {
            setStatus('Could not build the ZIP (' + zipError + '). Switch "Save as" to Files and try again.');
        } else if (!ok) {
            setStatus('Nothing was downloaded. The failed files are still ticked, so you can try again.');
        } else {
            setProgress(1);
            const what = zip ? ok + ' file' + (ok === 1 ? '' : 's') + ' saved in one ZIP.' : ok + ' file' + (ok === 1 ? '' : 's') + ' saved.';
            setStatus(failed ? what + ' ' + failed + ' failed and ' + (failed === 1 ? 'is' : 'are') + ' still ticked for a retry.' : 'Done. ' + what);
        }
        renderList();
    }

    function buildPanel() {
        const panel = document.createElement('div');
        panel.id = 'ss-batch-panel';
        panel.setAttribute('role', 'dialog');
        panel.setAttribute('aria-label', 'Download several files');
        panel.innerHTML = `
            <div class="ssb-head">
                <div class="ssb-head-text">
                    <div class="ssb-title">Download several files</div>
                    <div class="ssb-sub" data-ref="sub"></div>
                </div>
                <button type="button" class="ssb-icon-btn" data-ref="rescan" title="Scan this page again" aria-label="Scan this page again">${ICONS.rescan}</button>
                <button type="button" class="ssb-icon-btn" data-act="close" title="Close" aria-label="Close">${ICONS.close}</button>
            </div>
            <div class="ssb-options">
                <div class="ssb-field">
                    <span class="ssb-label">Quality</span>
                    <div class="ssb-seg" data-setting="quality" role="group" aria-label="Quality">
                        <button type="button" data-value="hd"><b>HD</b><small>Sharper version</small></button>
                        <button type="button" data-value="normal"><b>Normal</b><small>Standard version</small></button>
                    </div>
                </div>
                <div class="ssb-field">
                    <span class="ssb-label">Save as</span>
                    <div class="ssb-seg" data-setting="saveAs" role="group" aria-label="Save as">
                        <button type="button" data-value="zip"><b>ZIP</b><small>One archive</small></button>
                        <button type="button" data-value="files"><b>Files</b><small>Separate PDFs</small></button>
                    </div>
                </div>
            </div>
            <div class="ssb-tools">
                <label class="ssb-check"><input type="checkbox" data-ref="all"><span class="ssb-box"></span>All</label>
                <input class="ssb-search" type="search" placeholder="Filter by name" aria-label="Filter by name" data-ref="filter">
            </div>
            <button type="button" class="ssb-more" data-ref="pages" hidden></button>
            <ul class="ssb-list" data-ref="list"></ul>
            <div class="ssb-foot">
                <div class="ssb-progress"><div class="ssb-bar" data-ref="bar"></div></div>
                <div class="ssb-status" data-ref="status" aria-live="polite">Tick papers here, or use the checkboxes added next to links on the page.</div>
                <div class="ssb-actions">
                    <button type="button" class="ssb-btn ssb-ghost" data-ref="cancel" hidden>Cancel</button>
                    <button type="button" class="ssb-btn ssb-primary" data-ref="start">Tick files to download</button>
                </div>
            </div>
        `;

        const els = batch.els;
        els.panel = panel;
        batch.open = false;
        panel.querySelectorAll('[data-ref]').forEach(el => { els[el.dataset.ref] = el; });

        panel.querySelector('[data-act="close"]').addEventListener('click', () => { setPanelOpen(false); els.toggle.focus(); });
        els.rescan.addEventListener('click', () => {
            if (batch.busy) return;
            removeInlinePicks();
            refreshItems();
            addInlinePicks();
            renderList();
            setStatus('Found ' + batch.items.length + ' link' + (batch.items.length === 1 ? '' : 's') + ' on this page.');
        });
        panel.querySelectorAll('.ssb-seg').forEach(seg => seg.addEventListener('click', e => {
            const btn = e.target.closest('button');
            if (!btn || batch.busy) return;
            settings[seg.dataset.setting] = btn.dataset.value;
            store.set(seg.dataset.setting, btn.dataset.value);
            updateSummary();
        }));
        els.all.addEventListener('change', () => {
            visibleItems().forEach(it => { it.checked = els.all.checked; });
            renderList();
        });
        els.filter.addEventListener('input', () => { batch.filter = els.filter.value; renderList(); });
        els.list.addEventListener('change', e => {
            const li = e.target.closest('.ssb-item');
            if (!li) return;
            const it = batch.items.find(i => String(i.id) === li.dataset.id);
            if (it) { it.checked = e.target.checked; updateSummary(); }
        });
        els.start.addEventListener('click', startBatch);
        els.pages.addEventListener('click', loadOtherPages);
        // the site blocks text selection on <body>; keep it working inside the panel's filter box
        panel.addEventListener('selectstart', e => e.stopPropagation());
        els.cancel.addEventListener('click', () => {
            if (batch.job) { batch.job.cancel(); setStatus('Cancelling…'); }
        });
        panel.addEventListener('keydown', e => {
            if (e.key === 'Escape') { setPanelOpen(false); els.toggle.focus(); }
        });
        return panel;
    }

    /* ---- small status bubble for the single Download button ---- */
    let toastTimer = null;
    function showToast(text, hideAfter) {
        const toast = document.getElementById('ss-toast');
        if (!toast) return;
        toast.textContent = text;
        toast.classList.add('show');
        clearTimeout(toastTimer);
        if (hideAfter) toastTimer = setTimeout(() => toast.classList.remove('show'), hideAfter);
    }

    async function downloadCurrentPage() {
        const here = location.href.split('#')[0];
        const info = extractPdfInfo(document, here);
        if (!info) {
            alert('Could not find the hidden PDF link on this specific page.');
            return;
        }
        // Use this page's PDF, or fetch the other version if HD/Normal says so
        const v = versionUrls(here);
        pageInfoCache.set(here, Promise.resolve(info));
        const item = { href: v.normal || here, hdHref: v.hd, title: info.name.replace(/\.pdf$/i, ''), direct: false };
        const job = createJob();
        try {
            showToast('Downloading (' + (settings.quality === 'hd' ? 'HD' : 'Normal') + ')…');
            const result = await fetchItemPdf(item, job, text => showToast(text));
            saveBlob(new Blob([result.bytes], { type: 'application/pdf' }), result.name);
            showToast('Saved ' + result.name + ' (' + result.note + ')', 5000);
        } catch (e) {
            // Could not read the file ourselves: hand the link to the browser instead
            showToast('Could not fetch the file directly (' + ((e && e.message) || 'error') + '). Opening it in a new tab.', 6000);
            const link = document.createElement('a');
            link.href = info.url;
            link.download = info.name;
            link.target = '_blank';
            link.rel = 'noopener';
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
        }
    }

    function injectUI() {
        if (document.getElementById('ss-widget-container')) return;

        // Container
        const container = document.createElement('div');
        container.id = 'ss-widget-container';

        // Hidden SVG for the Apple-style Squircle shape
        const squircleSvg = document.createElement('div');
        squircleSvg.innerHTML = `
            <svg width="0" height="0" style="position: absolute;">
              <defs>
                <clipPath id="squircleClip" clipPathUnits="objectBoundingBox">
                  <path d="M 0,0.5 C 0,0 0,0 0.5,0 S 1,0 1,0.5 1,1 0.5,1 0,1 0,0.5"></path>
                </clipPath>
              </defs>
            </svg>
        `;
        document.body.appendChild(squircleSvg);

        // 1. Social Dock
        const dock = document.createElement('div');
        dock.className = 'social-dock';
        dock.innerHTML = `
            <a href="https://github.com/sam15x7" target="_blank" class="social-icon icon-github">
                <svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 0c-6.626 0-12 5.373-12 12 0 5.302 3.438 9.8 8.207 11.387.599.111.793-.261.793-.577v-2.234c-3.338.726-4.033-1.416-4.033-1.416-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.839 1.237 1.839 1.237 1.07 1.834 2.807 1.304 3.492.997.107-.775.418-1.305.762-1.604-2.665-.305-5.467-1.334-5.467-5.931 0-1.311.469-2.381 1.236-3.221-.124-.303-.535-1.524.117-3.176 0 0 1.008-.322 3.301 1.23.957-.266 1.983-.399 3.003-.404 1.02.005 2.047.138 3.006.404 2.291-1.552 3.297-1.23 3.297-1.23.653 1.653.242 2.874.118 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.807 5.624-5.479 5.921.43.372.823 1.102.823 2.222v3.293c0 .319.192.694.801.576 4.765-1.589 8.199-6.086 8.199-11.386 0-6.627-5.373-12-12-12z"></path></svg>
            </a>
            <a href="https://www.linkedin.com/in/samihanchatterjee/" target="_blank" class="social-icon icon-linkedin">
                <svg viewBox="0 0 24 24" fill="currentColor"><path d="M20.447 20.452h-3.554v-5.569c0-1.328-.027-3.037-1.852-3.037-1.853 0-2.136 1.445-2.136 2.939v5.667H9.351V9h3.414v1.561h.046c.477-.9 1.637-1.85 3.37-1.85 3.601 0 4.267 2.37 4.267 5.455v6.286zM5.337 7.433c-1.144 0-2.063-.926-2.063-2.065 0-1.138.92-2.063 2.063-2.063 1.14 0 2.064.925 2.064 2.063 0 1.139-.925 2.065-2.064 2.065zm1.782 13.019H3.555V9h3.564v11.452zM22.225 0H1.771C.792 0 0 .774 0 1.729v20.542C0 23.227.792 24 1.771 24h20.451C23.2 24 24 23.227 24 22.271V1.729C24 .774 23.2 0 22.222 0h.003z"></path></svg>
            </a>
            <a href="https://youtube.com/samihanchatterjee" target="_blank" class="social-icon icon-youtube">
                <svg viewBox="0 0 24 24" fill="currentColor"><path d="M23.498 6.186a3.016 3.016 0 0 0-2.122-2.136C19.505 3.545 12 3.545 12 3.545s-7.505 0-9.377.505A3.017 3.017 0 0 0 .502 6.186C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 0 0 2.122 2.136c1.871.505 9.376.505 9.376.505s7.505 0 9.377-.505a3.015 3.015 0 0 0 2.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814zM9.545 15.568V8.432L15.818 12l-6.273 3.568z"></path></svg>
            </a>
        `;

        // 2. The Custom Airplane Download Button
        const dlBtn = document.createElement('button');
        dlBtn.className = 'mod-button';
        dlBtn.innerHTML = `
            <div class="outline"></div>
            <div class="state state--default">
                <div class="icon">
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 2L11 13"></path><path d="M22 2L15 22L11 13L2 9L22 2z"></path></svg>
                </div>
                <p>
                    <span style="--i:0">D</span><span style="--i:1">o</span><span style="--i:2">w</span><span style="--i:3">n</span><span style="--i:4">l</span><span style="--i:5">o</span><span style="--i:6">a</span><span style="--i:7">d</span>
                </p>
            </div>
            <div class="state state--sent">
                <div class="icon">
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>
                </div>
                <p>
                    <span style="--i:0">D</span><span style="--i:1">o</span><span style="--i:2">n</span><span style="--i:3">e</span><span style="--i:4">!</span>
                </p>
            </div>
        `;

        // Wait for the take-off animation, then download (respects the HD / Normal choice)
        dlBtn.addEventListener('mousedown', function() {
            setTimeout(downloadCurrentPage, 800);
        });

        // 3. "Select multiple" toggle + batch panel + status bubble
        const batchToggle = document.createElement('button');
        batchToggle.type = 'button';
        batchToggle.className = 'ss-batch-toggle';
        batchToggle.setAttribute('aria-expanded', 'false');
        batchToggle.setAttribute('aria-controls', 'ss-batch-panel');
        batchToggle.innerHTML = ICONS.list + '<span>Select multiple</span><span class="ss-batch-count" aria-label="files selected">0</span>';
        batch.els.toggle = batchToggle;
        batch.els.count = batchToggle.querySelector('.ss-batch-count');
        batchToggle.addEventListener('click', () => setPanelOpen(!batch.open));

        const panel = buildPanel();

        const toast = document.createElement('div');
        toast.id = 'ss-toast';
        toast.setAttribute('role', 'status');

        // Append to container, then container to body
        container.appendChild(panel);
        container.appendChild(toast);
        container.appendChild(dock);
        container.appendChild(batchToggle);
        container.appendChild(dlBtn);
        document.body.appendChild(container);
    }

    injectStyles();
    injectUI();
    setInterval(injectUI, 1000);

})();
