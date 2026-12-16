async page => {
    // Run with playwright-cli run-code --filename=tests/browser/motion.js on a fresh local build.
    const check = (ok, label) => { if (!ok) throw new Error(label); };
    const results = [];
    for (const width of [1366, 390]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 768 });
        await page.emulateMedia({ reducedMotion: 'no-preference' });
        const positions = () => page.evaluate(() => ['.cover-wrapper', '#track-title', '#prog-bg', '#play-btn'].map(selector => {
            const rect = document.querySelector(selector).getBoundingClientRect();
            return [rect.top, rect.height];
        }));
        await page.mouse.move(1, 1);
        await page.evaluate(() => document.fonts.ready);
        const before = await positions();
        await page.hover('#prog-bg');
        const thickness = await page.locator('#prog-line').evaluate(async line => {
            await Promise.all(line.getAnimations().map(a => a.finished));
            return line.getBoundingClientRect().height;
        });
        check(thickness === 12 && JSON.stringify(before) === JSON.stringify(await positions()), 'Progress hover moved player');
        const buffer = await page.locator('#buffer-line').evaluate(async line => {
            line.style.setProperty('--buffered', '50%');
            const motion = line.getAnimations().find(a => a.transitionProperty === 'clip-path');
            await motion?.finished;
            const clip = getComputedStyle(line).clipPath;
            line.style.removeProperty('--buffered');
            return !!motion && clip.includes('50%') && line.offsetWidth === line.parentElement.offsetWidth;
        });
        check(buffer, 'Buffer animation should clip without changing track width');
        const list = page.locator('#playlist-sidebar');
        const toggle = page.locator('#toggle-list');
        await toggle.click();
        await page.waitForFunction(() => document.querySelector('#playlist-sidebar').classList.contains('show'));
        const slide = await list.evaluate(async panel => {
            const motion = panel.getAnimations().find(a => a.transitionProperty === 'transform');
            if (!motion) throw new Error('Missing playlist transition');
            const pose = t => {
                motion.currentTime = t;
                return panel.getBoundingClientRect().left;
            };
            const duration = motion.effect.getTiming().duration;
            const positions = [pose(0), pose(duration / 2), pose(duration)];
            await motion.finished;
            return { duration, positions };
        });
        if (width === 390) {
            const [from, mid, end] = slide.positions;
            check(from >= 389 && mid > end && mid < from && Math.abs(end) < 1, 'Invalid mobile entry');
        }
        await toggle.click();
        await toggle.click();
        await list.evaluate(async panel => {
            await Promise.allSettled(panel.getAnimations().map(a => a.finished));
        });
        check(await list.evaluate(e => !e.hidden && !e.inert && e.classList.contains('show')), 'Stale close hid list');
        const exit = await page.evaluate(async () => {
            const fab = document.querySelector('#playlist-fab-group');
            await Promise.allSettled(fab.getAnimations().map(a => a.finished));
            document.querySelector('#toggle-list').click();
            const fade = fab.getAnimations().find(a => a.transitionProperty === 'opacity');
            if (!fade) return false;
            return fade.finished.then(() => true, () => false);
        });
        check(exit, 'Playlist buttons were hidden before fading out');
        await list.waitFor({ state: 'hidden' });

        const cloud = page.locator('#netease-panel');
        const open = page.locator('#toggle-netease-panel');
        await open.click();
        const entry = await cloud.evaluate(async panel => {
            const content = panel.querySelector('.netease-content');
            const animation = content.getAnimations()[0];
            if (!animation) throw new Error('Missing music entry');
            const duration = animation.effect.getTiming().duration;
            await animation.finished;
            return duration;
        });
        check(entry > 0 && entry <= 300, 'Unexpected music duration');
        await page.click('#netease-close');
        await cloud.waitFor({ state: 'hidden' });
        check(await open.evaluate(el => document.activeElement === el), 'Focus not restored');
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await open.click();
        check(await cloud.evaluate(el => !el.querySelector('.netease-content').getAnimations().length), 'Reduced motion');
        await page.click('#netease-close');
        await cloud.waitFor({ state: 'hidden' });
        results.push({ width, slide, entry });
    }
    return results;
}
