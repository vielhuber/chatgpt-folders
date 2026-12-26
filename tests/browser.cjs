let { spawn } = require('node:child_process');
let { readFileSync, mkdtempSync, rmSync } = require('node:fs');
let assert = require('node:assert/strict');
let { tmpdir } = require('node:os');
let { join } = require('node:path');
let profile = mkdtempSync(join(tmpdir(), 'chatgpt-folders-test-'));
let browser = spawn(
    'google-chrome',
    [
        '--headless=new',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        '--disable-extensions',
        '--user-data-dir=' + profile,
        '--remote-debugging-pipe'
    ],
    { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] }
);
let requests = new Map(),
    sequence = 0,
    buffer = '';
browser.stderr.resume();
browser.stdio[4].setEncoding('utf8');
browser.stdio[4].on('data', chunk => {
    buffer += chunk;
    for (let end = buffer.indexOf('\0'); end >= 0; end = buffer.indexOf('\0')) {
        let message = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        let request = requests.get(message.id);
        if (!request) continue;
        requests.delete(message.id);
        clearTimeout(request.timer);
        message.error ? request.reject(Error(message.error.message)) : request.resolve(message.result);
    }
});
function send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
        let id = ++sequence;
        let timer = setTimeout(() => {
            requests.delete(id);
            reject(Error('Timed out: ' + method));
        }, 15000);
        requests.set(id, { resolve, reject, timer });
        browser.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    });
}
(async () => {
    try {
        await send('Browser.getVersion');
        let source = readFileSync(join(__dirname, '../script.js'), 'utf8');
        source = source.slice(0, source.lastIndexOf('\n(async () => {'));
        let style = readFileSync(join(__dirname, '../style.css'), 'utf8');
        let fixtures = {
            shell: `<div id="app-shell-sidebar"><div data-sidebar-navigation-root>
                <div data-app-action-sidebar-scroll style="height:150px;overflow:auto">
                    <div id="header" data-sidebar-primary-navigation>Search</div>
                    <section id="native" data-app-action-sidebar-section-heading="Projects">
                        <button data-app-action-sidebar-project-create>New</button>
                        <button data-sidebar-project-mode="chatgpt" data-app-action-sidebar-project-id="g-p-example"
                            data-app-action-sidebar-project-label="Example &lt;safe&gt;">Example</button>
                    </section>
                    <section style="height:600px">Chats</section>
                </div>
            </div></div><div data-app-shell-main-titlebar><div data-app-shell-page-header>
                <div data-app-shell-header-toolbar style="display:flex;height:52px">
                    <div class="flex items-center"><button data-chat-title-menu><span class="truncate">Chat</span>Menu</button></div>
                    <div class="flex items-center"><button data-chat-share-button>Share</button>Actions</div>
                </div>
            </div></div>`,
            legacy: '<div id="sidebar"><div id="native"><a class="group __menu-item" href="/g/g-p-example/project">Project</a></div></div>',
            current:
                '<div id="app-shell-sidebar"><div class="sidebar-navigation"><nav role="navigation"><div id="header">Search</div><div id="native">Chats</div></nav></div></div>'
        };
        for (let [name, html] of Object.entries(fixtures)) {
            let { targetId } = await send('Target.createTarget', { url: 'about:blank' });
            let { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
            let { frameTree } = await send('Page.getFrameTree', {}, sessionId);
            await send(
                'Page.setDocumentContent',
                {
                    frameId: frameTree.frame.id,
                    html:
                        `<meta http-equiv="Content-Security-Policy" content="require-trusted-types-for 'script'">` +
                        '<style>' +
                        style +
                        '</style><div id="root">' +
                        html +
                        '<div class="FullHeightPageSurfaceLayout-example" style="background:black">' +
                        '<main style="background:black">Content</main></div></div>'
                },
                sessionId
            );
            let expression = `(async () => {
                let window = {location: {host: 'chatgpt.com', href: 'https://chatgpt.com/g/g-p-example-slug/c/123'}};
                document.title = 'ChatGPT | Example <safe> - Test - <img>';
                let storage = new Map([['scrollPos', '37']]);
                let tick, now = 0;
                let setInterval = callback => { tick = callback };
                Date.now = () => now;
                ${source}
                Object.defineProperty(globalThis, 'localStorage', {value: {getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, String(value))}});
                chrome.runtime = {getURL: () => 'about:blank'};
                globalThis.fetch = async url => new Response(JSON.stringify(
                    url.includes('/api/auth/session') ? {accessToken: 'test-session'} : {
                        items: [{
                            gizmo: {gizmo: {short_url: 'g-p-example', display: {name: 'Example <safe>'}}},
                            conversations: {items: [{id:"project-chat"}, {id:"another-chat"}]}
                        }],
                        cursor: null
                    }
                ));
                let extension = new Extension();
                let heading = 'Team & "<img src=x>"';
                extension.projects = [{
                    id: null, name: heading, url: '#', level: 0, icon: '📦', type: 'heading', done: false
                }, {
                    id: 'g-p-example', name: 'Example <safe>', url: 'https://chatgpt.com/g/g-p-example/project',
                    level: 1, count: 2, icon: 'folder', type: 'project', done: true
                }];
                extension.injectProjects();
                if (!document.querySelector('.projects-container')) throw Error('No matching sidebar target');
                let $heading = document.querySelector('.projects-container__list-item--heading');
                if ($heading.querySelector('a').title !== heading || !$heading.textContent.includes(heading) ||
                    $heading.querySelector('img, [data-id], .projects-container__list-link-count') || $heading.hasAttribute('data-id')) {
                    throw Error('Folder headings must preserve literal text without a project ID or count');
                }
                if (!document.querySelector('.projects-container__list-item--done[data-id="g-p-example"]')) {
                    throw Error('Missing completed project');
                }
                await extension.init();
                document.body.className = 'native-theme';
                document.querySelector('#root').className = 'native-app';
                document.documentElement.removeAttribute('style');
                if ('${name}' === 'shell') {
                    let check = (condition, message) => { if (!condition) throw Error(message) };
                    let $sidebar = document.querySelector('#app-shell-sidebar');
                    let $scroll = $sidebar.querySelector('[data-app-action-sidebar-scroll]');
                    let $header = document.querySelector('[data-app-shell-page-header]');
                    check($scroll.scrollTop === 37, 'restore scroll');
                    check(document.querySelector('.projects-container__list-item--active')?.dataset.id === 'g-p-example', 'active project');
                    check(document.querySelector('.projects-container__list-link-count').textContent === '(2)', 'count');
                    check($header.querySelector('.header-title a')?.pathname === '/g/g-p-example/project', 'project link');
                    check($header.querySelector('[data-app-shell-header-toolbar] > .header-title'), 'title in toolbar');
                    check($header.querySelector('[data-chat-title-menu]').checkVisibility(), 'native title menu');
                    check(!$header.querySelector('[data-chat-share-button]').checkVisibility(), 'hide share button');
                    check($header.textContent.includes('Test - <img>') && !$header.querySelector('img'), 'safe title');
                    check($sidebar.querySelector('[data-app-action-sidebar-project-create]').checkVisibility(), 'create project');

                    $scroll.scrollTop = 90;
                    $scroll.dispatchEvent(new Event('scroll'));
                    check(storage.get('scrollPos') === '90', 'save scroll');
                    $sidebar.replaceWith($sidebar.cloneNode(true));
                    document.querySelector('.projects-container').remove();
                    $header.replaceChildren();
                    await tick();
                    check(document.querySelector('[data-app-action-sidebar-scroll]').scrollTop === 90, 'restore on remount');
                    check($header.querySelectorAll('.header-title').length === 1, 'restore title on remount');

                    window.location.href = 'https://chatgpt.com/c/123?from=g-p-example';
                    document.title = 'Ordinary - Chat | ChatGPT';
                    await tick();
                    check(!document.querySelector('.projects-container__list-item--active'), 'ignore project ID in query');
                    check(!$header.querySelector('a') && $header.textContent.includes('Ordinary - Chat'), 'ordinary chat title');
                    window.location.href = 'https://chatgpt.com/c/project-chat';
                    document.title = 'Direct link';
                    await tick();
                    check($header.querySelector('a')?.pathname === '/g/g-p-example/project', 'direct project chat link');
                    window.location.href = 'https://chatgpt.com/g/g-p-example/project';
                    await tick();
                    check(!$header.querySelector('.header-title'), 'remove stale title');
                    document.querySelector('[data-app-action-sidebar-project-id]').setAttribute('data-app-action-sidebar-project-label', 'New - Nested - Renamed');
                    await tick();
                    check(document.querySelector('.projects-container__list-link-name').textContent === 'Renamed', 'show renamed leaf');

                    let originalFetch = globalThis.fetch;
                    globalThis.fetch = async () => new Response('', {status: 503});
                    now += 20000;
                    await tick();
                    check(document.querySelector('.projects-container__list-link-name').textContent === 'Renamed', 'keep list on error');
                    globalThis.fetch = originalFetch;
                    document.title = 'Updated';
                    await tick();
                    now += 20000;
                    await tick();
                    check(storage.has('projects'), 'cache projects');
                }
                return {
                    pseudoContent: getComputedStyle(document.body, '::before').content,
                    background: getComputedStyle(document.body, '::before').backgroundImage,
                    rootClass: document.querySelector('#root').className,
                    mainBackground: getComputedStyle(document.querySelector('main')).backgroundColor,
                    surfaceBackground: getComputedStyle(document.querySelector('[class*=FullHeightPageSurfaceLayout]')).backgroundColor,
                    count: document.querySelectorAll('.projects-container').length,
                    next: document.querySelector('.projects-container').nextElementSibling.id,
                    header: document.querySelector('#header')?.textContent,
                    text: document.querySelector('.projects-container__list-link-name').textContent,
                    scripts: document.querySelectorAll('.projects-container script').length
                };
            })()`;
            let result = await send(
                'Runtime.evaluate',
                { expression, awaitPromise: true, returnByValue: true },
                sessionId
            );
            if (result.exceptionDetails) throw Error(name + ': ' + result.exceptionDetails.exception?.description);
            assert.equal(
                result.result.value.pseudoContent,
                '""',
                'background styling must survive native body and root class replacement'
            );
            assert.equal(result.result.value.background, 'url("about:blank")');
            assert.equal(result.result.value.rootClass, 'native-app');
            assert.equal(result.result.value.mainBackground, 'rgba(0, 0, 0, 0)');
            assert.equal(result.result.value.surfaceBackground, 'rgba(0, 0, 0, 0)');
            assert.equal(result.result.value.count, 1);
            assert.equal(result.result.value.next, 'native');
            assert.equal(result.result.value.text, 'Example <safe>');
            assert.equal(result.result.value.scripts, 0);
            if (name !== 'legacy') assert.equal(result.result.value.header, 'Search');
            console.log(name + ': folder list injected, native content preserved, names escaped');
            await send('Target.closeTarget', { targetId });
        }
    } finally {
        try {
            await send('Browser.close');
        } catch {}
        await new Promise(resolve => (browser.exitCode !== null ? resolve() : browser.once('exit', resolve)));
        rmSync(profile, { recursive: true, force: true });
    }
})().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});
