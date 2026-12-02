// content.js
(async function () {
    // In an iframe (all_frames): .NET reads this to keep the toolbar minimized there, as the store version did - one
    // expanded toolbar per frame stacked toolbars over embedded players (rumble.com). Comparing the window proxies is
    // allowed even for a cross-origin parent.
    const inIframe = window.self !== window.top;
    globalThis.anaglyphoholInIframe = inIframe;
    // An iframe boots .NET only once it holds something to convert. Every boot is a whole .NET runtime: MEASURED
    // 2026-10-05 (Chrome 151, AOT build, iframes.html ?n=5 vs ?n=0, 3 interleaved runs) each media-free iframe cost
    // ~430 ms of main-thread CPU and ~14 MB of JS heap - and ad-heavy pages carry many such iframes. The tracker
    // (TrackedMedia) only handles img + video, and skips anything under 100x100 (TrackedMediaElement.MinWidth/MinHeight).
    if (inIframe) {
        await waitFor3DOn();
        await waitForMedia();
    }
    // Load .Net app
    await import(chrome.runtime.getURL('app/main.module.js'));

    // An iframe whose 3D is OFF (3D off everywhere, or both images and videos switched off for its site) has nothing
    // to convert and keeps its toolbar minimized, so it does not boot .NET until the setting turns back on. The keys
    // are DefaultOverlay's (chrome.storage.sync); a key never written keeps its default inside .NET, so only values the
    // user stored as 0 skip the boot. Reading them here also makes the extension's use of the storage permission visible
    // in its JavaScript: the Chrome Web Store's automated review rejected 4.0.0 and 4.0.2 for "requesting but not using"
    // storage, which .NET reads through WebAssembly.
    function storageKeys() {
        const host = location.hostname;
        return ['AnaglyphEnabledGlobal', `${host}_AnaglyphImagesEnabledSiteKey`, `${host}_AnaglyphVideosEnabledSiteKey`];
    }

    async function is3DOff() {
        const [global, images, videos] = storageKeys();
        let s;
        try { s = await chrome.storage.sync.get([global, images, videos]); }
        catch { return false; }   // storage unreadable: behave as before (boot)
        if (s[global] === 0) return true;
        return s[images] === 0 && s[videos] === 0;
    }

    async function waitFor3DOn() {
        if (!(await is3DOff())) return;
        await new Promise(resolve => {
            const keys = storageKeys();
            const onChanged = async (changes, area) => {
                if (area !== 'sync' || !keys.some(k => k in changes)) return;
                if (await is3DOff()) return;
                chrome.storage.onChanged.removeListener(onChanged);
                resolve();
            };
            chrome.storage.onChanged.addListener(onChanged);
        });
    }

    function hasMedia() {
        if (document.querySelector('video')) return true;
        for (const img of document.images) {
            if (img.naturalWidth >= 100 && img.naturalHeight >= 100) return true;
        }
        return false;
    }

    function waitForMedia() {
        if (hasMedia()) return Promise.resolve();
        return new Promise(resolve => {
            let pending = false;
            const check = () => {
                pending = false;
                if (!hasMedia()) return;
                observer.disconnect();
                document.removeEventListener('load', onLoad, true);
                resolve();
            };
            const schedule = () => { if (!pending) { pending = true; setTimeout(check, 100); } };
            const onLoad = e => { if (e.target instanceof HTMLImageElement) schedule(); };
            // new elements (and a src swapped onto an existing img), plus images that finish loading later
            const observer = new MutationObserver(schedule);
            observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'srcset'] });
            document.addEventListener('load', onLoad, true);
        });
    }
})();
